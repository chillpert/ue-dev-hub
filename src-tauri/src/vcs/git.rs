//! Repository setup and the update: rebasing the branch onto the latest base branch.

//! Git: the hub's version control today.

use super::git_versions;
use super::{
    ChangedFile, Commit, Head, OtherVersion, RepoStatus, Requirement, Side, UpdateInfo,
    UpdateResult, Vcs,
};
use crate::config::{self, PushPolicy, UpdateStrategy};
use crate::log::Log;
use crate::proc;
use crate::project::Project;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// Options for Git commands the hub runs without being asked to, like reading the status
/// of a project that was just opened: no file monitor and no hooks, which a repository's own
/// settings could point at any program.
pub const READ_ONLY: &[&str] = &[
    "-c",
    "core.fsmonitor=false",
    "-c",
    if cfg!(windows) {
        "core.hooksPath=NUL"
    } else {
        "core.hooksPath=/dev/null"
    },
];

/// Long enough for a slow fetch or a first sign-in, short enough that nothing hangs forever.
pub(crate) const GIT_TIMEOUT_SECS: u64 = 600;

pub(crate) fn git(log: &Log, project: &Project, args: &[&str]) -> Result<proc::Output, String> {
    log.info(format!("> git {}", args.join(" ")));
    let out = proc::run_timeout("git", args, Some(&project.root), GIT_TIMEOUT_SECS)?;
    for line in out.stdout.lines().chain(out.stderr.lines()) {
        log.detail(line);
    }
    Ok(out)
}

pub(crate) fn git_ok(
    log: &Log,
    project: &Project,
    args: &[&str],
    error: &str,
) -> Result<proc::Output, String> {
    let out = git(log, project, args)?;
    if out.ok {
        Ok(out)
    } else {
        Err(failure(error, args, &out))
    }
}

/// A failed Git command as the person sees it: `error`, then the cause in plain words when
/// Git's output shows one. Git's own text stays behind the details (`proc::DETAILS`).
pub(crate) fn failure(error: &str, args: &[&str], out: &proc::Output) -> String {
    let raw = out.message();
    let message = match (error.is_empty(), cause(&raw)) {
        (false, Some(c)) => format!("{error}\n\n{c}"),
        (false, None) => error.to_string(),
        (true, Some(c)) => c,
        (true, None) => "Git stopped with an error.".to_string(),
    };
    proc::with_details(message, &format!("> git {}\n{raw}", args.join(" ")))
}

/// Why Git failed, in plain words, for the failures people run into; otherwise the last line
/// Git marked as fatal or as an error. None when Git said neither.
pub(crate) fn cause(raw: &str) -> Option<String> {
    let lower = raw.to_lowercase();
    let has = |s: &str| lower.contains(s);
    let plain = |s: &str| Some(s.to_string());
    if has("would be overwritten by") {
        let names: Vec<&str> = raw
            .lines()
            .filter(|l| l.starts_with('\t'))
            .map(|l| l.trim().rsplit(['/', '\\']).next().unwrap_or(""))
            .filter(|n| !n.is_empty())
            .collect();
        return Some(match names.len() {
            0 => "Files you changed would be overwritten. Commit or stash them first.".to_string(),
            1..=3 => format!(
                "Files you changed would be overwritten: {}. Commit or stash them first.",
                names.join(", ")
            ),
            n => format!(
                "{n} files you changed would be overwritten, like {} and {}. Commit or stash them first.",
                names[0], names[1]
            ),
        });
    }
    if has("index.lock") {
        return plain(
            "Another Git program is busy in this project. Wait for it to finish, then try again.",
        );
    }
    if has("unable to push locked files") || has("cannot update locked files") {
        return plain(
            "Some of these files are locked by someone else, so they can't be pushed yet.",
        );
    }
    if has("[rejected]") || has("updates were rejected") || has("non-fast-forward") {
        return plain("The server has commits you don't have yet. Update first, then try again.");
    }
    if has("could not resolve host")
        || has("could not resolve proxy")
        || has("failed to connect")
        || has("connection timed out")
        || has("connection refused")
        || has("network is unreachable")
    {
        return plain("Can't reach the server. Check your internet connection, then try again.");
    }
    if has("authentication failed")
        || has("could not read username")
        || has("permission denied (publickey)")
        || has("returned error: 401")
        || has("returned error: 403")
    {
        return plain("The server didn't accept your sign-in. Sign in again, then try again.");
    }
    if has("no space left on device") {
        return plain("The disk is full. Free some space, then try again.");
    }
    if has("filename too long") {
        return plain(
            "A file path is too long for Windows. Turn on long paths for Git (core.longpaths), then try again.",
        );
    }
    if has("unable to unlink")
        || has("permission denied")
        || has("access is denied")
        || has("device or resource busy")
    {
        return plain(
            "A file is open in another program, so Git can't change it. Close Unreal Editor and anything else using the project, then try again.",
        );
    }
    if has("pre-receive hook declined") {
        return plain("The server's rules turned this push down.");
    }
    if has("conflict") && (has("could not apply") || has("merge conflict")) {
        return plain("Your changes and the other ones change the same lines.");
    }
    if has("does not appear to be a git repository") || has("no such remote") {
        return plain("This project has no server set up.");
    }
    raw.lines()
        .rev()
        .filter_map(|l| {
            l.trim()
                .strip_prefix("fatal: ")
                .or_else(|| l.trim().strip_prefix("error: "))
        })
        .find(|l| !l.is_empty() && !l.starts_with("failed to push some refs"))
        .map(|l| {
            let mut c = l.chars();
            let first = c
                .next()
                .map(|f| f.to_uppercase().collect::<String>())
                .unwrap_or_default();
            let line = format!("{first}{}", c.as_str());
            if line.ends_with(['.', '!', '?']) {
                line
            } else {
                format!("{line}.")
            }
        })
}

/// The project's Git hooks folder (`project.git_hooks_path`) and the hooks folders Git uses now.
/// Hooks are programs Git runs on commit, push and more, so the folder is only used once the
/// person said yes on the Setup screen.
#[derive(Debug, Clone, PartialEq)]
pub struct Hooks {
    /// As written in ue-dev-hub.toml, like "Hooks".
    pub folder: String,
    /// The value core.hooksPath gets: the folder relative to the top of the working tree, with
    /// forward slashes. Git resolves a relative value in each worktree, so every linked worktree
    /// uses its own checkout of the folder. Local settings are shared by all worktrees, so a full
    /// path would point all of them at one worktree's folder.
    pub wanted: String,
    /// The full path to this worktree's folder, which older hubs set.
    pub absolute: String,
    /// The local value is a full path an older hub set for another worktree of this repository,
    /// or for a folder that's gone (a worktree removed since).
    pub legacy: bool,
    /// core.hooksPath in this repository's own settings, or empty.
    pub local: String,
    /// core.hooksPath for all of this person's repositories, or empty.
    pub global: String,
}

impl Hooks {
    /// The project's folder is used in this worktree, as `wanted` or as an older full path.
    pub fn in_use(&self) -> bool {
        self.local == self.wanted
            || (!self.local.is_empty()
                && crate::settings::same_path(Path::new(&self.local), Path::new(&self.absolute)))
    }

    /// In use, but as a full path that breaks in the repository's other worktrees.
    pub fn outdated(&self) -> bool {
        self.in_use() && self.local != self.wanted
    }

    /// The hub may set or remove the local value: it's empty, or one the hub set.
    pub fn hub_may_change(&self, hub_set: Option<&str>) -> bool {
        self.local.is_empty()
            || self.in_use()
            || self.legacy
            || hub_set == Some(self.local.as_str())
    }
}

fn config_value(project: &Project, scope: &str) -> String {
    proc::run_timeout(
        "git",
        &["config", scope, "--get", "core.hooksPath"],
        Some(&project.root),
        30,
    )
    .map(|o| o.stdout)
    .unwrap_or_default()
}

/// The project's hooks folder and the current settings, if the project names a folder.
pub fn hooks(project: &Project) -> Option<Hooks> {
    let folder = project
        .config
        .project
        .git_hooks_path
        .clone()
        .filter(|h| !h.is_empty())?;
    let absolute = project
        .root
        .join(&folder)
        .to_string_lossy()
        .replace('\\', "/");
    let top = read(project, &["rev-parse", "--show-toplevel"]);
    let inside = top
        .as_deref()
        .and_then(|t| relative_to(&project.root, Path::new(t)));
    let rel = |under: &str| {
        let f = folder.replace('\\', "/");
        let f = f.trim_start_matches("./").trim_matches('/');
        if under.is_empty() {
            f.to_string()
        } else {
            format!("{under}/{f}")
        }
    };
    // Outside the working tree (a symlinked folder, say), only a full path works.
    let wanted = inside
        .as_deref()
        .map(rel)
        .unwrap_or_else(|| absolute.clone());
    let local = config_value(project, "--local");
    let legacy = inside.is_some_and(|under| older_full_path(project, &local, &rel(&under)));
    Some(Hooks {
        folder,
        wanted,
        absolute,
        local,
        global: config_value(project, "--global"),
        legacy,
    })
}

/// `path` relative to `top`, with forward slashes ("" for `top` itself), if it's inside it.
fn relative_to(path: &Path, top: &Path) -> Option<String> {
    // Canonical, so a short 8.3 name or a different spelling still matches Git's path.
    let norm = |p: &Path| {
        let full = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let full = full.to_string_lossy();
        let full = PathBuf::from(full.strip_prefix(r"\\?\").unwrap_or(&full));
        let clean: PathBuf = full.components().collect();
        clean
            .to_string_lossy()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_string()
    };
    let (path, top) = (norm(path), norm(top));
    let (pc, tc) = if cfg!(windows) {
        (path.to_lowercase(), top.to_lowercase())
    } else {
        (path.clone(), top.clone())
    };
    if pc == tc {
        return Some(String::new());
    }
    pc.strip_prefix(&format!("{tc}/"))
        .map(|_| path[top.len() + 1..].to_string())
}

/// Whether `local` is a full path an older hub set: the hooks folder (`rel`, relative to the top of
/// a working tree) in one of this repository's worktrees, or a folder of that name that's gone.
fn older_full_path(project: &Project, local: &str, rel: &str) -> bool {
    let path = Path::new(local);
    if local.is_empty() || !path.is_absolute() {
        return false;
    }
    let ends = |s: &str| {
        let s = s.replace('\\', "/");
        let s = s.trim_end_matches('/');
        if cfg!(windows) {
            s.to_lowercase()
                .ends_with(&format!("/{}", rel.to_lowercase()))
        } else {
            s.ends_with(&format!("/{rel}"))
        }
    };
    if !ends(local) {
        return false;
    }
    if !path.exists() {
        return true;
    }
    worktrees(project)
        .iter()
        .any(|w| same_dir(&w.path.join(rel), path))
}

/// Whether two paths are the same folder, also when one is written with short (8.3) names or
/// differently from how Git prints it.
pub(crate) fn same_dir(a: &Path, b: &Path) -> bool {
    let full = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    crate::settings::same_path(a, b) || crate::settings::same_path(&full(a), &full(b))
}

/// A path Git printed, with this system's separators: Git writes "C:/Users/..." on Windows too,
/// which next to the hub's own paths would show mixed separators.
pub fn native_path(git_path: &str) -> PathBuf {
    let p = git_path.trim();
    if cfg!(windows) {
        PathBuf::from(p.replace('/', "\\"))
    } else {
        PathBuf::from(p)
    }
}

/// One checkout of the repository, from `git worktree list --porcelain`.
#[derive(Debug, Clone, PartialEq)]
pub struct Worktree {
    pub path: PathBuf,
    /// The branch checked out, like "develop"; None on a detached HEAD.
    pub branch: Option<String>,
}

/// The repository's worktrees, the main one first. Empty if Git can't list them.
pub fn worktrees(project: &Project) -> Vec<Worktree> {
    parse_worktrees(&read(project, &["worktree", "list", "--porcelain"]).unwrap_or_default())
}

fn parse_worktrees(out: &str) -> Vec<Worktree> {
    out.split("\n\n")
        .filter_map(|block| {
            let mut path = None;
            let mut branch = None;
            for line in block.lines() {
                if let Some(p) = line.strip_prefix("worktree ") {
                    path = Some(native_path(p));
                } else if let Some(b) = line.strip_prefix("branch refs/heads/") {
                    branch = Some(b.to_string());
                }
            }
            Some(Worktree {
                path: path?,
                branch,
            })
        })
        .collect()
}

/// The other worktree that has `branch` checked out, if one does. Git refuses to move a branch
/// that's checked out elsewhere, since that would change another worktree's files under it.
pub fn checked_out_elsewhere(project: &Project, branch: &str) -> Option<PathBuf> {
    let here = read(project, &["rev-parse", "--show-toplevel"])?;
    worktrees(project)
        .into_iter()
        .find(|w| w.branch.as_deref() == Some(branch) && !same_dir(&w.path, Path::new(&here)))
        .map(|w| w.path)
}

/// Points this repository's core.hooksPath at the project's hooks folder.
pub fn use_hooks(log: &Log, project: &Project, hooks: &Hooks) -> Result<(), String> {
    git_ok(
        log,
        project,
        &["config", "--local", "core.hooksPath", &hooks.wanted],
        "Couldn't set the Git hooks folder.",
    )
    .map(|_| ())
}

/// Removes this repository's core.hooksPath, and gives Git LFS its own hooks again.
pub fn stop_using_hooks(log: &Log, project: &Project) -> Result<(), String> {
    git(
        log,
        project,
        &["config", "--local", "--unset", "core.hooksPath"],
    )?;
    lfs_hooks(log, project)
}

/// Without a hooks folder, LFS needs its own hooks. Never overwrites existing ones.
fn lfs_hooks(log: &Log, project: &Project) -> Result<(), String> {
    if git(log, project, &["config", "--get", "core.hooksPath"])?
        .stdout
        .is_empty()
    {
        git_ok(
            log,
            project,
            &["lfs", "install", "--local"],
            "Couldn't set up Git LFS.",
        )?;
    }
    Ok(())
}

/// Sets up the repository before launching: the team's Git hooks, Git LFS, and submodules.
/// The project's hooks folder is used unless the person turned it off (`use_project_hooks` is
/// `Some(false)`). `hub_set` is the core.hooksPath the hub set before. Returns the value it set,
/// if it set one.
pub fn prepare(
    log: &Log,
    project: &Project,
    use_project_hooks: Option<bool>,
    hub_set: Option<&str>,
) -> Result<Option<String>, String> {
    let mut set = None;
    match hooks(project) {
        Some(h) if use_project_hooks != Some(false) => {
            if h.outdated() {
                // An older hub's full path: the relative one works in every worktree.
                use_hooks(log, project, &h)?;
                set = Some(h.wanted.clone());
            } else if h.in_use() {
                // Already set up.
            } else if h.hub_may_change(hub_set) {
                // The folder moved, or the setting was lost: point it at the project's folder again.
                use_hooks(log, project, &h)?;
                set = Some(h.wanted.clone());
            } else {
                log.info(format!("This copy already uses Git hooks from {}, so the project's hooks folder isn't used.", h.local));
            }
        }
        _ => lfs_hooks(log, project)?,
    }

    for warning in update_submodules(log, project) {
        log.info(warning);
    }
    Ok(set)
}

/// Merges the server's copy of the branch (if it has commits this one doesn't) and then the
/// base branch into the current branch. On any failure everything goes back to `backup`.
fn merge_in(
    log: &Log,
    project: &Project,
    info: &UpdateInfo,
    target: &str,
    backup: &str,
    stash: Option<&str>,
) -> Result<(), String> {
    let mut sources = vec![];
    if info.server_has_more > 0 {
        sources.push(format!("origin/{}", info.branch));
    }
    sources.push(target.to_string());
    for source in &sources {
        let merge = git(log, project, &["merge", "--no-edit", source])?;
        if merge.ok {
            continue;
        }
        if repo_busy(project).is_some() {
            git(log, project, &["merge", "--abort"])?;
        }
        // Undo an earlier merge in this update too. The working tree has nothing uncommitted
        // (it was stashed), so this only moves the branch back.
        let saved = git(log, project, &["rev-parse", backup])?.stdout;
        if git(log, project, &["rev-parse", "HEAD"])?.stdout != saved {
            git(log, project, &["reset", "--hard", &saved])?;
        }
        if git(log, project, &["rev-parse", "HEAD"])?.stdout != saved
            || repo_busy(project).is_some()
        {
            return Err(format!(
                "The update failed and couldn't be undone automatically. {}",
                recovery_hint(backup)
            ));
        }
        if let Some(sha) = stash
            && !restore_stash(log, project, sha)?
        {
            return Err(format!(
                "The update didn't work, and your uncommitted changes couldn't be put back automatically. {}",
                recovery_hint(backup)
            ));
        }
        return Err(format!(
            "Your changes conflict with the latest changes from the team, so the hub couldn't update automatically. Nothing was changed. Whoever changed the same files has to combine the two versions by hand.\n\nGit said:\n{}",
            merge.message()
        ));
    }
    Ok(())
}

/// Brings submodules to the commits the project expects. Submodules with uncommitted changes are
/// left alone, since updating them could fail or detach them from local work. Returns warnings.
pub fn update_submodules(log: &Log, project: &Project) -> Vec<String> {
    if !project.root.join(".gitmodules").is_file() {
        return vec![];
    }
    let mut warnings = vec![];
    let listed = match git(
        log,
        project,
        &[
            "config",
            "-f",
            ".gitmodules",
            "-z",
            "--get-regexp",
            r"^submodule\..*\.path$",
        ],
    ) {
        Ok(o) if o.ok => o.stdout,
        // Exit code 1 means no submodule has a path.
        Ok(o) if o.stderr.is_empty() => return vec![],
        Ok(o) => return vec![format!("Couldn't read the submodules: {}", o.message())],
        Err(e) => return vec![e],
    };
    let paths = submodule_paths(&listed);
    if paths.is_empty() {
        return vec![];
    }
    // Only paths that are submodules in the current commit; .gitmodules can list old ones.
    let mut args = vec![
        "-c",
        "core.quotePath=false",
        "ls-files",
        "-z",
        "--stage",
        "--",
    ];
    args.extend(paths.iter().map(String::as_str));
    let registered = match git(log, project, &args) {
        Ok(o) if o.ok => gitlinks(&o.stdout),
        Ok(o) => return vec![format!("Couldn't read the submodules: {}", o.message())],
        Err(e) => return vec![e],
    };
    let mut clean = vec![];
    for path in paths.iter().filter(|p| registered.contains(p)) {
        let path = path.as_str();
        let dir = project.root.join(path);
        // Only an initialized submodule has its own .git; elsewhere `git status` would read the parent.
        if dir.join(".git").exists() {
            let dirty = proc::run_timeout(
                "git",
                &["--no-optional-locks", "status", "--porcelain"],
                Some(&dir),
                120,
            )
            .map(|o| !o.stdout.trim().is_empty())
            .unwrap_or(false);
            if dirty {
                warnings.push(format!("The submodule {path} has uncommitted changes, so it wasn't updated. Commit or discard them, then launch again."));
                continue;
            }
        }
        clean.push(path.to_string());
    }
    if !clean.is_empty() {
        let mut args = vec!["submodule", "update", "--init", "--recursive", "--"];
        args.extend(clean.iter().map(String::as_str));
        match git(log, project, &args) {
            Ok(o) if o.ok => {}
            Ok(o) => warnings.push(failure(
                &format!("Couldn't update the submodules ({}).", clean.join(", ")),
                &args,
                &o,
            )),
            Err(e) => warnings.push(e),
        }
    }
    warnings
}

/// Paths from `git config -z --get-regexp` output, where each entry is "key\npath\0". Paths may
/// contain spaces.
fn submodule_paths(out: &str) -> Vec<String> {
    out.split('\0')
        .filter_map(|entry| entry.split_once('\n').map(|(_, path)| path.to_string()))
        .filter(|p| !p.is_empty())
        .collect()
}

/// Submodule paths in `git ls-files -z --stage` output: "160000 <sha> <stage>\t<path>\0".
fn gitlinks(out: &str) -> Vec<String> {
    out.split('\0')
        .filter_map(|entry| entry.split_once('\t'))
        .filter(|(meta, _)| meta.starts_with("160000 "))
        .map(|(_, path)| path.to_string())
        .collect()
}

/// The `git log --pretty` format that [`parse_commit`] reads.
pub const LOG_FORMAT: &str = "--pretty=format:%h%x1f%an%x1f%ae%x1f%ar%x1f%s";

pub fn parse_commit(line: &str) -> Option<Commit> {
    let mut parts = line.splitn(5, '\u{1f}');
    Some(Commit {
        hash: parts.next()?.into(),
        author: parts.next()?.into(),
        email: parts.next()?.into(),
        when: parts.next()?.into(),
        subject: parts.next()?.into(),
    })
}

pub fn parse_log(out: &str) -> Vec<Commit> {
    out.lines().filter_map(parse_commit).collect()
}

/// The paths in "theirs" of `git lfs locks --verify --json`.
fn theirs_from_json(out: &str) -> Option<BTreeSet<String>> {
    let v: serde_json::Value = serde_json::from_str(out).ok()?;
    let theirs = v.get("theirs")?.as_array()?;
    Some(
        theirs
            .iter()
            .filter_map(|l| l.get("path")?.as_str().map(str::to_string))
            .collect(),
    )
}

/// Paths of uncommitted changes (staged, unstaged and untracked), relative to the repo root.
pub(crate) fn local_changes(log: &Log, project: &Project) -> Result<Vec<String>, String> {
    let error = "Couldn't read your local changes.";
    let changed = git_ok(
        log,
        project,
        &["-c", "core.quotePath=false", "diff", "--name-only", "HEAD"],
        error,
    )?
    .stdout;
    let untracked = git_ok(
        log,
        project,
        &[
            "-c",
            "core.quotePath=false",
            "ls-files",
            "--others",
            "--exclude-standard",
        ],
        error,
    )?
    .stdout;
    Ok(changed
        .lines()
        .chain(untracked.lines())
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect())
}

fn upstream_target(info: &UpdateInfo) -> String {
    update_target(
        info.on_default_branch || info.base_from_server,
        &info.default_branch,
    )
}

/// What an update brings in: the server's base branch when you're on it, otherwise your local
/// copy of it (which the check fast-forwards). Full ref names, so a local branch that happens to
/// be called "origin/develop" can't stand in.
pub(crate) fn update_target(on_base: bool, base: &str) -> String {
    if on_base {
        format!("refs/remotes/origin/{base}")
    } else {
        format!("refs/heads/{base}")
    }
}

/// An unfinished Git operation, or a lock file another program left behind.
pub(crate) fn repo_busy(project: &Project) -> Option<String> {
    let git_dir =
        read(project, &["rev-parse", "--absolute-git-dir"]).map(std::path::PathBuf::from)?;
    if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists() {
        return Some("A rebase was started earlier and never finished, probably in another Git program. Finish or abort it there, then try again.".into());
    }
    if git_dir.join("MERGE_HEAD").exists()
        || git_dir.join("CHERRY_PICK_HEAD").exists()
        || git_dir.join("REVERT_HEAD").exists()
    {
        return Some("A merge or cherry-pick was started earlier and never finished, probably in another Git program. Finish or abort it there, then try again.".into());
    }
    if git_dir.join("index.lock").exists() {
        return Some("Another program is using Git right now (index.lock exists). Close Rider, Fork, GitHub Desktop and Unreal's Git plugin, then try again. If none of them are open, Git was probably cut off halfway and left the lock file behind. Then it's safe to delete .git/index.lock.".into());
    }
    None
}

pub(crate) fn count(log: &Log, project: &Project, range: &str) -> Result<usize, String> {
    Ok(git_ok(
        log,
        project,
        &["rev-list", "--count", range],
        "Couldn't compare branches.",
    )?
    .stdout
    .trim()
    .parse()
    .unwrap_or(0))
}

/// Like `check_updates`, for when nothing has been started for it: while a job or step runs it
/// doesn't fetch at all, since fetching moves the refs that step relies on (and `develop:develop`
/// even changes a local branch). It then answers from what was fetched last. A flow alone, like
/// Update & Launch, doesn't count: it checks for updates itself before its steps start.
pub fn check_updates_if_idle(log: &Log, project: &Project) -> Result<UpdateInfo, String> {
    check(log, project, crate::jobs::busy_except_flow().is_none())
}

/// What an update would bring in, after fetching the latest from the server. Only for the step
/// that's about to update, or when nothing else runs.
pub fn check_updates(log: &Log, project: &Project) -> Result<UpdateInfo, String> {
    check(log, project, true)
}

fn check(log: &Log, project: &Project, fetch: bool) -> Result<UpdateInfo, String> {
    let branch = project
        .current_branch()
        .ok_or("This folder isn't a Git repository.")?;
    if branch == "HEAD" {
        return Err("You're not on a branch right now (detached HEAD), so the hub can't update. Switch to your branch first.".into());
    }
    if read(project, &["rev-parse", "--verify", "-q", "HEAD"]).is_none() {
        return Err(format!(
            "'{branch}' has no commits yet, so there's nothing to update. Make the first commit, then update."
        ));
    }
    let default_branch = project.default_branch();
    let on_default_branch = branch == default_branch;
    let base_from_server =
        !on_default_branch && checked_out_elsewhere(project, &default_branch).is_some();
    let _fetching = FETCH.lock().unwrap_or_else(|e| e.into_inner());

    if !fetch {
        log.info("Something else is running, so this shows what was downloaded last.");
    } else if on_default_branch || base_from_server {
        git_ok(
            log,
            project,
            &["fetch", "origin", &default_branch],
            &format!(
                "Couldn't download the latest '{default_branch}'. Check your internet connection."
            ),
        )?;
    } else {
        // Fast-forward the local default branch without switching to it.
        let refspec = format!("{default_branch}:{default_branch}");
        let out = git(log, project, &["fetch", "origin", &refspec])?;
        if !out.ok {
            return Err(match cause(&out.message()) {
                Some(_) => failure(
                    &format!("Couldn't update '{default_branch}'."),
                    &["fetch", "origin", &refspec],
                    &out,
                ),
                None => proc::with_details(
                    format!(
                        "Couldn't update '{default_branch}'. Either there's no internet connection, or your local '{default_branch}' has commits that aren't on the server. Check your connection and try again."
                    ),
                    &out.message(),
                ),
            });
        }
    }
    if fetch && !on_default_branch {
        // Also fetch your own branch, to see whether the server has commits you don't.
        let _ = git(log, project, &["fetch", "origin", &branch]);
    }

    // Read after the fetch, so a setting the team changed today counts from this update on.
    let git_settings = project.git_settings();
    let mut info = UpdateInfo {
        branch: branch.clone(),
        default_branch: default_branch.clone(),
        on_default_branch,
        base_from_server,
        commits: vec![],
        my_commits: 0,
        has_local_changes: false,
        can_push: false,
        conflicting_files: vec![],
        editor_running: proc::editor_running_for(&project.uproject),
        server_has_more: 0,
        repo_busy: repo_busy(project),
        strategy: git_settings.update,
        push_policy: git_settings.push,
        blocked_reason: None,
        server_sha: None,
        other_version: None,
        config_problem: project.config_git_problem.clone(),
    };

    let target = upstream_target(&info);
    let out = git_ok(
        log,
        project,
        &["log", LOG_FORMAT, &format!("{branch}..{target}")],
        "Couldn't read the list of changes.",
    )?;
    info.commits = parse_log(&out.stdout);
    info.my_commits = count(log, project, &format!("{target}..{branch}"))?;
    info.has_local_changes = !git(
        log,
        project,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain",
            "--untracked-files=no",
        ],
    )?
    .stdout
    .is_empty();

    if !info.commits.is_empty() {
        let local = local_changes(log, project)?;
        if !local.is_empty() {
            let incoming_range = format!("HEAD...{target}");
            let incoming = git_ok(
                log,
                project,
                &[
                    "-c",
                    "core.quotePath=false",
                    "diff",
                    "--name-only",
                    &incoming_range,
                ],
                "Couldn't list the incoming changes.",
            )?
            .stdout;
            info.conflicting_files = incoming
                .lines()
                .filter(|f| local.iter().any(|l| l == f))
                .map(str::to_string)
                .collect();
        }
    }

    if !on_default_branch && remote_branch_exists(log, project, &branch)? {
        info.can_push = true;
        let sha = git_ok(
            log,
            project,
            &["rev-parse", &format!("refs/remotes/origin/{branch}")],
            "Couldn't read your branch on the server.",
        )?
        .stdout;
        info.server_has_more = if info.strategy == UpdateStrategy::Merge {
            count(log, project, &format!("refs/heads/{branch}..{sha}"))?
        } else {
            foreign_server_commits(log, project, &branch, &sha)?
        };
        if info.server_has_more > 0 {
            let mut version = git_versions::other_version(project, &branch, &sha);
            if let Some(v) = &mut version
                && v.newer == Side::Server
            {
                v.blocked_reason = match info.basic_blocker() {
                    Some(reason) => Some(reason),
                    None => git_versions::blocker(log, project, &sha)?,
                };
            }
            info.other_version = version;
        }
        info.server_sha = Some(sha);
    }
    if !info.commits.is_empty() {
        info.blocked_reason = info.blocker();
    }
    Ok(info)
}

/// The stash entries: sha and position, newest first.
fn stash_list(log: &Log, project: &Project) -> Result<Vec<(String, String)>, String> {
    Ok(git_ok(
        log,
        project,
        &["stash", "list", "--format=%H%x09%gs"],
        "Couldn't read the Git stash.",
    )?
    .stdout
    .lines()
    .filter_map(|l| l.split_once('\t'))
    .map(|(sha, subject)| (sha.to_string(), subject.to_string()))
    .collect())
}

/// The sha of the stash entry whose message is `message`, if `git stash push` saved one.
fn find_stash(log: &Log, project: &Project, message: &str) -> Result<Option<String>, String> {
    // The subject is "On <branch>: <message>".
    Ok(stash_list(log, project)?
        .into_iter()
        .find(|(_, subject)| subject.ends_with(&format!(": {message}")))
        .map(|(sha, _)| sha))
}

/// Runs a Git command that only reads. These run just because a project was opened, so they
/// never start the repository's file monitor: a folder from an archive or USB stick could name
/// any program as its core.fsmonitor.
pub(crate) fn read(project: &Project, args: &[&str]) -> Option<String> {
    let args: Vec<&str> = READ_ONLY
        .iter()
        .copied()
        .chain(args.iter().copied())
        .collect();
    proc::run_timeout("git", &args, Some(&project.root), 120)
        .ok()
        .filter(|o| o.ok)
        .map(|o| o.stdout)
}

/// `file` as the server's base branch has it, unless this folder changed the file: in a commit
/// of its branch or without one. Then the folder's own version counts.
fn team_version(project: &Project, file: &Path) -> Option<String> {
    let base = format!("refs/remotes/origin/{}", base_branch(project));
    let file = file.to_str()?.replace('\\', "/");
    let text = read(project, &["show", &format!("{base}:./{file}")])?;
    // Compared with where the branch left the base branch, so what the base branch changed since
    // doesn't count as a change here.
    read(
        project,
        &["diff", "--quiet", "--merge-base", &base, "--", &file],
    )?;
    Some(text)
}

pub fn base_branch(project: &Project) -> String {
    if let Some(b) = project
        .config
        .project
        .base_branch
        .clone()
        .filter(|b| !b.is_empty())
    {
        return b;
    }
    read(
        project,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .and_then(|o| o.strip_prefix("origin/").map(str::to_string))
    .filter(|b| config::is_branch_name(b))
    .or_else(|| server_head_branch(project))
    .or_else(|| {
        ["main", "master", "develop"]
            .into_iter()
            .find(|b| {
                read(
                    project,
                    &[
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        &format!("refs/remotes/origin/{b}"),
                    ],
                )
                .is_some()
            })
            .map(str::to_string)
    })
    .unwrap_or_else(|| "main".into())
}

/// The server's default branch, asked from the server when the clone doesn't know it (no
/// `origin/HEAD`). Answers are kept for this run; failures are tried again after a while.
fn server_head_branch(project: &Project) -> Option<String> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    /// The answer for each project, and when it was asked.
    type Answers = HashMap<PathBuf, (Option<String>, Instant)>;
    static CACHE: Mutex<Option<Answers>> = Mutex::new(None);
    let lock = || CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((branch, when)) = lock().get_or_insert_with(HashMap::new).get(&project.root)
        && (branch.is_some() || when.elapsed() < Duration::from_secs(300))
    {
        return branch.clone();
    }
    let branch = proc::run_timeout(
        "git",
        &["ls-remote", "--symref", "origin", "HEAD"],
        Some(&project.root),
        15,
    )
    .ok()
    .filter(|o| o.ok)
    .and_then(|o| parse_symref_head(&o.stdout));
    lock()
        .get_or_insert_with(HashMap::new)
        .insert(project.root.clone(), (branch.clone(), Instant::now()));
    branch
}

/// The branch in `git ls-remote --symref origin HEAD` output: "ref: refs/heads/develop\tHEAD".
fn parse_symref_head(out: &str) -> Option<String> {
    out.lines()
        .find_map(|l| l.strip_prefix("ref: refs/heads/"))
        .and_then(|rest| rest.split_whitespace().next())
        .map(str::to_string)
        .filter(|b| config::is_branch_name(b))
}

/// The most of your own commits the home screen lists.
const MINE_LIMIT: usize = 30;

/// The most uncommitted files the home screen lists.
const CHANGED_LIMIT: usize = 200;

/// Reads `git status --porcelain` lines. The first line may have lost its leading space to
/// trimming, so the status is taken from before the path, however wide it is.
fn parse_changed(out: &str) -> Vec<ChangedFile> {
    out.lines()
        .filter(|l| l.len() > 2)
        .map(|l| {
            let b = l.as_bytes();
            let (status, path) = if b[2] == b' ' {
                (&l[..2], &l[3..])
            } else {
                (&l[..1], &l[2..])
            };
            let path = path
                .rsplit_once(" -> ")
                .map_or(path, |(_, new)| new)
                .trim_matches('"');
            let kind = if status.contains('?') {
                "U"
            } else if status.contains('R') {
                "R"
            } else if status.contains('D') {
                "D"
            } else if status.contains('A') {
                "A"
            } else {
                "M"
            };
            ChangedFile {
                kind: kind.into(),
                path: path.into(),
            }
        })
        .collect()
}

/// The most incoming commits the home screen lists.
const INCOMING_LIMIT: usize = 300;

/// How many commits `range` has, 0 when Git can't tell.
fn count_quiet(project: &Project, range: &str) -> usize {
    read(project, &["rev-list", "--count", range])
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
}

/// The branch, changes and commits. With `fetch`, downloads the latest refs first. Fetching
/// only updates `origin/*`; it never changes your branches or files.
pub fn status(project: &Project, fetch: bool) -> Result<RepoStatus, String> {
    let branch = project
        .current_branch()
        .ok_or("This folder isn't a Git repository.")?;
    let base = project.default_branch();
    let mut fetch_error = None;
    // Never fetch while a step runs: a fetch in the middle of an update or push could move the
    // server refs its safety checks rely on.
    if fetch && crate::jobs::busy_with().is_none() {
        let _fetching = FETCH.lock().unwrap_or_else(|e| e.into_inner());
        // Fetching updates refs, which runs the reference-transaction hook; this fetch only
        // happens because the home screen is open, so it runs no hooks.
        let args: Vec<&str> = READ_ONLY
            .iter()
            .copied()
            .chain(["fetch", "--quiet", "origin"])
            .collect();
        match proc::run_timeout("git", &args, Some(&project.root), 180) {
            Ok(out) if !out.ok => fetch_error = Some(failure("", &args, &out)),
            Ok(_) => {}
            Err(e) => fetch_error = Some(e),
        }
    }
    // Full ref names, so a local branch that happens to be called "origin/develop" can't stand in.
    let upstream = format!("refs/remotes/origin/{base}");
    let range = format!("HEAD..{upstream}");
    let incoming = parse_log(
        &read(
            project,
            &["log", LOG_FORMAT, "-n", &INCOMING_LIMIT.to_string(), &range],
        )
        .unwrap_or_default(),
    );
    let mine = if branch == base {
        Vec::new()
    } else {
        parse_log(
            &read(
                project,
                &[
                    "log",
                    LOG_FORMAT,
                    "-n",
                    &MINE_LIMIT.to_string(),
                    &format!("{upstream}..HEAD"),
                ],
            )
            .unwrap_or_default(),
        )
    };
    let incoming_total = if incoming.len() < INCOMING_LIMIT {
        incoming.len()
    } else {
        count_quiet(project, &range)
    };

    let remote_ref = format!("refs/remotes/origin/{branch}");
    let on_server = read(project, &["rev-parse", "--verify", "--quiet", &remote_ref]).is_some();
    // Commits here that the server's copy of the branch doesn't have, and the other way round.
    let (only_here, server_only) = if on_server {
        (
            count_quiet(project, &format!("{remote_ref}..HEAD")),
            count_quiet(project, &format!("HEAD..{remote_ref}")),
        )
    } else {
        (count_quiet(project, &format!("{upstream}..HEAD")), 0)
    };
    let server = match (on_server, only_here, server_only) {
        (false, _, _) => "notOnServer",
        (true, 0, 0) => "upToDate",
        (true, _, 0) => "ahead",
        (true, 0, _) => "behind",
        _ => "diverged",
    };
    let version = if server == "diverged" {
        read(project, &["rev-parse", &remote_ref])
            .and_then(|sha| git_versions::other_version(project, &branch, &sha))
    } else {
        None
    };
    let newer = version.as_ref().map(|v| v.newer);
    // Which of the listed commits aren't pushed, by the same short hash, and how many in all.
    let (unpushed, unpushed_total) = match version {
        // The old copies of commits the server has rebased were pushed once.
        Some(v) if v.newer == Side::Server => {
            let own: Vec<String> = v.here_only.into_iter().map(|c| c.hash).collect();
            let total = own.len();
            (own, total)
        }
        _ if only_here == 0 => (vec![], 0),
        _ => {
            // What came from the base branch, by an update or a rebase, is on the server already.
            let mut revs = vec!["HEAD", "--not", &upstream];
            if on_server {
                revs.push(&remote_ref);
            }
            let limit = MINE_LIMIT.to_string();
            let list = [&["log", "--format=%h", "-n", &limit], &revs[..]].concat();
            let count = [&["rev-list", "--count"], &revs[..]].concat();
            (
                read(project, &list)
                    .map(|o| o.lines().map(str::to_string).collect())
                    .unwrap_or_default(),
                read(project, &count)
                    .and_then(|o| o.trim().parse().ok())
                    .unwrap_or(0),
            )
        }
    };

    let changed_all = read(
        project,
        &[
            "--no-optional-locks",
            "-c",
            "core.quotepath=off",
            "status",
            "--porcelain",
        ],
    )
    .map(|s| parse_changed(&s))
    .unwrap_or_default();
    let unsaved_files = changed_all.len();
    let changed: Vec<ChangedFile> = changed_all.into_iter().take(CHANGED_LIMIT).collect();

    Ok(RepoStatus {
        on_base_branch: branch == base,
        ahead: if branch == base {
            0
        } else {
            count_quiet(project, &format!("{upstream}..HEAD"))
        },
        branch,
        base_branch: base,
        incoming,
        incoming_total,
        server: server.into(),
        newer,
        unpushed,
        unpushed_total,
        server_only,
        unsaved_files,
        changed,
        mine,
        fetch_error,
    })
}

/// One fetch at a time: the home screen's "Check for changes" and an update can overlap.
pub static FETCH: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Where a branch's backups are kept. Slashes are escaped, so `feat/x` and `feat-x` never share
/// a folder. The Git addon names its restore points the same way.
fn backup_dir(branch: &str) -> String {
    format!(
        "{BACKUP_PREFIX}/{}/",
        branch
            .replace('%', "%25")
            .replace('/', "%2F")
            .replace('\\', "%5C")
    )
}

/// The folders that hold `branch`'s backups: its own, and the one older versions used (slashes
/// as dashes) while that can only be this branch's, because no branch has that name itself.
fn backup_dirs(log: &Log, project: &Project, branch: &str) -> Vec<String> {
    let dir = backup_dir(branch);
    let owner = branch.replace(['/', '\\'], "-");
    let legacy = format!("{BACKUP_PREFIX}/{owner}/");
    let taken = git(
        log,
        project,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{owner}"),
        ],
    )
    .is_ok_and(|o| o.ok);
    if legacy == dir || taken {
        vec![dir]
    } else {
        vec![dir, legacy]
    }
}

/// Commits on the server's copy of the branch that are neither here nor in one of the hub's
/// backups. Commits in a backup were yours before a rebase that wasn't force pushed (unticked, or
/// the push failed), so they don't count: a force push replaces them with their rebased versions.
/// `server` is the server's commit as it was read for this check, never re-read later.
pub(crate) fn foreign_server_commits(
    log: &Log,
    project: &Project,
    branch: &str,
    server: &str,
) -> Result<usize, String> {
    let globs = backup_globs(log, project, branch);
    let mut args = vec!["rev-list", "--count", server, "--not", "HEAD"];
    args.extend(globs.iter().map(String::as_str));
    let out = git_ok(
        log,
        project,
        &args,
        "Couldn't compare your branch with the server.",
    )?;
    Ok(out.stdout.trim().parse().unwrap_or(0))
}

/// The hub's backups of `branch`, as arguments for a Git command that lists commits.
pub(crate) fn backup_globs(log: &Log, project: &Project, branch: &str) -> Vec<String> {
    backup_dirs(log, project, branch)
        .iter()
        .map(|d| format!("--glob={d}*"))
        .collect()
}

pub(crate) fn remote_branch_exists(
    log: &Log,
    project: &Project,
    branch: &str,
) -> Result<bool, String> {
    let r = format!("refs/remotes/origin/{branch}");
    Ok(git(log, project, &["rev-parse", "--verify", "--quiet", &r])?.ok)
}

const BACKUP_PREFIX: &str = "refs/ue-dev-hub/backups";
const KEEP_BACKUPS: usize = 20;

/// Saves HEAD (and the uncommitted changes, if given) under refs/ue-dev-hub/backups, so
/// nothing can get lost even if every later step fails. Only the newest 20 per branch are kept.
fn backup(
    log: &Log,
    project: &Project,
    branch: &str,
    stash: Option<&str>,
) -> Result<String, String> {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let dir = backup_dir(branch);
    // A second backup in the same second gets a counter instead of replacing the first, which
    // may be the one that marks commits already on the server. The counter sorts it as newer.
    let mut name = format!("{dir}{stamp}");
    for n in 1.. {
        if !git(log, project, &["rev-parse", "--verify", "--quiet", &name])?.ok {
            break;
        }
        name = format!("{dir}{stamp}-{n:02}");
    }
    git_ok(
        log,
        project,
        &["update-ref", &name, "HEAD"],
        "Couldn't back up your branch, so nothing was changed.",
    )?;
    if let Some(sha) = stash {
        let changes = format!("{name}-uncommitted");
        git_ok(
            log,
            project,
            &["update-ref", &changes, sha],
            "Couldn't back up your uncommitted changes, so nothing was changed.",
        )?;
    }

    let refs = git(
        log,
        project,
        &[
            "for-each-ref",
            "--sort=-refname",
            "--format=%(refname)",
            &dir,
        ],
    )?
    .stdout;
    let snapshots: Vec<&str> = refs
        .lines()
        .filter(|r| !r.ends_with("-uncommitted"))
        .collect();
    for old in snapshots
        .iter()
        .skip(KEEP_BACKUPS)
        .filter(|r| !marks_server_commits(log, project, branch, r))
    {
        let _ = git(log, project, &["update-ref", "-d", old]);
        let _ = git(
            log,
            project,
            &["update-ref", "-d", &format!("{old}-uncommitted")],
        );
    }
    Ok(name)
}

/// Whether the backup `point` holds commits that are on the server's copy of `branch` but not
/// here. Such backups are how an update and a push tell your own earlier commits from a
/// teammate's (see `foreign_server_commits`), so they're never pruned while that's so.
fn marks_server_commits(log: &Log, project: &Project, branch: &str, point: &str) -> bool {
    let remote = format!("refs/remotes/origin/{branch}");
    let Ok(base) = git(log, project, &["merge-base", point, &remote]) else {
        return false;
    };
    !base.stdout.trim().is_empty()
        && !git(
            log,
            project,
            &["merge-base", "--is-ancestor", base.stdout.trim(), "HEAD"],
        )
        .is_ok_and(|o| o.ok)
}

/// Puts the stashed changes back. If that conflicts, the half-applied changes are undone so the
/// files match the updated commit, and the stash stays (Git keeps it on a failed pop). The
/// changes are in the backup too, so they can't get lost.
///
/// Applies the stash by its sha, never stash@{0}: another worktree may have stashed since.
fn restore_stash(log: &Log, project: &Project, sha: &str) -> Result<bool, String> {
    if git(log, project, &["stash", "apply", "--index", sha])?.ok
        || git(log, project, &["stash", "apply", sha])?.ok
    {
        // Drop that entry, wherever it is in the list now.
        if let Some(i) = stash_list(log, project)?.iter().position(|(s, _)| s == sha) {
            git(log, project, &["stash", "drop", &format!("stash@{{{i}}}")])?;
        }
        return Ok(true);
    }
    git(log, project, &["reset", "--hard", "HEAD"])?;
    Ok(false)
}

fn recovery_hint(backup: &str) -> String {
    format!(
        "Nothing is lost: your branch was saved as {backup}, and your uncommitted changes (if any) as {backup}-uncommitted. Don't keep working until this is sorted out, so nothing gets mixed up."
    )
}

/// Downloads the art and audio files that `refs` need, with progress in the log.
pub(crate) fn fetch_large_files(log: &Log, project: &Project, refs: &[&str]) -> Result<(), String> {
    log.info("Downloading the new art and audio files (Git LFS) ...");
    let mut lfs = proc::command("git");
    lfs.args(["lfs", "fetch", "origin"])
        .args(refs)
        .current_dir(&project.root);
    let (lfs_ok, lfs_lines) = proc::stream(log, lfs, None, |_| true)?;
    if !lfs_ok {
        let tail: Vec<&str> = lfs_lines
            .iter()
            .rev()
            .take(6)
            .rev()
            .map(String::as_str)
            .collect();
        return Err(format!(
            "Couldn't download the new art and audio files (Git LFS). Check your internet connection and try again. Nothing was changed.\n\nGit said:\n{}",
            tail.join("\n")
        ));
    }
    Ok(())
}

/// Sets the uncommitted changes aside in a stash and backs the branch up, the last things before
/// an update changes it. Returns the backup and the stash, if there was anything to stash.
pub(crate) fn set_aside(
    log: &Log,
    project: &Project,
    info: &UpdateInfo,
) -> Result<(String, Option<String>), String> {
    // Only trust the stash the hub just made, found by its own message. `git stash push`
    // succeeds without saving anything when the only changes are inside submodules, and the
    // stash is shared by all worktrees, so stash@{0} may be an older one or another worktree's.
    let mut stash_sha = None;
    if info.has_local_changes {
        let message = format!("ue-dev-hub: before update ({})", crate::jobs::now_ms());
        git_ok(
            log,
            project,
            &["stash", "push", "-m", &message],
            "Couldn't set your changes aside before updating. Nothing was changed.",
        )?;
        stash_sha = find_stash(log, project, &message)?;
    }
    let stash = stash_sha.as_deref();
    let backup = match backup(log, project, &info.branch, stash) {
        Ok(b) => b,
        Err(e) => {
            if let Some(sha) = stash {
                let _ = restore_stash(log, project, sha);
            }
            return Err(e);
        }
    };
    log.info(format!("Saved a backup of '{}' as {backup}.", info.branch));

    // The last moment to back out: the editor may have been started while the dialog was open.
    if proc::editor_running_for(&project.uproject) {
        if let Some(sha) = stash
            && !restore_stash(log, project, sha)?
        {
            return Err(format!(
                "Unreal Editor was started, so the update was cancelled. {}",
                recovery_hint(&backup)
            ));
        }
        return Err(
            "Unreal Editor was started, so the update was cancelled. Nothing was changed.".into(),
        );
    }
    Ok((backup, stash_sha))
}

/// Undoes a rebase that failed: the branch and the uncommitted changes go back to how they were.
/// Returns what to tell the person, with `conflict` for when Git couldn't combine the commits.
pub(crate) fn failed_rebase(
    log: &Log,
    project: &Project,
    rebase: &proc::Output,
    backup: &str,
    stash: Option<&str>,
    conflict: &str,
) -> String {
    let undo = || -> Result<String, String> {
        // Only abort a rebase that actually started; otherwise there's nothing to undo.
        let started = repo_busy(project).is_some();
        let aborted = !started || git(log, project, &["rebase", "--abort"])?.ok;
        let head = git(log, project, &["rev-parse", "HEAD"])?.stdout;
        let saved = git(log, project, &["rev-parse", backup])?.stdout;
        if !aborted || head != saved {
            return Err(format!(
                "The update failed and couldn't be undone automatically. {}",
                recovery_hint(backup)
            ));
        }
        if let Some(sha) = stash
            && !restore_stash(log, project, sha)?
        {
            return Err(format!(
                "The update didn't work, and your uncommitted changes couldn't be put back automatically. {}",
                recovery_hint(backup)
            ));
        }
        let said = rebase.message();
        let network = [
            "smudge",
            "git-lfs",
            "Could not resolve host",
            "unable to access",
            "timed out",
            "Connection reset",
            "Failed to connect",
        ]
        .iter()
        .any(|n| said.contains(n));
        let what = if network {
            "Downloading files for the update failed, probably because of the internet connection. Try again in a moment."
        } else if started {
            conflict
        } else {
            "Git couldn't start the update. Check what Git said below and try again."
        };
        Ok(format!("{what} Nothing was changed.\n\nGit said:\n{said}"))
    };
    undo().unwrap_or_else(|e| e)
}

/// Puts the uncommitted changes back after the branch moved.
pub(crate) fn put_back(
    log: &Log,
    project: &Project,
    backup: &str,
    stash: Option<&str>,
) -> Result<(), String> {
    if let Some(sha) = stash
        && !restore_stash(log, project, sha)?
    {
        return Err(format!(
            "Updated, but your uncommitted changes couldn't be put back automatically. {}",
            recovery_hint(backup)
        ));
    }
    Ok(())
}

/// Brings the latest default branch into the current branch, by merging or rebasing as the
/// project says, and pushes it if `push` is set (or the project says always).
pub fn apply_update(log: &Log, project: &Project, push: bool) -> Result<UpdateResult, String> {
    let info = check_updates(log, project)?;
    // Never update with Git settings that may not be the team's, like merge instead of rebase.
    if let Some(problem) = &info.config_problem {
        return Err(problem.clone());
    }
    let merging = info.strategy == UpdateStrategy::Merge;
    let push = match info.push_policy {
        PushPolicy::Always => true,
        PushPolicy::Never => false,
        PushPolicy::Ask => push,
    };
    if info.commits.is_empty() {
        log.info("Already up to date.");
        return Ok(UpdateResult {
            backup: String::new(),
            pushed: false,
            commits: 0,
            warnings: vec![],
        });
    }
    // Checked again here: the dialog may have been open for minutes.
    if let Some(reason) = info.blocker() {
        return Err(reason);
    }

    // Download the new art and audio files first, with progress in the log. The rebase is quick
    // afterwards, and a dropped connection fails here, before anything changed.
    let target = upstream_target(&info);
    let server_copy = format!("origin/{}", info.branch);
    let mut refs = vec![target.as_str()];
    if merging && info.server_has_more > 0 {
        refs.push(&server_copy);
    }
    fetch_large_files(log, project, &refs)?;
    let (backup, stash_sha) = set_aside(log, project, &info)?;
    let stash = stash_sha.as_deref();

    if merging {
        merge_in(log, project, &info, &target, &backup, stash)?;
    }
    let rebase = if merging {
        None
    } else {
        Some(git(
            log,
            project,
            &["-c", "rebase.autoStash=false", "rebase", &target],
        )?)
    };
    if let Some(rebase) = rebase.filter(|r| !r.ok) {
        return Err(failed_rebase(
            log,
            project,
            &rebase,
            &backup,
            stash,
            "Your commits conflict with the latest changes from the team, so the hub couldn't update automatically. The two versions have to be combined by hand.",
        ));
    }

    let warnings = update_submodules(log, project);
    put_back(log, project, &backup, stash)?;

    let mut pushed = false;
    if push && info.can_push {
        let refspec = format!("HEAD:refs/heads/{}", info.branch);
        if merging {
            // A merge only adds commits, so a normal push does it.
            git_ok(
                log,
                project,
                &["push", "origin", &refspec],
                &format!(
                    "Updated your branch here, but couldn't push it to the server. Your work is safe on this computer (backup: {backup}). Check your connection and push again."
                ),
            )?;
        } else {
            // Only replace the server's branch if it's still what we checked: never someone else's push.
            let expected = info
                .server_sha
                .clone()
                .ok_or("Couldn't read your branch on the server.")?;
            let lease = format!("--force-with-lease=refs/heads/{}:{expected}", info.branch);
            git_ok(
                log,
                project,
                &["push", &lease, "origin", &refspec],
                &format!(
                    "Updated your branch here, but couldn't force push it to the server. Your work is safe on this computer (backup: {backup}). Check your connection and push again."
                ),
            )?;
        }
        pushed = true;
    }
    log.info(format!(
        "{} {} new change(s) {} '{}'{}.",
        if merging { "Merged" } else { "Rebased onto" },
        info.commits.len(),
        if merging { "into" } else { "for" },
        info.branch,
        if pushed { " and pushed it" } else { "" }
    ));
    Ok(UpdateResult {
        backup,
        pushed,
        commits: info.commits.len(),
        warnings,
    })
}

/// Git, for every project.
#[derive(Debug)]
pub struct Git;

pub static GIT: Git = Git;

impl Vcs for Git {
    fn requirements(&self) -> Vec<Requirement> {
        vec![
            Requirement {
                id: "git",
                title: "Git",
                installed: proc::exists("git", "--version"),
                why: "Git is needed to download the project. Install it, then restart the hub.",
                download: ("Download Git", "https://git-scm.com/downloads"),
            },
            Requirement {
                id: "gitLfs",
                title: "Git LFS",
                installed: proc::run("git", &["lfs", "version"], None).is_ok_and(|o| o.ok),
                why: "Git LFS is needed to download the game's art and audio files.",
                download: ("Download Git LFS", "https://git-lfs.com"),
            },
        ]
    }

    fn stored_files(&self, p: &Project) -> Result<Option<super::StoredFiles>, String> {
        super::git_lfs::stored_files(p)
    }

    fn delete_old_versions(&self, log: &Log, p: &Project) -> Result<super::Freed, String> {
        super::git_lfs::delete_old_versions(log, p)
    }

    fn manages(&self, p: &Project) -> bool {
        p.root.ancestors().any(|d| d.join(".git").exists())
    }

    fn current_branch(&self, p: &Project) -> Option<String> {
        // symbolic-ref names the branch even before its first commit, where rev-parse fails.
        // On a detached HEAD it fails instead, and rev-parse answers "HEAD".
        read(p, &["symbolic-ref", "--short", "-q", "HEAD"])
            .or_else(|| read(p, &["rev-parse", "--abbrev-ref", "HEAD"]))
    }

    fn base_branch(&self, p: &Project) -> String {
        base_branch(p)
    }

    fn head(&self, p: &Project) -> Option<Head> {
        let out = read(p, &["log", "-1", "--format=%H%x1f%h%x1f%s"])?;
        let mut parts = out.splitn(3, '\u{1f}');
        Some(Head {
            id: parts.next()?.to_string(),
            short: parts.next()?.to_string(),
            subject: parts.next().unwrap_or_default().to_string(),
        })
    }

    fn user_name(&self, p: &Project) -> Option<String> {
        read(p, &["config", "user.name"])
    }

    fn remote_url(&self, p: &Project) -> Option<String> {
        read(p, &["remote", "get-url", "origin"])
    }

    fn top_level(&self, p: &Project) -> Option<PathBuf> {
        read(p, &["rev-parse", "--show-toplevel"]).map(|t| native_path(&t))
    }

    fn tracked(&self, p: &Project, rel: &str, nested: bool) -> Option<bool> {
        let mut args = vec!["ls-files"];
        if nested {
            args.push("--recurse-submodules");
        }
        args.extend(["--", rel]);
        read(p, &args).map(|o| !o.trim().is_empty())
    }

    fn status(&self, p: &Project, fetch: bool) -> Result<RepoStatus, String> {
        status(p, fetch)
    }

    fn locked_by_others(&self, p: &Project) -> Option<BTreeSet<String>> {
        // The server tells which locks are ours (`--verify`), since lock owners are server
        // accounts that don't have to match the Git user name.
        let out = proc::run_timeout(
            "git",
            &["lfs", "locks", "--verify", "--json"],
            Some(&p.root),
            60,
        )
        .ok()
        .filter(|o| o.ok)?;
        theirs_from_json(&out.stdout)
    }

    fn busy(&self, p: &Project) -> Option<String> {
        repo_busy(p)
    }

    fn check_updates(&self, log: &Log, p: &Project) -> Result<UpdateInfo, String> {
        check_updates(log, p)
    }

    fn check_updates_if_idle(&self, log: &Log, p: &Project) -> Result<UpdateInfo, String> {
        check_updates_if_idle(log, p)
    }

    fn apply_update(&self, log: &Log, p: &Project, push: bool) -> Result<UpdateResult, String> {
        apply_update(log, p, push)
    }

    fn other_version(&self, p: &Project, branch: &str, server: &str) -> Option<OtherVersion> {
        git_versions::other_version(p, branch, server)
    }

    fn take_server_version(
        &self,
        log: &Log,
        p: &Project,
        expected: &str,
    ) -> Result<UpdateResult, String> {
        git_versions::take_server_version(log, p, expected)
    }

    fn foreign_server_commits(
        &self,
        log: &Log,
        p: &Project,
        branch: &str,
        server: &str,
    ) -> Result<usize, String> {
        foreign_server_commits(log, p, branch, server)
    }

    fn update_nested(&self, log: &Log, p: &Project) -> Vec<String> {
        update_submodules(log, p)
    }

    fn prepare(
        &self,
        log: &Log,
        p: &Project,
        use_hooks: Option<bool>,
        hub_set: Option<&str>,
    ) -> Result<Option<String>, String> {
        prepare(log, p, use_hooks, hub_set)
    }

    fn hooks(&self, p: &Project) -> Option<Hooks> {
        hooks(p)
    }

    fn use_hooks(&self, log: &Log, p: &Project, h: &Hooks) -> Result<(), String> {
        use_hooks(log, p, h)
    }

    fn stop_using_hooks(&self, log: &Log, p: &Project) -> Result<(), String> {
        stop_using_hooks(log, p)
    }

    fn main_folder(&self, root: &Path) -> Option<PathBuf> {
        super::git_branches::main_folder(root)
    }

    fn folders(&self, p: &Project) -> Vec<super::Folder> {
        super::git_branches::folders(p)
    }

    fn changed_count(&self, root: &Path) -> usize {
        super::git_branches::changed_count(root)
    }

    fn branches(&self, log: &Log, p: &Project, fetch: bool) -> Result<Vec<super::Branch>, String> {
        super::git_branches::branches(log, p, fetch)
    }

    fn team_version(&self, p: &Project, file: &Path) -> Option<String> {
        team_version(p, file)
    }

    fn read_on_branches(
        &self,
        p: &Project,
        file: &Path,
        branches: &[String],
    ) -> Vec<Option<String>> {
        super::git_branches::read_on_branches(p, file, branches)
    }

    fn switch_branch(
        &self,
        log: &Log,
        p: &Project,
        name: &str,
        stash: Option<&str>,
    ) -> Result<(), String> {
        super::git_branches::switch_branch(log, p, name, stash)
    }

    fn create_branch(&self, log: &Log, p: &Project, name: &str, from: &str) -> Result<(), String> {
        super::git_branches::create_branch(log, p, name, from)
    }

    fn add_folder(
        &self,
        log: &Log,
        p: &Project,
        branch: &str,
        top: &Path,
        new_from: Option<&str>,
    ) -> Result<PathBuf, String> {
        super::git_branches::add_folder(log, p, branch, top, new_from)
    }

    fn remove_folder(
        &self,
        log: &Log,
        p: &Project,
        root: &Path,
        force: bool,
    ) -> Result<(), String> {
        super::git_branches::remove_folder(log, p, root, force)
    }

    fn delete_check(&self, p: &Project, name: &str) -> Result<super::DeleteCheck, String> {
        super::git_branches::delete_check(p, name)
    }

    fn delete_branch(
        &self,
        log: &Log,
        p: &Project,
        name: &str,
        server: bool,
        allow_loss: bool,
        expect_server: Option<&str>,
    ) -> Result<(), String> {
        super::git_branches::delete_branch(log, p, name, server, allow_loss, expect_server)
    }

    fn rename_branch(&self, log: &Log, p: &Project, old: &str, new: &str) -> Result<bool, String> {
        super::git_branches::rename_branch(log, p, old, new)
    }

    fn move_folder(
        &self,
        log: &Log,
        p: &Project,
        root: &Path,
        new_top: &Path,
    ) -> Result<PathBuf, String> {
        super::git_branches::move_folder(log, p, root, new_top)
    }

    fn deleted_branches(&self, p: &Project) -> Vec<super::DeletedBranch> {
        super::git_branches::deleted_branches(p)
    }

    fn restore_branch(&self, log: &Log, p: &Project, id: &str) -> Result<String, String> {
        super::git_branches::restore_branch(log, p, id)
    }
}

#[cfg(test)]
mod tests {
    use super::git_versions::take_server_version;
    use super::*;

    #[test]
    fn failures_read_as_plain_sentences() {
        let overwritten = "error: Your local changes to the following files would be overwritten by checkout:\n\tContent/Maps/Main.umap\n\tConfig/DefaultGame.ini\nPlease commit your changes or stash them before you switch branches.\nAborting";
        assert_eq!(
            cause(overwritten).unwrap(),
            "Files you changed would be overwritten: Main.umap, DefaultGame.ini. Commit or stash them first."
        );
        let rejected = "To github.com:a/b.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to 'github.com:a/b.git'";
        assert!(
            cause(rejected)
                .unwrap()
                .starts_with("The server has commits")
        );
        assert_eq!(
            cause("fatal: not a valid object name: 'nope'").unwrap(),
            "Not a valid object name: 'nope'."
        );
        assert_eq!(cause("error: failed to push some refs to 'x'"), None);
        assert_eq!(cause("something odd"), None);
        let out = proc::Output {
            ok: false,
            stdout: String::new(),
            stderr: "fatal: unable to access 'https://x/': Could not resolve host: x".into(),
        };
        let err = failure("Couldn't push.", &["push"], &out);
        let (message, details) = err.split_once(proc::DETAILS).unwrap();
        assert_eq!(
            message,
            "Couldn't push.\n\nCan't reach the server. Check your internet connection, then try again."
        );
        assert!(details.starts_with("> git push\nfatal: unable to access"));
    }
    use std::path::{Path, PathBuf};

    fn sh(dir: &Path, args: &[&str]) -> String {
        let out = proc::run("git", args, Some(dir)).unwrap();
        assert!(out.ok, "git {args:?} failed: {}", out.message());
        out.stdout
    }

    fn write(dir: &Path, file: &str, content: &[u8]) {
        std::fs::write(dir.join(file), content).unwrap();
    }

    fn configure(dir: &Path) {
        sh(dir, &["config", "user.name", "Test"]);
        sh(dir, &["config", "user.email", "test@example.com"]);
        sh(dir, &["config", "core.autocrlf", "false"]);
    }

    /// An origin with `develop` and `feat/x`, a clone of it on `feat/x`, and a teammate's new
    /// commit on `develop` that changes `Map.umap`. Returns the clone's path.
    fn scenario(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("ue-dev-hub-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let origin = root.join("origin.git");
        sh(
            &root,
            &["init", "--bare", "-b", "develop", origin.to_str().unwrap()],
        );

        let seed = root.join("seed");
        sh(
            &root,
            &[
                "clone",
                "-q",
                "-c",
                "core.autocrlf=false",
                origin.to_str().unwrap(),
                "seed",
            ],
        );
        configure(&seed);
        write(&seed, "Game.uproject", br#"{"EngineAssociation":"5.8"}"#);
        write(
            &seed,
            "ue-dev-hub.toml",
            b"[project]\nbase_branch = \"develop\"\n\n[git]\nupdate = \"rebase\"\n",
        );
        write(&seed, "Map.umap", &[0, 1, 2, 3, 0xff]);
        write(&seed, "Other.txt", b"v1\n");
        sh(&seed, &["add", "-A"]);
        sh(&seed, &["commit", "-qm", "Initial"]);
        sh(&seed, &["push", "-q", "origin", "HEAD:develop"]);
        sh(&seed, &["push", "-q", "origin", "HEAD:feat/x"]);

        let work = root.join("work");
        sh(
            &root,
            &[
                "clone",
                "-q",
                "-c",
                "core.autocrlf=false",
                "-b",
                "feat/x",
                origin.to_str().unwrap(),
                "work",
            ],
        );
        configure(&work);
        // A local commit, so the rebase has something to replay.
        write(&work, "Mine.txt", b"mine\n");
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "My commit"]);
        sh(&work, &["push", "-q"]);

        // Teammate changes the map on develop.
        sh(&seed, &["checkout", "-q", "develop"]);
        write(&seed, "Map.umap", &[9, 9, 9, 0, 0xfe]);
        sh(&seed, &["commit", "-qam", "Tweak map lighting"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
        work
    }

    fn project(dir: &Path) -> Project {
        Project::load(dir).unwrap()
    }

    fn stash_count(dir: &Path) -> usize {
        sh(dir, &["stash", "list"]).lines().count()
    }

    #[test]
    fn reads_submodule_paths_with_spaces() {
        let listed = "submodule.Plugins/My Plugin.path\nPlugins/My Plugin\0submodule.Other.path\nThird Party/Other\0";
        assert_eq!(
            submodule_paths(listed),
            vec!["Plugins/My Plugin", "Third Party/Other"]
        );
        let staged = "160000 1234abcd 0\tPlugins/My Plugin\x00100644 5678ef 0\tThird Party/Other\0";
        assert_eq!(gitlinks(staged), vec!["Plugins/My Plugin"]);
    }

    #[test]
    fn names_the_branch_of_a_repo_with_no_commits() {
        let root =
            std::env::temp_dir().join(format!("ue-dev-hub-test-unborn-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        sh(&root, &["init", "-q", "-b", "develop"]);
        write(&root, "Game.uproject", br#"{"EngineAssociation":"5.8"}"#);
        let p = project(&root);
        assert_eq!(p.current_branch().as_deref(), Some("develop"));
        let err = check_updates(&Log::none(), &p).unwrap_err();
        assert!(err.contains("no commits yet"), "{err}");

        sh(&root, &["add", "-A"]);
        sh(
            &root,
            &[
                "-c",
                "user.name=T",
                "-c",
                "user.email=t@example.com",
                "commit",
                "-qm",
                "First",
            ],
        );
        sh(&root, &["checkout", "-q", "--detach"]);
        assert_eq!(p.current_branch().as_deref(), Some("HEAD"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_to_update_while_the_git_settings_are_broken() {
        let work = scenario("badconfig");
        write(
            &work,
            "ue-dev-hub.local.toml",
            b"[git]\nupdate = \"squash\"\n",
        );
        let log = Log::none();
        let p = project(&work);
        let info = check_updates(&log, &p).unwrap();
        assert!(
            info.blocked_reason
                .as_deref()
                .is_some_and(|r| r.contains("ue-dev-hub.local.toml")),
            "{:?}",
            info.blocked_reason
        );
        let before = sh(&work, &["rev-parse", "HEAD"]);
        let err = apply_update(&log, &p, true).unwrap_err();
        assert!(err.contains("Updating is paused"), "{err}");
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), before);
    }

    #[test]
    fn uses_the_projects_hooks_unless_turned_off_and_never_overwrites_others() {
        let root =
            std::env::temp_dir().join(format!("ue-dev-hub-test-hooks-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("Hooks")).unwrap();
        sh(&root, &["init", "-q"]);
        write(&root, "Game.uproject", br#"{"EngineAssociation":"5.8"}"#);
        write(
            &root,
            "ue-dev-hub.toml",
            b"[project]\ngit_hooks_path = \"Hooks\"\n",
        );
        let p = project(&root);
        let log = Log::none();
        let local = || {
            proc::run(
                "git",
                &["config", "--local", "--get", "core.hooksPath"],
                Some(&root),
            )
            .unwrap()
            .stdout
        };

        let h = hooks(&p).unwrap();
        assert_eq!(h.folder, "Hooks");
        assert_eq!(h.wanted, "Hooks");
        assert!(!h.in_use() && h.hub_may_change(None));

        // Turned off: the repository's folder isn't set.
        if proc::run("git", &["lfs", "version"], None).is_ok_and(|o| o.ok) {
            assert_eq!(prepare(&log, &p, Some(false), None).unwrap(), None);
            assert_eq!(local(), "");
        }

        // Never turned off: set without asking, and reported so the hub remembers it set the value.
        assert_eq!(
            prepare(&log, &p, None, None).unwrap(),
            Some(h.wanted.clone())
        );
        assert_eq!(local(), h.wanted);
        sh(&root, &["config", "--local", "--unset", "core.hooksPath"]);

        // Said yes: the same.
        assert_eq!(
            prepare(&log, &p, Some(true), None).unwrap(),
            Some(h.wanted.clone())
        );
        assert_eq!(local(), h.wanted);
        assert_eq!(
            prepare(&log, &p, Some(true), Some(&h.wanted)).unwrap(),
            None
        );

        // A value someone else set stays, even after a yes.
        sh(
            &root,
            &["config", "--local", "core.hooksPath", "/elsewhere"],
        );
        let h = hooks(&p).unwrap();
        assert!(!h.hub_may_change(None));
        assert_eq!(prepare(&log, &p, Some(true), None).unwrap(), None);
        assert_eq!(local(), "/elsewhere");
        // One the hub set itself before is updated.
        assert!(h.hub_may_change(Some("/elsewhere")));
        assert_eq!(
            prepare(&log, &p, Some(true), Some("/elsewhere")).unwrap(),
            Some(h.wanted.clone())
        );
        assert_eq!(local(), h.wanted);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_to_update_when_local_changes_overlap_incoming() {
        let work = scenario("overlap");
        write(&work, "Map.umap", &[7, 7, 7]);
        let log = Log::none();
        let p = project(&work);

        let info = check_updates(&log, &p).unwrap();
        assert_eq!(info.commits.len(), 1);
        assert_eq!(info.conflicting_files, vec!["Map.umap".to_string()]);
        assert!(info.blocked_reason.is_some());

        let before = sh(&work, &["rev-parse", "HEAD"]);
        assert!(apply_update(&log, &p, true).is_err());
        // Nothing touched: same commit, local change intact, no stash created.
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), before);
        assert_eq!(std::fs::read(work.join("Map.umap")).unwrap(), vec![7, 7, 7]);
        assert_eq!(stash_count(&work), 0);
    }

    #[test]
    fn updates_and_keeps_unrelated_local_changes() {
        let work = scenario("clean");
        write(&work, "Other.txt", b"local edit\n");
        let log = Log::none();
        let p = project(&work);

        let info = check_updates(&log, &p).unwrap();
        assert!(info.conflicting_files.is_empty());
        assert!(info.can_push);
        assert_eq!(info.my_commits, 1);

        let before = sh(&work, &["rev-parse", "HEAD"]);
        let result = apply_update(&log, &p, true).unwrap();
        assert!(result.pushed);
        // The backup points at the branch as it was before the rebase.
        assert_eq!(sh(&work, &["rev-parse", &result.backup]), before);
        // Rebased onto develop, local edit restored, stash cleaned up, and pushed.
        assert_eq!(
            std::fs::read(work.join("Map.umap")).unwrap(),
            vec![9, 9, 9, 0, 0xfe]
        );
        assert_eq!(
            std::fs::read_to_string(work.join("Other.txt")).unwrap(),
            "local edit\n"
        );
        assert_eq!(stash_count(&work), 0);
        assert_eq!(
            sh(&work, &["rev-parse", "HEAD"]),
            sh(&work, &["rev-parse", "origin/feat/x"])
        );
        assert_eq!(sh(&work, &["log", "-1", "--format=%s"]), "My commit");
    }

    #[test]
    fn rebases_without_pushing_when_unticked() {
        let work = scenario("nopush");
        let log = Log::none();
        let p = project(&work);
        let server_before = sh(&work, &["rev-parse", "origin/feat/x"]);

        let result = apply_update(&log, &p, false).unwrap();
        assert!(!result.pushed);
        assert_eq!(
            std::fs::read(work.join("Map.umap")).unwrap(),
            vec![9, 9, 9, 0, 0xfe]
        );
        // The server's branch is untouched.
        sh(&work, &["fetch", "-q", "origin"]);
        assert_eq!(sh(&work, &["rev-parse", "origin/feat/x"]), server_before);
    }

    /// Runs a rebase the way another program would, with copies that are clearly newer.
    fn rebase_elsewhere(dir: &Path, onto: &str, when: &str) {
        let out = std::process::Command::new("git")
            .args(["rebase", "-q", "--no-fork-point", onto])
            .current_dir(dir)
            .env("GIT_COMMITTER_DATE", when)
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
    }

    /// `scenario`, with a teammate's clone called "other" that has the same feat/x. The teammate
    /// then rebases it onto the new develop, adds a commit and force pushes.
    fn rebased_by_teammate(name: &str) -> (PathBuf, PathBuf) {
        let work = scenario(name);
        let root = work.parent().unwrap().to_path_buf();
        let origin = root.join("origin.git");
        sh(
            &root,
            &[
                "clone",
                "-q",
                "-c",
                "core.autocrlf=false",
                "-b",
                "feat/x",
                origin.to_str().unwrap(),
                "other",
            ],
        );
        let other = root.join("other");
        configure(&other);
        sh(&other, &["config", "user.name", "Sam"]);
        sh(&other, &["config", "user.email", "sam@example.com"]);
        rebase_elsewhere(&other, "origin/develop", "2099-01-01T00:00:00Z");
        write(&other, "New.txt", b"new\n");
        sh(&other, &["add", "-A"]);
        sh(&other, &["commit", "-qm", "Sam's new commit"]);
        sh(&other, &["push", "-q", "--force"]);
        (work, other)
    }

    fn names(commits: &[Commit]) -> Vec<&str> {
        commits.iter().map(|c| c.subject.as_str()).collect()
    }

    #[test]
    fn moves_to_a_version_a_teammate_rebased() {
        let (work, _) = rebased_by_teammate("versionserver");
        write(&work, "Notes.txt", b"not committed\n");
        write(&work, "Other.txt", b"edited\n");
        let (log, p) = (Log::none(), project(&work));
        let old = sh(&work, &["rev-parse", "HEAD"]);

        let info = check_updates(&log, &p).unwrap();
        let v = info.other_version.clone().unwrap();
        assert_eq!(v.newer, Side::Server);
        assert_eq!((v.by.as_str(), v.by_you), ("Sam", false));
        assert_eq!(v.shared.len(), 1);
        assert_eq!(names(&v.server_only), ["Sam's new commit"]);
        assert!(v.here_only.is_empty() && v.left_out.is_empty());
        assert_eq!(v.blocked_reason, None);
        assert!(
            info.blocked_reason
                .unwrap()
                .contains("rebased on the server")
        );
        // The old copy of a commit that was pushed once doesn't count as not pushed.
        let s = status(&p, false).unwrap();
        assert_eq!((s.newer, s.unpushed_total), (Some(Side::Server), 0));
        assert!(s.unpushed.is_empty());
        // The plain update still refuses: it would bring the old version back.
        assert!(apply_update(&log, &p, true).is_err());
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), old);

        let server = info.server_sha.unwrap();
        assert!(
            take_server_version(&log, &p, &old).is_err(),
            "not the commit that was shown"
        );
        let r = take_server_version(&log, &p, &server).unwrap();
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), server);
        assert_eq!(sh(&work, &["symbolic-ref", "--short", "HEAD"]), "feat/x");
        assert_eq!(sh(&work, &["rev-parse", &r.backup]), old);
        assert_eq!(std::fs::read(work.join("Other.txt")).unwrap(), b"edited\n");
        assert!(work.join("Notes.txt").is_file());
        assert_eq!(stash_count(&work), 0);
        assert!(!r.pushed);
        let after = check_updates(&log, &p).unwrap();
        assert!(after.other_version.is_none() && after.commits.is_empty());
    }

    #[test]
    fn puts_unpushed_commits_on_top_of_the_rebased_version() {
        let (work, _) = rebased_by_teammate("versionown");
        write(&work, "Unpushed.txt", b"1\n");
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Not pushed"]);
        let (log, p) = (Log::none(), project(&work));
        let info = check_updates(&log, &p).unwrap();
        let v = info.other_version.unwrap();
        let st = status(&p, false).unwrap();
        assert_eq!((st.unpushed_total, st.unpushed.len()), (1, 1));
        assert_eq!(names(&v.here_only), ["Not pushed"]);
        let server = info.server_sha.unwrap();
        take_server_version(&log, &p, &server).unwrap();
        assert_eq!(
            sh(&work, &["log", "--format=%s", "-n", "3"]),
            "Not pushed\nSam's new commit\nMy commit"
        );
        assert_eq!(sh(&work, &["rev-parse", "HEAD^"]), server);
    }

    #[test]
    fn a_conflict_with_the_rebased_version_changes_nothing() {
        let (work, _) = rebased_by_teammate("versionconflict");
        write(&work, "New.txt", b"mine, different\n");
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Not pushed"]);
        write(&work, "Other.txt", b"edited\n");
        let (log, p) = (Log::none(), project(&work));
        let old = sh(&work, &["rev-parse", "HEAD"]);
        let server = check_updates(&log, &p).unwrap().server_sha.unwrap();
        let err = take_server_version(&log, &p, &server).unwrap_err();
        assert!(err.contains("Nothing was changed"), "{err}");
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), old);
        assert_eq!(std::fs::read(work.join("Other.txt")).unwrap(), b"edited\n");
        assert_eq!(stash_count(&work), 0);
        assert!(repo_busy(&p).is_none());
    }

    #[test]
    fn uncommitted_changes_the_new_version_touches_block_it() {
        let (work, _) = rebased_by_teammate("versiondirty");
        write(&work, "Map.umap", &[1, 0, 1]);
        let (log, p) = (Log::none(), project(&work));
        let info = check_updates(&log, &p).unwrap();
        let reason = info.other_version.unwrap().blocked_reason.unwrap();
        assert!(reason.contains("Map.umap"), "{reason}");
        assert!(take_server_version(&log, &p, &info.server_sha.unwrap()).is_err());
        assert_eq!(std::fs::read(work.join("Map.umap")).unwrap(), [1, 0, 1]);
    }

    #[test]
    fn a_commit_the_teammate_took_out_doesnt_come_back() {
        let work = scenario("versiondrop");
        let root = work.parent().unwrap().to_path_buf();
        write(&work, "Bad.txt", b"bad idea\n");
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Bad idea"]);
        sh(&work, &["push", "-q"]);
        let origin = root.join("origin.git");
        sh(
            &root,
            &[
                "clone",
                "-q",
                "-b",
                "feat/x",
                origin.to_str().unwrap(),
                "other",
            ],
        );
        let other = root.join("other");
        configure(&other);
        sh(&other, &["reset", "-q", "--hard", "HEAD^"]);
        rebase_elsewhere(&other, "origin/develop", "2099-01-01T00:00:00Z");
        sh(&other, &["push", "-q", "--force"]);

        let (log, p) = (Log::none(), project(&work));
        let info = check_updates(&log, &p).unwrap();
        let v = info.other_version.unwrap();
        assert_eq!(
            (names(&v.left_out), v.here_only.len()),
            (vec!["Bad idea"], 0)
        );
        take_server_version(&log, &p, &info.server_sha.unwrap()).unwrap();
        assert!(!work.join("Bad.txt").exists());
    }

    #[test]
    fn a_rebase_here_is_the_newer_version_and_updating_waits_for_the_push() {
        let work = scenario("versionhere");
        let root = work.parent().unwrap().to_path_buf();
        sh(&work, &["fetch", "-q", "origin"]);
        rebase_elsewhere(&work, "origin/develop", "2099-01-01T00:00:00Z");
        let (log, p) = (Log::none(), project(&work));
        let v = check_updates(&log, &p).unwrap().other_version.unwrap();
        assert_eq!((v.newer, v.by_you, v.shared.len()), (Side::Here, true, 1));
        // Only the branch's own commit counts, not develop's that came in with the rebase.
        let s = status(&p, false).unwrap();
        assert_eq!((s.newer, s.server.as_str()), (Some(Side::Here), "diverged"));
        assert_eq!((s.unpushed_total, s.unpushed.len(), s.ahead), (1, 1, 1));
        assert!(!v.shared[0].changed && v.server_only.is_empty() && v.left_out.is_empty());
        let server = sh(&work, &["rev-parse", "origin/feat/x"]);
        assert!(
            take_server_version(&log, &p, &server).is_err(),
            "never back to the old version"
        );

        // More on develop: the update says to push first.
        let seed = root.join("seed");
        write(&seed, "More.txt", b"more\n");
        sh(&seed, &["add", "-A"]);
        sh(&seed, &["commit", "-qm", "More"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
        let info = check_updates(&log, &p).unwrap();
        assert!(info.blocked_reason.unwrap().contains("Push yours first"));

        // A teammate still on the old version pushed another commit: that one is named.
        sh(&seed, &["fetch", "-q"]);
        sh(&seed, &["checkout", "-q", "-B", "feat/x", "origin/feat/x"]);
        write(&seed, "Theirs.txt", b"theirs\n");
        sh(&seed, &["add", "-A"]);
        sh(&seed, &["commit", "-qm", "Theirs"]);
        sh(&seed, &["push", "-q", "origin", "feat/x"]);
        let v = check_updates(&log, &p).unwrap().other_version.unwrap();
        assert_eq!(names(&v.server_only), ["Theirs"]);
    }

    #[test]
    fn says_nothing_when_each_side_has_a_newer_copy() {
        let work = scenario("versionmixed");
        write(&work, "Second.txt", b"2\n");
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Second"]);
        sh(&work, &["push", "-q"]);
        sh(&work, &["fetch", "-q", "origin"]);
        let old = sh(&work, &["rev-parse", "HEAD"]);
        // The server gets newer copies of both; here, one of them is changed again later.
        rebase_elsewhere(&work, "origin/develop", "2098-01-01T00:00:00Z");
        sh(&work, &["push", "-q", "--force"]);
        sh(&work, &["reset", "-q", "--hard", &old]);
        write(&work, "Second.txt", b"2, again\n");
        let out = std::process::Command::new("git")
            .args(["commit", "-qa", "--amend", "--no-edit"])
            .current_dir(&work)
            .env("GIT_COMMITTER_DATE", "2099-01-01T00:00:00Z")
            .output()
            .unwrap();
        assert!(out.status.success());
        let info = check_updates(&Log::none(), &project(&work)).unwrap();
        assert!(info.other_version.is_none());
        assert!(
            info.blocked_reason
                .unwrap()
                .contains("probably pushed from another computer")
        );
    }

    #[test]
    fn refuses_when_the_server_has_commits_you_dont() {
        let work = scenario("serverahead");
        let root = work.parent().unwrap().to_path_buf();
        // Someone pushes to feat/x from another clone.
        sh(
            &root,
            &[
                "clone",
                "-q",
                "-c",
                "core.autocrlf=false",
                "-b",
                "feat/x",
                root.join("origin.git").to_str().unwrap(),
                "other",
            ],
        );
        let other = root.join("other");
        configure(&other);
        write(
            &other,
            "Theirs.txt",
            b"theirs
",
        );
        sh(&other, &["add", "-A"]);
        sh(&other, &["commit", "-qm", "Their commit"]);
        sh(&other, &["push", "-q"]);

        let log = Log::none();
        let p = project(&work);
        let info = check_updates(&log, &p).unwrap();
        assert_eq!(info.server_has_more, 1);
        assert!(
            info.blocked_reason
                .as_deref()
                .unwrap()
                .contains("force push")
        );

        let before = sh(&work, &["rev-parse", "HEAD"]);
        assert!(apply_update(&log, &p, true).is_err());
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), before);
        // Their commit is still on the server.
        sh(&work, &["fetch", "-q", "origin"]);
        assert_eq!(
            sh(&work, &["log", "-1", "--format=%s", "origin/feat/x"]),
            "Their commit"
        );
    }

    #[test]
    fn refuses_while_a_rebase_is_unfinished_or_git_is_locked() {
        let work = scenario("busy");
        let log = Log::none();
        let p = project(&work);
        let git_dir = work.join(".git");

        std::fs::create_dir_all(git_dir.join("rebase-merge")).unwrap();
        assert!(
            check_updates(&log, &p)
                .unwrap()
                .blocked_reason
                .unwrap()
                .contains("rebase")
        );
        std::fs::remove_dir_all(git_dir.join("rebase-merge")).unwrap();

        std::fs::write(git_dir.join("index.lock"), b"").unwrap();
        let before = sh(&work, &["rev-parse", "HEAD"]);
        assert!(apply_update(&log, &p, true).is_err());
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), before);
        std::fs::remove_file(git_dir.join("index.lock")).unwrap();
    }

    #[test]
    fn conflicting_commits_change_nothing_and_keep_uncommitted_work() {
        let work = scenario("conflict");
        // My commit edits Other.txt, and so does a teammate on develop.
        write(
            &work,
            "Other.txt",
            b"mine
",
        );
        sh(&work, &["commit", "-qam", "My edit"]);
        sh(&work, &["push", "-q"]);
        let seed = work.parent().unwrap().join("seed");
        write(
            &seed,
            "Other.txt",
            b"theirs
",
        );
        sh(&seed, &["commit", "-qam", "Their edit"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
        // Plus uncommitted work in a file nobody else touched.
        write(
            &work,
            "Mine.txt",
            b"uncommitted
",
        );

        let log = Log::none();
        let p = project(&work);
        let before = sh(&work, &["rev-parse", "HEAD"]);
        let err = apply_update(&log, &p, true).unwrap_err();
        assert!(err.contains("Nothing was changed"), "{err}");
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), before);
        assert_eq!(
            std::fs::read_to_string(work.join("Mine.txt")).unwrap(),
            "uncommitted
"
        );
        assert_eq!(
            std::fs::read_to_string(work.join("Other.txt")).unwrap(),
            "mine
"
        );
        assert_eq!(stash_count(&work), 0);
        assert!(!work.join(".git/rebase-merge").exists());
    }

    #[test]
    fn a_rebase_that_wasnt_pushed_doesnt_block_the_next_update() {
        let work = scenario("unpushed");
        let log = Log::none();
        let p = project(&work);
        apply_update(&log, &p, false).unwrap();

        // A teammate pushes to develop again.
        let seed = work.parent().unwrap().join("seed");
        write(&seed, "Other.txt", b"v2\n");
        sh(&seed, &["commit", "-qam", "Another change"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);

        // The server still has the commit from before the rebase, but it's ours: it's in the backup.
        let info = check_updates(&log, &p).unwrap();
        assert_eq!(info.server_has_more, 0);
        assert!(info.blocked_reason.is_none(), "{:?}", info.blocked_reason);
        let r = apply_update(&log, &p, true).unwrap();
        assert!(r.pushed);
        assert_eq!(
            sh(&work, &["rev-parse", "HEAD"]),
            sh(&work, &["rev-parse", "origin/feat/x"])
        );
    }

    #[test]
    fn backups_in_the_same_second_keep_each_other() {
        let work = scenario("same-second");
        let log = Log::none();
        let p = project(&work);
        let first = backup(&log, &p, "feat/x", None).unwrap();
        let second = backup(&log, &p, "feat/x", None).unwrap();
        assert_ne!(first, second);
        assert!(
            git(&log, &p, &["rev-parse", "--verify", "--quiet", &first])
                .unwrap()
                .ok
        );
    }

    #[test]
    fn never_prunes_the_backup_that_holds_pushed_commits() {
        let work = scenario("prune");
        let log = Log::none();
        let p = project(&work);
        let r = apply_update(&log, &p, false).unwrap();
        // Many newer backups, like the Git addon's restore points after a lot of history changes.
        for i in 0..KEEP_BACKUPS + 3 {
            sh(
                &work,
                &[
                    "update-ref",
                    &format!("{}29990101-0000{i:02}", backup_dir("feat/x")),
                    "HEAD",
                ],
            );
        }
        backup(&log, &p, "feat/x", None).unwrap();
        assert!(
            git(&log, &p, &["rev-parse", "--verify", "--quiet", &r.backup])
                .unwrap()
                .ok
        );
        assert_eq!(check_updates(&log, &p).unwrap().server_has_more, 0);
    }

    #[test]
    fn skips_a_submodule_with_local_changes() {
        let work = scenario("submodule");
        let root = work.parent().unwrap().to_path_buf();
        // A submodule repo, added to the project.
        sh(&root, &["init", "-q", "-b", "main", "subsrc"]);
        let sub_src = root.join("subsrc");
        configure(&sub_src);
        write(&sub_src, "tool.txt", b"v1\n");
        sh(&sub_src, &["add", "-A"]);
        sh(&sub_src, &["commit", "-qm", "Lib"]);
        sh(
            &work,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "-q",
                sub_src.to_str().unwrap(),
                "Tools",
            ],
        );
        sh(&work, &["commit", "-qm", "Add Scripts"]);
        sh(&work, &["push", "-q"]);
        write(&work.join("Tools"), "tool.txt", b"my local edit\n");

        let log = Log::none();
        let p = project(&work);
        let warnings = update_submodules(&log, &p);
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(warnings[0].contains("Tools"));
        assert_eq!(
            std::fs::read_to_string(work.join("Tools/tool.txt")).unwrap(),
            "my local edit\n"
        );
    }

    #[test]
    fn never_pops_an_older_stash() {
        let work = scenario("oldstash");
        let root = work.parent().unwrap().to_path_buf();
        // A submodule, so its uncommitted changes make the tree dirty without anything to stash.
        sh(&root, &["init", "-q", "-b", "main", "subsrc2"]);
        let sub_src = root.join("subsrc2");
        configure(&sub_src);
        write(
            &sub_src, "tool.txt", b"v1
",
        );
        sh(&sub_src, &["add", "-A"]);
        sh(&sub_src, &["commit", "-qm", "Tool"]);
        sh(
            &work,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "-q",
                sub_src.to_str().unwrap(),
                "Tools",
            ],
        );
        sh(&work, &["commit", "-qm", "Add Tools"]);
        sh(&work, &["push", "-q"]);
        // The person's own older stash, which must stay where it is.
        write(
            &work,
            "Other.txt",
            b"kept in my stash
",
        );
        sh(&work, &["stash", "push", "-qm", "my own stash"]);
        // Now only the submodule is dirty.
        write(
            &work.join("Tools"),
            "tool.txt",
            b"edited
",
        );

        let log = Log::none();
        let p = project(&work);
        assert!(check_updates(&log, &p).unwrap().has_local_changes);
        apply_update(&log, &p, true).unwrap();
        assert_eq!(stash_count(&work), 1, "the older stash is still there");
        assert_eq!(
            std::fs::read_to_string(work.join("Other.txt")).unwrap(),
            "v1
",
            "and wasn't applied"
        );
        assert_eq!(
            std::fs::read_to_string(work.join("Tools/tool.txt")).unwrap(),
            "edited
"
        );
    }

    /// Switches a scenario's clone to merging, through the personal override file.
    fn use_merge(work: &Path) {
        write(
            work,
            "ue-dev-hub.local.toml",
            b"[git]\nupdate = \"merge\"\n",
        );
    }

    #[test]
    fn updates_the_way_the_base_branch_says_now() {
        let work = scenario("teamrule");
        let seed = work.parent().unwrap().join("seed");
        let log = Log::none();
        // The team switches to merging after feat/x was made.
        write(
            &seed,
            "ue-dev-hub.toml",
            b"[project]\nbase_branch = \"develop\"\n\n[git]\nupdate = \"merge\"\n",
        );
        sh(&seed, &["commit", "-qam", "Update by merging"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
        let p = project(&work);
        assert_eq!(p.config.git.update, UpdateStrategy::Rebase);
        // Not downloaded yet: the folder's own file is all there is.
        assert_eq!(p.git_settings().update, UpdateStrategy::Rebase);
        assert_eq!(
            check_updates(&log, &p).unwrap().strategy,
            UpdateStrategy::Merge
        );
        assert_eq!(p.git_settings().update, UpdateStrategy::Merge);

        // A folder that changed the file follows its own, committed or not.
        write(
            &work,
            "ue-dev-hub.toml",
            b"[project]\nbase_branch = \"develop\"\n\n[git]\nupdate = \"rebase\"\npush = \"never\"\n",
        );
        let p = project(&work);
        assert_eq!(p.git_settings().update, UpdateStrategy::Rebase);
        assert_eq!(p.git_settings().push, PushPolicy::Never);
        sh(&work, &["checkout", "-q", "--", "ue-dev-hub.toml"]);

        // The personal file still goes on top.
        write(
            &work,
            "ue-dev-hub.local.toml",
            b"[git]\nupdate = \"rebase\"\n",
        );
        assert_eq!(project(&work).git_settings().update, UpdateStrategy::Rebase);
        std::fs::remove_file(work.join("ue-dev-hub.local.toml")).unwrap();

        // Without the file on the base branch, the folder's own counts.
        sh(&seed, &["rm", "-q", "ue-dev-hub.toml"]);
        sh(&seed, &["commit", "-qm", "No settings"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);
        sh(&work, &["fetch", "-q", "origin"]);
        assert_eq!(project(&work).git_settings().update, UpdateStrategy::Rebase);
    }

    #[test]
    fn merges_the_base_branch_and_pushes_without_force() {
        let work = scenario("merge");
        use_merge(&work);
        let log = Log::none();
        let p = project(&work);
        let before = sh(&work, &["rev-parse", "HEAD"]);
        let r = apply_update(&log, &p, true).unwrap();
        assert!(r.pushed);
        // Both the teammate's change and my commit are there, and my old commit is kept as is.
        assert_eq!(
            std::fs::read(work.join("Map.umap")).unwrap(),
            vec![9, 9, 9, 0, 0xfe]
        );
        assert!(work.join("Mine.txt").is_file());
        sh(&work, &["merge-base", "--is-ancestor", &before, "HEAD"]);
        assert_eq!(
            sh(&work, &["rev-parse", "HEAD"]),
            sh(&work, &["rev-parse", "origin/feat/x"])
        );
    }

    #[test]
    fn merging_brings_in_commits_pushed_from_elsewhere() {
        let work = scenario("mergeserver");
        use_merge(&work);
        let root = work.parent().unwrap().to_path_buf();
        sh(
            &root,
            &[
                "clone",
                "-q",
                "-c",
                "core.autocrlf=false",
                "-b",
                "feat/x",
                root.join("origin.git").to_str().unwrap(),
                "laptop",
            ],
        );
        let laptop = root.join("laptop");
        configure(&laptop);
        write(&laptop, "FromLaptop.txt", b"laptop\n");
        sh(&laptop, &["add", "-A"]);
        sh(&laptop, &["commit", "-qm", "From my laptop"]);
        sh(&laptop, &["push", "-q"]);

        let log = Log::none();
        let p = project(&work);
        let info = check_updates(&log, &p).unwrap();
        assert_eq!(info.server_has_more, 1);
        assert!(
            info.blocked_reason.is_none(),
            "merging isn't blocked by it: {:?}",
            info.blocked_reason
        );
        apply_update(&log, &p, true).unwrap();
        assert!(work.join("FromLaptop.txt").is_file());
        assert_eq!(
            std::fs::read(work.join("Map.umap")).unwrap(),
            vec![9, 9, 9, 0, 0xfe]
        );
    }

    #[test]
    fn a_merge_conflict_changes_nothing() {
        let work = scenario("mergeconflict");
        use_merge(&work);
        write(&work, "Other.txt", b"mine\n");
        sh(&work, &["commit", "-qam", "My edit"]);
        let seed = work.parent().unwrap().join("seed");
        write(&seed, "Other.txt", b"theirs\n");
        sh(&seed, &["commit", "-qam", "Their edit"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);

        let log = Log::none();
        let p = project(&work);
        let before = sh(&work, &["rev-parse", "HEAD"]);
        let err = apply_update(&log, &p, true).unwrap_err();
        assert!(err.contains("Nothing was changed"), "{err}");
        assert_eq!(sh(&work, &["rev-parse", "HEAD"]), before);
        assert!(!work.join(".git/MERGE_HEAD").exists());
        assert_eq!(
            std::fs::read_to_string(work.join("Other.txt")).unwrap(),
            "mine\n"
        );
    }

    #[test]
    fn push_never_only_updates_locally() {
        let work = scenario("pushnever");
        write(
            &work,
            "ue-dev-hub.local.toml",
            b"[git]\nupdate = \"merge\"\npush = \"never\"\n",
        );
        let log = Log::none();
        let p = project(&work);
        let server = sh(&work, &["rev-parse", "origin/feat/x"]);
        let r = apply_update(&log, &p, true).unwrap();
        assert!(!r.pushed);
        sh(&work, &["fetch", "-q", "origin"]);
        assert_eq!(sh(&work, &["rev-parse", "origin/feat/x"]), server);
    }

    /// A repository with a hooks folder and a linked worktree on `feat/wt`. Returns both roots.
    fn hooks_with_worktree(name: &str) -> (PathBuf, PathBuf) {
        let root =
            std::env::temp_dir().join(format!("ue-dev-hub-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let main = root.join("main");
        std::fs::create_dir_all(main.join("Hooks")).unwrap();
        sh(&main, &["init", "-q", "-b", "develop"]);
        configure(&main);
        write(&main, "Game.uproject", br#"{"EngineAssociation":"5.8"}"#);
        write(
            &main,
            "ue-dev-hub.toml",
            b"[project]\ngit_hooks_path = \"Hooks\"\n",
        );
        write(&main, "Hooks/pre-commit", b"#!/bin/sh\nexit 0\n");
        sh(&main, &["add", "-A"]);
        sh(&main, &["commit", "-qm", "Initial"]);
        let wt = root.join("wt");
        sh(
            &main,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feat/wt",
                wt.to_str().unwrap(),
            ],
        );
        (main, wt)
    }

    #[test]
    fn hooks_path_is_relative_so_every_worktree_uses_its_own_folder() {
        let (main, wt) = hooks_with_worktree("hooks-wt");
        let log = Log::none();
        let local = || sh(&main, &["config", "--local", "--get", "core.hooksPath"]);

        // Set from the linked worktree: one relative value, right for both worktrees.
        let w = project(&wt);
        assert_eq!(hooks(&w).unwrap().wanted, "Hooks");
        assert_eq!(
            prepare(&log, &w, Some(true), None).unwrap(),
            Some("Hooks".into())
        );
        assert_eq!(local(), "Hooks");
        assert!(hooks(&project(&main)).unwrap().in_use());
        assert!(hooks(&w).unwrap().in_use());
        let resolved = sh(&wt, &["rev-parse", "--git-path", "hooks"]);
        assert!(
            resolved == "Hooks" || resolved.replace('\\', "/").ends_with("wt/Hooks"),
            "{resolved}"
        );

        // An older hub's full path to this worktree's folder: in use, and rewritten to relative.
        let abs = main.join("Hooks").to_string_lossy().replace('\\', "/");
        sh(&main, &["config", "core.hooksPath", &abs]);
        let m = project(&main);
        let h = hooks(&m).unwrap();
        assert!(h.in_use() && h.outdated());
        assert_eq!(
            prepare(&log, &m, Some(true), None).unwrap(),
            Some("Hooks".into())
        );
        assert_eq!(local(), "Hooks");

        // An older hub's full path to the other worktree's folder: the hub may replace it.
        let other = wt.join("Hooks").to_string_lossy().replace('\\', "/");
        sh(&main, &["config", "core.hooksPath", &other]);
        let h = hooks(&m).unwrap();
        assert!(!h.in_use() && h.legacy && h.hub_may_change(None));
        assert_eq!(
            prepare(&log, &m, Some(true), None).unwrap(),
            Some("Hooks".into())
        );

        // One for a worktree that's gone, too; but not someone else's folder.
        let gone = main
            .parent()
            .unwrap()
            .join("gone/Hooks")
            .to_string_lossy()
            .replace('\\', "/");
        sh(&main, &["config", "core.hooksPath", &gone]);
        assert!(hooks(&m).unwrap().legacy);
        let theirs = main.parent().unwrap().join("tools/githooks");
        std::fs::create_dir_all(&theirs).unwrap();
        sh(
            &main,
            &["config", "core.hooksPath", &theirs.to_string_lossy()],
        );
        let h = hooks(&m).unwrap();
        assert!(!h.legacy && !h.hub_may_change(None));
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[test]
    fn lists_worktrees_and_finds_branches_checked_out_elsewhere() {
        let (main, wt) = hooks_with_worktree("worktrees");
        let list = worktrees(&project(&main));
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].branch.as_deref(), Some("develop"));
        assert_eq!(list[1].branch.as_deref(), Some("feat/wt"));
        let m = project(&main);
        assert!(checked_out_elsewhere(&m, "develop").is_none());
        assert!(checked_out_elsewhere(&m, "feat/wt").is_some_and(|p| same_dir(&p, &wt)));
        assert!(checked_out_elsewhere(&project(&wt), "develop").is_some());
        assert_eq!(
            parse_worktrees(
                "worktree /a\nHEAD 1\nbranch refs/heads/x/y\n\nworktree /b\nHEAD 2\ndetached\n\n"
            ),
            vec![
                Worktree {
                    path: native_path("/a"),
                    branch: Some("x/y".into())
                },
                Worktree {
                    path: native_path("/b"),
                    branch: None
                },
            ]
        );
        let _ = std::fs::remove_dir_all(main.parent().unwrap());
    }

    #[test]
    fn updates_when_the_base_branch_is_checked_out_in_another_worktree() {
        let work = scenario("basewt");
        let base_wt = work.parent().unwrap().join("base-wt");
        sh(&work, &["fetch", "-q", "origin", "develop:develop"]);
        sh(
            &work,
            &[
                "worktree",
                "add",
                "-q",
                base_wt.to_str().unwrap(),
                "develop",
            ],
        );
        // The teammate pushes again, so the local develop (checked out over there) is behind.
        let seed = work.parent().unwrap().join("seed");
        write(&seed, "Other.txt", b"v2\n");
        sh(&seed, &["commit", "-qam", "Second change"]);
        sh(&seed, &["push", "-q", "origin", "develop"]);

        let log = Log::none();
        let p = project(&work);
        let info = check_updates(&log, &p).unwrap();
        assert!(info.base_from_server);
        assert_eq!(
            info.commits.len(),
            2,
            "both commits from the server's develop"
        );
        apply_update(&log, &p, false).unwrap();
        assert_eq!(std::fs::read(work.join("Other.txt")).unwrap(), b"v2\n");
        // The other worktree's develop wasn't touched.
        assert_eq!(std::fs::read(base_wt.join("Other.txt")).unwrap(), b"v1\n");
        let _ = std::fs::remove_dir_all(work.parent().unwrap());
    }

    #[test]
    fn restores_its_own_stash_even_when_another_worktree_stashed_since() {
        let work = scenario("stashwt");
        let other = work.parent().unwrap().join("other-wt");
        sh(
            &work,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feat/other",
                other.to_str().unwrap(),
            ],
        );
        let log = Log::none();
        let p = project(&work);

        write(&work, "Other.txt", b"mine\n");
        sh(
            &work,
            &["stash", "push", "-qm", "ue-dev-hub: before update (1)"],
        );
        let sha = find_stash(&log, &p, "ue-dev-hub: before update (1)")
            .unwrap()
            .unwrap();
        assert!(
            find_stash(&log, &p, "ue-dev-hub: before update (2)")
                .unwrap()
                .is_none()
        );

        // Meanwhile an agent stashes in the other worktree: that's stash@{0} now.
        write(&other, "Other.txt", b"theirs\n");
        sh(&other, &["stash", "push", "-qm", "agent"]);

        assert!(restore_stash(&log, &p, &sha).unwrap());
        assert_eq!(std::fs::read(work.join("Other.txt")).unwrap(), b"mine\n");
        let left = sh(&work, &["stash", "list"]);
        assert_eq!(left.lines().count(), 1);
        assert!(left.contains("agent"));
        let _ = std::fs::remove_dir_all(work.parent().unwrap());
    }

    #[test]
    fn reads_the_servers_default_branch() {
        assert_eq!(
            parse_symref_head("ref: refs/heads/develop\tHEAD\n1234abcd\tHEAD").as_deref(),
            Some("develop")
        );
        assert_eq!(parse_symref_head("1234abcd\tHEAD"), None);
        assert_eq!(parse_symref_head("ref: refs/heads/-x\tHEAD"), None);
    }

    #[test]
    fn reads_changed_files_even_when_trimmed() {
        let files = parse_changed(
            "M Content/A.uasset
M  Source/B.cpp
?? Notes.txt
R  Old.umap -> New.umap
 D Gone.uasset",
        );
        let got: Vec<(&str, &str)> = files
            .iter()
            .map(|f| (f.kind.as_str(), f.path.as_str()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("M", "Content/A.uasset"),
                ("M", "Source/B.cpp"),
                ("U", "Notes.txt"),
                ("R", "New.umap"),
                ("D", "Gone.uasset")
            ]
        );
    }

    #[test]
    fn reads_whose_lfs_locks_are_whose() {
        let out = r#"{"ours":[{"id":"1","path":"Content/Mine.umap","owner":{"name":"me"}}],"theirs":[{"id":"2","path":"Content/Maps/Level_P.umap","owner":{"name":"someone"}}]}"#;
        assert_eq!(
            theirs_from_json(out)
                .unwrap()
                .into_iter()
                .collect::<Vec<_>>(),
            vec!["Content/Maps/Level_P.umap"]
        );
        assert!(theirs_from_json("not json").is_none());
    }
}
