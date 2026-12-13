//! Git branches and folders (worktrees): listing them, switching, making and removing them.
//!
//! Safety rules, enforced here and not only in the page:
//! - The base branch, and the branch open in this folder, are never deleted.
//! - A deleted branch is backed up first (refs/ue-dev-hub/deleted/), so it can be brought back.
//! - Work that's nowhere else (not on the server, not on the base branch) only goes when the
//!   person confirmed exactly that. A branch on the server with someone else's commits that
//!   aren't on the base branch is never deleted from here, nor one that changed since they looked.
//! - Nothing switches or removes a folder while Unreal Editor has its project open.

use super::git::{
    READ_ONLY, checked_out_elsewhere, failure, git, git_ok, native_path, read, repo_busy,
    same_dir, update_submodules, worktrees,
};
use super::{Branch, DeleteCheck, DeletedBranch, Folder};
use crate::log::Log;
use crate::proc;
use crate::project::{self, Project};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const DELETED: &str = "refs/ue-dev-hub/deleted";
/// Deleted branches kept to bring back; older copies go.
const KEEP_DELETED: usize = 50;
/// How the time a copy was kept is written in its ref.
const STAMP: &str = "%Y%m%d-%H%M%S%3f";

fn lines(p: &Project, args: &[&str]) -> Vec<String> {
    read(p, args)
        .map(|o| {
            o.lines()
                .filter(|l| !l.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn ref_exists(p: &Project, r: &str) -> bool {
    read(p, &["rev-parse", "--verify", "--quiet", r]).is_some()
}

/// What the base branch is compared with: the server's copy when there is one.
fn base_ref(p: &Project) -> String {
    let base = p.default_branch();
    let server = format!("refs/remotes/origin/{base}");
    if ref_exists(p, &server) {
        server
    } else {
        format!("refs/heads/{base}")
    }
}

fn valid_name(p: &Project, name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.starts_with('-')
        || read(p, &["check-ref-format", "--branch", name]).is_none()
    {
        return Err(format!(
            "'{name}' can't be a branch name. Use letters, digits, dashes and slashes, like feat/door-sounds."
        ));
    }
    Ok(())
}

/// The top of the working tree `p` is in, and where the project sits inside it ("" at the top).
fn top_and_inside(p: &Project) -> Option<(PathBuf, PathBuf)> {
    let top = native_path(&read(p, &["rev-parse", "--show-toplevel"])?);
    let full = |x: &Path| std::fs::canonicalize(x).unwrap_or_else(|_| x.to_path_buf());
    let inside = full(&p.root)
        .strip_prefix(full(&top))
        .map(Path::to_path_buf)
        .unwrap_or_default();
    Some((top, inside))
}

/// The project's folder in the repository's main folder (the first worktree), for the one at
/// `root`. None outside Git. Asked once per folder: which copy is the main one doesn't change.
pub fn main_folder(root: &Path) -> Option<PathBuf> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    static CACHE: Mutex<Option<HashMap<PathBuf, Option<PathBuf>>>> = Mutex::new(None);
    let lock = || CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(known) = lock().get_or_insert_with(HashMap::new).get(root) {
        return known.clone();
    }
    let found = ask_main_folder(root);
    lock()
        .get_or_insert_with(HashMap::new)
        .insert(root.to_path_buf(), found.clone());
    found
}

fn ask_main_folder(root: &Path) -> Option<PathBuf> {
    let args: Vec<&str> = READ_ONLY
        .iter()
        .copied()
        .chain([
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
            "--show-toplevel",
        ])
        .collect();
    let out = proc::run_timeout("git", &args, Some(root), 30)
        .ok()
        .filter(|o| o.ok)?;
    let mut it = out.stdout.lines();
    let common = native_path(it.next()?);
    let top = native_path(it.next()?);
    // A normal repository keeps its history in <main folder>/.git.
    let main_top = common
        .file_name()
        .is_some_and(|n| n == ".git")
        .then(|| common.parent().map(Path::to_path_buf))
        .flatten()?;
    let full = |x: &Path| std::fs::canonicalize(x).unwrap_or_else(|_| x.to_path_buf());
    let inside = full(root)
        .strip_prefix(full(&top))
        .map(Path::to_path_buf)
        .ok()?;
    let main_root = main_top.join(inside);
    // The same folder keeps the caller's spelling, so paths stored under it still match.
    if full(&main_root) == full(root) {
        return Some(root.to_path_buf());
    }
    project::find_uproject(&main_root).map(|_| main_root)
}

/// Every folder of the repository that has this project in it, the main one first.
pub fn folders(p: &Project) -> Vec<Folder> {
    let Some((_, inside)) = top_and_inside(p) else {
        return vec![];
    };
    let heads = porcelain_heads(p);
    worktrees(p)
        .into_iter()
        .enumerate()
        .filter_map(|(i, w)| {
            let root = w.path.join(&inside);
            project::find_uproject(&root)?;
            let commit = heads
                .iter()
                .find(|(path, _)| path == &w.path)
                .map(|(_, h)| h.chars().take(7).collect())
                .unwrap_or_default();
            Some(Folder {
                root,
                top: w.path,
                branch: w.branch,
                commit,
                main: i == 0,
            })
        })
        .collect()
}

/// Each worktree's HEAD commit, from `git worktree list --porcelain`.
fn porcelain_heads(p: &Project) -> Vec<(PathBuf, String)> {
    let out = read(p, &["worktree", "list", "--porcelain"]).unwrap_or_default();
    out.split("\n\n")
        .filter_map(|block| {
            let path = block.lines().find_map(|l| l.strip_prefix("worktree "))?;
            let head = block.lines().find_map(|l| l.strip_prefix("HEAD "))?;
            Some((native_path(path), head.to_string()))
        })
        .collect()
}

/// How many uncommitted changes the folder at `root` has.
pub fn changed_count(root: &Path) -> usize {
    let args: Vec<&str> = READ_ONLY
        .iter()
        .copied()
        .chain(["--no-optional-locks", "status", "--porcelain"])
        .collect();
    proc::run_timeout("git", &args, Some(root), 60)
        .ok()
        .filter(|o| o.ok)
        .map(|o| o.stdout.lines().filter(|l| !l.is_empty()).count())
        .unwrap_or(0)
}

/// Every branch here and on the server, newest first, with how far each is from the base branch.
/// `fetch`: ask the server first, forgetting branches it deleted.
pub fn branches(log: &Log, p: &Project, fetch: bool) -> Result<Vec<Branch>, String> {
    if fetch && crate::jobs::busy_with().is_none() {
        let _fetching = super::git::FETCH.lock().unwrap_or_else(|e| e.into_inner());
        // Only the server's refs change; no hooks run for it.
        let args: Vec<&str> = READ_ONLY
            .iter()
            .copied()
            .chain(["fetch", "--prune", "--quiet", "origin"])
            .collect();
        let out = proc::run_timeout("git", &args, Some(&p.root), 120)?;
        if !out.ok {
            log.info(format!(
                "Couldn't ask the server about its branches: {}",
                out.message()
            ));
        }
    }
    let base = base_ref(p);
    let format = format!(
        "%(refname)%09%(objectname)%09%(ahead-behind:{base})%09%(committerdate:unix)%09%(upstream:track)%09%(contents:subject)"
    );
    let rows = lines(
        p,
        &[
            "for-each-ref",
            &format!("--format={format}"),
            "refs/heads",
            "refs/remotes/origin",
        ],
    );
    let mut out: Vec<Branch> = vec![];
    // Each branch's newest commit: the local copy's when there is one.
    let mut tips: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for row in rows {
        let all: Vec<&str> = row.splitn(6, '\t').collect();
        if all.len() < 6 {
            continue;
        }
        let sha = all[1];
        let f: Vec<&str> = [all[0]]
            .into_iter()
            .chain(all[2..].iter().copied())
            .collect();
        let (name, local) = if let Some(n) = f[0].strip_prefix("refs/heads/") {
            (n, true)
        } else if let Some(n) = f[0].strip_prefix("refs/remotes/origin/") {
            (n, false)
        } else {
            continue;
        };
        if name == "HEAD" {
            continue;
        }
        if local || !tips.contains_key(name) {
            tips.insert(name.to_string(), sha.to_string());
        }
        let (ahead, behind) = f[1]
            .split_once(' ')
            .map(|(a, b)| (a.parse().unwrap_or(0), b.parse().unwrap_or(0)))
            .unwrap_or((0, 0));
        let time = f[2].parse().unwrap_or(0);
        let gone = local && f[3].contains("gone");
        if let Some(b) = out.iter_mut().find(|b| b.name == name) {
            if local {
                // The local copy is what the person works on; it decides the numbers.
                (b.local, b.ahead, b.behind, b.time, b.gone) = (true, ahead, behind, time, gone);
                b.subject = f[4].to_string();
            } else {
                b.on_server = true;
            }
            continue;
        }
        out.push(Branch {
            name: name.to_string(),
            local,
            on_server: !local,
            ahead,
            behind,
            time,
            gone,
            merged: false,
            empty: false,
            subject: f[4].to_string(),
        });
    }
    mark_merged(p, &base, &mut out, &tips);
    out.sort_by_key(|b| std::cmp::Reverse(b.time));
    Ok(out)
}

/// The text of `file` (in the project's folder) on each of `branches`: the local branch's, else
/// the server's. One `git cat-file --batch` for all of them.
pub fn read_on_branches(p: &Project, file: &Path, branches: &[String]) -> Vec<Option<String>> {
    let none = || vec![None; branches.len()];
    if branches.is_empty() {
        return vec![];
    }
    let Some((_, inside)) = top_and_inside(p) else {
        return none();
    };
    let path = inside.join(file).to_string_lossy().replace('\\', "/");
    // Two asks per branch, in this order: the local copy, then the server's.
    let input: String = branches
        .iter()
        .map(|b| format!("refs/heads/{b}:{path}\nrefs/remotes/origin/{b}:{path}\n"))
        .collect();
    let Some(out) = cat_file_batch(p, input) else {
        return none();
    };
    let answers = parse_batch(&out);
    if answers.len() != branches.len() * 2 {
        return none();
    }
    answers
        .chunks(2)
        .map(|pair| pair[0].clone().or_else(|| pair[1].clone()))
        .collect()
}

fn cat_file_batch(p: &Project, input: String) -> Option<Vec<u8>> {
    use std::io::Write;
    use std::process::Stdio;
    let mut child = proc::command("git")
        .args(READ_ONLY)
        .args(["cat-file", "--batch"])
        .current_dir(&p.root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    // Written from another thread, so a full output pipe can't hold up both sides.
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(input.as_bytes());
    });
    let out = child.wait_with_output().ok()?;
    let _ = writer.join();
    out.status.success().then_some(out.stdout)
}

/// The answers of `git cat-file --batch`, in order: the object's text, or None for "missing" (or
/// anything that isn't a file).
fn parse_batch(out: &[u8]) -> Vec<Option<String>> {
    let mut answers = vec![];
    let mut rest = out;
    while let Some(nl) = rest.iter().position(|&c| c == b'\n') {
        let header = String::from_utf8_lossy(&rest[..nl]).to_string();
        rest = &rest[nl + 1..];
        let parts: Vec<&str> = header.split(' ').collect();
        match parts.as_slice() {
            [_, kind, size] if size.parse::<usize>().is_ok() => {
                let size: usize = size.parse().unwrap_or(0);
                if rest.len() < size {
                    break;
                }
                let body = &rest[..size];
                answers.push((*kind == "blob").then(|| String::from_utf8_lossy(body).to_string()));
                // The content ends with a newline of its own.
                rest = rest.get(size + 1..).unwrap_or_default();
            }
            _ => answers.push(None),
        }
    }
    answers
}

type MergedCache = std::collections::HashMap<(String, String), bool>;

/// Answers of `mark_merged`, by the branch's and the base branch's commit: they only change when
/// one of them moves, and the list is read every time the picker opens.
static MERGED: std::sync::Mutex<Option<MergedCache>> = std::sync::Mutex::new(None);

/// Marks the branches whose changes are all on the base branch: merging one into it would change
/// nothing. That holds after a plain merge, and after GitHub's "Squash and merge" or "Rebase and
/// merge" too, which put the changes there under other commits. A commit added after the merge
/// makes it false again, unless the base branch has that change as well.
fn mark_merged(
    p: &Project,
    base: &str,
    branches: &mut [Branch],
    tips: &std::collections::HashMap<String, String>,
) {
    let base_name = p.default_branch();
    let Some(base_sha) = read(p, &["rev-parse", "--verify", "--quiet", base]) else {
        return;
    };
    let base_sha = base_sha.trim().to_string();
    let Some(base_tree) = read(p, &["rev-parse", &format!("{base_sha}^{{tree}}")]) else {
        return;
    };
    let base_tree = base_tree.trim().to_string();
    let cache = || MERGED.lock().unwrap_or_else(|e| e.into_inner());
    let mut todo: Vec<(usize, String)> = vec![];
    let mut main_line: Option<std::sync::Arc<HashSet<String>>> = None;
    for (i, b) in branches.iter_mut().enumerate() {
        if b.name == base_name {
            continue;
        }
        let Some(tip) = tips.get(&b.name) else {
            continue;
        };
        // Nothing that isn't on the base branch.
        if b.ahead == 0 {
            b.merged = true;
            let line = main_line.get_or_insert_with(|| first_parent_line(p, &base_sha));
            b.empty = line.contains(tip);
            continue;
        }
        let known = cache()
            .get_or_insert_with(Default::default)
            .get(&(tip.clone(), base_sha.clone()))
            .copied();
        match known {
            Some(known) => b.merged = known,
            None => todo.push((i, tip.clone())),
        }
    }
    // Each check is its own Git call; a few at a time keeps a long list quick.
    for chunk in todo.chunks(8) {
        let found: Vec<(usize, String, bool)> = std::thread::scope(|s| {
            let jobs: Vec<_> = chunk
                .iter()
                .map(|(i, tip)| {
                    let (base_sha, base_tree) = (&base_sha, &base_tree);
                    s.spawn(move || (*i, tip.clone(), adds_nothing(p, base_sha, base_tree, tip)))
                })
                .collect();
            jobs.into_iter().filter_map(|j| j.join().ok()).collect()
        });
        let mut c = cache();
        let map = c.get_or_insert_with(Default::default);
        for (i, tip, merged) in found {
            branches[i].merged = merged;
            map.insert((tip, base_sha.clone()), merged);
        }
    }
}

/// Whether merging `tip` into `base` would change nothing: all of its changes are there, under
/// its own commits or under others. `base_tree` is the tree of `base`.
fn adds_nothing(p: &Project, base: &str, base_tree: &str, tip: &str) -> bool {
    // Only writes the merged tree to Git's object store; no branch or file changes. A conflict
    // fails it, which means not merged.
    read(p, &["merge-tree", "--write-tree", base, tip])
        .and_then(|t| t.lines().next().map(|l| l.trim() == base_tree))
        .unwrap_or(false)
}

/// The base branch's main line at `base_sha`, as last read: every commit it was on itself.
static MAIN_LINE: std::sync::Mutex<Option<(String, std::sync::Arc<HashSet<String>>)>> =
    std::sync::Mutex::new(None);

/// The commits the base branch itself was on, following each merge's first parent: a merged
/// branch's own commits aren't in it, the commits a branch was made from are.
fn first_parent_line(p: &Project, base_sha: &str) -> std::sync::Arc<HashSet<String>> {
    let mut last = MAIN_LINE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((sha, line)) = last.as_ref()
        && sha == base_sha
    {
        return line.clone();
    }
    let line: std::sync::Arc<HashSet<String>> = std::sync::Arc::new(
        read(p, &["rev-list", "--first-parent", base_sha])
            .unwrap_or_default()
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect(),
    );
    *last = Some((base_sha.to_string(), line.clone()));
    line
}

fn refuse_if_busy(p: &Project) -> Result<(), String> {
    match repo_busy(p) {
        Some(why) => Err(why),
        None => Ok(()),
    }
}

fn refuse_if_editor_open(root: &Path, what: &str) -> Result<(), String> {
    let uproject = project::find_uproject(root);
    if uproject.is_some_and(|u| proc::editor_running_for(&u)) {
        return Err(format!(
            "Unreal Editor has this folder's project open. Save your work and close it first, so {what} doesn't change files it holds."
        ));
    }
    Ok(())
}

fn uncommitted(p: &Project) -> bool {
    read(
        p,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain",
            "--untracked-files=no",
        ],
    )
    .is_some_and(|o| !o.trim().is_empty())
}

/// Downloads the art and audio files `rev` needs before its files are checked out, with the
/// progress in the log. Without this, the checkout would download them silently and slowly.
fn lfs_fetch(log: &Log, p: &Project, rev: &str) -> Result<(), String> {
    if read(p, &["lfs", "version"]).is_none() {
        return Ok(());
    }
    log.info("Downloading the art and audio files it needs (Git LFS)");
    let mut cmd = proc::command("git");
    cmd.args(["lfs", "fetch", "origin", rev])
        .env("GIT_LFS_FORCE_PROGRESS", "1")
        .current_dir(&p.root);
    let (ok, said) = proc::stream(log, cmd, None, |_| true)?;
    if !ok {
        let tail: Vec<&str> = said
            .iter()
            .rev()
            .take(6)
            .rev()
            .map(String::as_str)
            .collect();
        return Err(format!(
            "Couldn't download the art and audio files (Git LFS). Check your internet connection and try again. Nothing was changed.\n\nGit said:\n{}",
            tail.join("\n")
        ));
    }
    Ok(())
}

/// Switches this folder to `name`, a branch here or only on the server. With uncommitted
/// changes, `stash` names the stash they go to first; without it, the switch is refused.
pub fn switch_branch(
    log: &Log,
    p: &Project,
    name: &str,
    stash: Option<&str>,
) -> Result<(), String> {
    valid_name(p, name)?;
    refuse_if_busy(p)?;
    if let Some(other) = checked_out_elsewhere(p, name) {
        return Err(format!(
            "{name} is open in another folder ({}). Go there instead.",
            other.display()
        ));
    }
    refuse_if_editor_open(&p.root, "switching")?;
    let local = ref_exists(p, &format!("refs/heads/{name}"));
    let server = format!("refs/remotes/origin/{name}");
    if !local && !ref_exists(p, &server) {
        return Err(format!("There's no branch called {name}."));
    }
    let label = stash.map(str::trim).filter(|s| !s.is_empty());
    let changes = uncommitted(p);
    if changes && label.is_none() {
        return Err(
            "This folder has uncommitted changes. Stash them or open the branch in a new folder."
                .into(),
        );
    }
    // Before anything changes here, so cancelling it leaves the folder as it was.
    lfs_fetch(log, p, if local { name } else { &server })?;
    log.check_cancel()?;
    // From here on files change: a cancel now would leave the folder half switched.
    let log = &Log {
        job: None,
        ..log.clone()
    };
    if changes && let Some(label) = label {
        log.info(format!(
            "Setting your uncommitted changes aside as \"{label}\""
        ));
        git_ok(
            log,
            p,
            &["stash", "push", "-m", label],
            "Couldn't stash your changes. Nothing was switched.",
        )?;
    }
    log.info(format!("Switching the files to {name}"));
    let args: Vec<&str> = if local {
        vec!["switch", name]
    } else {
        vec!["switch", "--track", "-c", name, &server]
    };
    git_ok(log, p, &args, &format!("Couldn't switch to {name}."))?;
    for warning in update_submodules(log, p) {
        log.info(warning);
    }
    Ok(())
}

/// Makes `name` from `from` and switches this folder to it. Uncommitted changes come along.
pub fn create_branch(log: &Log, p: &Project, name: &str, from: &str) -> Result<(), String> {
    valid_name(p, name)?;
    refuse_if_busy(p)?;
    if ref_exists(p, &format!("refs/heads/{name}")) {
        return Err(format!("There's already a branch called {name}."));
    }
    refuse_if_editor_open(&p.root, "switching")?;
    let start = start_point(p, from)?;
    git_ok(
        log,
        p,
        &["switch", "-c", name, &start],
        &format!(
            "Couldn't make {name}. If your uncommitted changes touch files that are different on {from}, make it in a new folder instead."
        ),
    )?;
    Ok(())
}

/// The newest copy of `from`: the server's for the base branch, so a new branch starts from
/// what the team has.
fn start_point(p: &Project, from: &str) -> Result<String, String> {
    let server = format!("refs/remotes/origin/{from}");
    if from == p.default_branch() && ref_exists(p, &server) {
        return Ok(server);
    }
    let local = format!("refs/heads/{from}");
    if ref_exists(p, &local) {
        return Ok(local);
    }
    if ref_exists(p, &server) {
        return Ok(server);
    }
    Err(format!("There's no branch called {from}."))
}

/// Opens `branch` in a new folder at `top`. With `new_from`, makes the branch from that one
/// first. Returns where the project is in the new folder.
pub fn add_folder(
    log: &Log,
    p: &Project,
    branch: &str,
    top: &Path,
    new_from: Option<&str>,
) -> Result<PathBuf, String> {
    valid_name(p, branch)?;
    refuse_if_busy(p)?;
    if top.exists()
        && std::fs::read_dir(top)
            .map(|mut d| d.next().is_some())
            .unwrap_or(true)
    {
        return Err(format!(
            "{} already exists and isn't empty. Pick another folder.",
            top.display()
        ));
    }
    let (_, inside) = top_and_inside(p).ok_or("This project isn't in a Git repository.")?;
    let path = top.to_string_lossy().to_string();
    let local = ref_exists(p, &format!("refs/heads/{branch}"));
    let server = format!("refs/remotes/origin/{branch}");
    let start;
    // Without the checkout: it runs after, with its progress shown.
    let mut args = vec!["worktree", "add", "--no-checkout"];
    match new_from {
        Some(from) => {
            if local {
                return Err(format!("There's already a branch called {branch}."));
            }
            start = start_point(p, from)?;
            args.extend(["-b", branch, &path, &start]);
        }
        None if local => {
            if let Some(other) = checked_out_elsewhere(p, branch) {
                return Err(format!("{branch} is already open in {}.", other.display()));
            }
            start = format!("refs/heads/{branch}");
            args.extend([&path, branch]);
        }
        None if ref_exists(p, &server) => {
            start = server.clone();
            args.extend(["--track", "-b", branch, &path, &server]);
        }
        None => return Err(format!("There's no branch called {branch}.")),
    }
    lfs_fetch(log, p, &start)?;
    log.check_cancel()?;
    let made_branch = !local;
    let result = (|| {
        log.info(format!("Making the folder {}", top.display()));
        let mut cmd = proc::command("git");
        cmd.args(&args).current_dir(&p.root);
        let (ok, said) = proc::stream(log, cmd, None, |_| true)?;
        if !ok {
            return Err(git_said("Couldn't make the folder.", &said));
        }
        // The checkout downloads nothing more and may write many files: no time limit.
        log.info(format!("Writing {branch}'s files into it"));
        let mut cmd = proc::command("git");
        cmd.args(["checkout", "--progress", "--force"])
            .current_dir(top);
        let (ok, said) = proc::stream(log, cmd, None, |_| true)?;
        if !ok {
            return Err(git_said(
                "Couldn't write the files into the new folder.",
                &said,
            ));
        }
        let root = top.join(&inside);
        let new = Project::load(&root)?;
        log.info("Updating nested repositories (submodules)");
        for warning in update_submodules(log, &new) {
            log.info(warning);
        }
        Ok(root)
    })();
    if result.is_err() {
        // Cancelled or failed halfway: take back what was made, so it can simply be tried again.
        let quiet = Log::default();
        let _ = git(&quiet, p, &["worktree", "remove", "--force", &path]);
        let _ = std::fs::remove_dir_all(top);
        let _ = git(&quiet, p, &["worktree", "prune"]);
        if made_branch {
            let _ = git(&quiet, p, &["branch", "-D", branch]);
        }
    }
    result
}

fn git_said(what: &str, said: &[String]) -> String {
    let kept: Vec<&str> = said
        .iter()
        .filter(|l| !l.contains('%'))
        .map(String::as_str)
        .collect();
    let tail = &kept[kept.len().saturating_sub(6)..];
    format!("{what}\n\nGit said:\n{}", tail.join("\n"))
}

/// Removes the folder whose project is at `root`, never the main one. Its branch stays; a
/// detached commit is kept as a restore point. `force`: the person confirmed that uncommitted
/// changes in it go.
pub fn remove_folder(log: &Log, p: &Project, root: &Path, force: bool) -> Result<(), String> {
    let folder = folders(p)
        .into_iter()
        .find(|f| same_dir(&f.root, root))
        .ok_or("That folder isn't one of this project's anymore.")?;
    if folder.main {
        return Err("The main folder can't be removed.".into());
    }
    refuse_if_editor_open(&folder.root, "removing it")?;
    let there = Project::load(&folder.root)?;
    refuse_if_busy(&there)?;
    refuse_if_nested_work_only_here(&folder.top)?;
    // Git's own check calls every folder with nested repositories (submodules) unclean and
    // refuses to remove it, so the hub checks here and then tells Git to skip its check.
    if !force {
        let status = read(
            &there,
            &[
                "--no-optional-locks",
                "status",
                "--porcelain",
                "--ignore-submodules=none",
            ],
        )
        .ok_or("Couldn't check the folder for uncommitted changes, so nothing was removed.")?;
        if !status.trim().is_empty() {
            return Err(
                "This folder has uncommitted changes. Confirm that they may go first.".into(),
            );
        }
    }
    if folder.branch.is_none()
        && let Some(sha) = read(&there, &["rev-parse", "HEAD"])
    {
        back_up(log, p, &format!("detached-{}", folder.commit), sha.trim())?;
    }
    let path = folder.top.to_string_lossy().to_string();
    let args = ["worktree", "remove", "--force", &path];
    let out = git(log, p, &args)?;
    if out.ok {
        return Ok(());
    }
    // Git takes the folder out of the project even when it couldn't delete all of it, and then
    // says it failed. What counts is what's left.
    if !worktrees(p).iter().any(|w| same_dir(&w.path, &folder.top)) {
        // A virus scanner or an indexer lets go of a file within moments.
        for wait in [0, 200, 400, 800] {
            std::thread::sleep(std::time::Duration::from_millis(wait));
            if std::fs::remove_dir_all(&folder.top).is_ok() || !folder.top.exists() {
                return Ok(());
            }
        }
        if !has_files(&folder.top) {
            // Windows keeps a folder while a program runs in it, like a terminal or a Claude
            // Code session. Nothing is in it anymore.
            log.info(format!(
                "The empty folder {} stays until the program that runs in it is closed.",
                folder.top.display()
            ));
            return Ok(());
        }
        return Err(proc::with_details(
            format!(
                "The folder is no longer part of the project, but some of its files couldn't be deleted: a program still has them open. Close it (Rider, Visual Studio, Explorer, a terminal), then delete {} yourself.",
                folder.top.display()
            ),
            &format!("> git {}\n{}", args.join(" "), out.message()),
        ));
    }
    // Only a file Git couldn't delete points at another program holding it.
    let held = out.message().to_lowercase().contains("failed to delete");
    Err(failure(
        if held {
            "Couldn't remove all of the folder. Close programs that have files open in it (Rider, Visual Studio, Explorer, a terminal) and try again."
        } else {
            "Couldn't remove the folder."
        },
        &args,
        &out,
    ))
}

/// Whether anything but empty folders is in `dir`.
fn has_files(dir: &Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|entries| {
        entries.flatten().any(|e| {
            let path = e.path();
            !path.is_dir() || has_files(&path)
        })
    })
}

/// Refuses when a nested repository (submodule) in the folder at `top` has commits or stashes
/// that are on no server. Its history is stored with the folder and is deleted with it, and no
/// restore point is kept for it.
fn refuse_if_nested_work_only_here(top: &Path) -> Result<(), String> {
    if !top.join(".gitmodules").is_file() {
        return Ok(());
    }
    // Prints the path of each nested repository that has such work. Git runs it in its own shell.
    let each = r#"test -z "$(git rev-list -n 1 HEAD --branches --glob=refs/stash --not --remotes --tags 2>/dev/null)" || echo "$displaypath""#;
    let args: Vec<&str> = READ_ONLY
        .iter()
        .copied()
        .chain(["submodule", "--quiet", "foreach", "--recursive", each])
        .collect();
    let out = proc::run_timeout("git", &args, Some(top), 120)?;
    if !out.ok {
        return Err(failure(
            "Couldn't check the nested repositories (submodules) in this folder, so nothing was removed.",
            &args,
            &out,
        ));
    }
    let only_here: Vec<&str> = out
        .stdout
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if only_here.is_empty() {
        return Ok(());
    }
    Err(format!(
        "{} in this folder has commits or stashes that are nowhere else, and they'd be deleted with the folder. Push them first.",
        only_here.join(", ")
    ))
}

/// Saves a commit under refs/ue-dev-hub/deleted/<when>/<branch>, so it can be brought back.
/// Only the newest copies are kept.
fn back_up(log: &Log, p: &Project, name: &str, sha: &str) -> Result<(), String> {
    let id = format!("{DELETED}/{}/{name}", chrono::Local::now().format(STAMP));
    git_ok(
        log,
        p,
        &["update-ref", &id, sha],
        "Couldn't keep a copy, so nothing was deleted.",
    )?;
    for old in deleted_branches(p).iter().skip(KEEP_DELETED) {
        let _ = git(log, p, &["update-ref", "-d", &old.id]);
    }
    Ok(())
}

/// The kept copies of deleted branches (and of removed folders' commits), newest first.
pub fn deleted_branches(p: &Project) -> Vec<DeletedBranch> {
    // Copies the Git addon kept name the branch in its own list; their refs spell "/" as "-".
    let addon_names: std::collections::HashMap<String, String> = read(
        p,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .map(|d| {
        native_path(&d)
            .join("ue-dev-hub")
            .join("deleted-branches.json")
    })
    .and_then(|f| std::fs::read_to_string(f).ok())
    .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
    .and_then(|v| {
        v.as_object().map(|o| {
            o.iter()
                .filter_map(|(id, d)| Some((id.clone(), d.get("name")?.as_str()?.to_string())))
                .collect()
        })
    })
    .unwrap_or_default();
    let rows = lines(
        p,
        &[
            "for-each-ref",
            "--format=%(refname)%09%(objectname:short)%09%(contents:subject)",
            DELETED,
        ],
    );
    let mut out: Vec<DeletedBranch> = rows
        .iter()
        .filter_map(|row| {
            let f: Vec<&str> = row.splitn(3, '\t').collect();
            let id = f.first()?.to_string();
            let rest = id.strip_prefix(DELETED)?.strip_prefix('/')?;
            let (first, tail) = rest.split_once('/')?;
            let when = |s: &str| {
                chrono::NaiveDateTime::parse_from_str(s, STAMP)
                    .ok()
                    .and_then(|t| t.and_local_timezone(chrono::Local).single())
                    .map(|t| t.timestamp())
            };
            // refs/ue-dev-hub/deleted/<when>/<branch>, or the older <branch>/<when>.
            let (name, time) = match when(first) {
                Some(t) => (tail.to_string(), t),
                None => (
                    addon_names
                        .get(&id)
                        .cloned()
                        .unwrap_or_else(|| first.to_string()),
                    when(tail).unwrap_or(0),
                ),
            };
            Some(DeletedBranch {
                commit: f.get(1).unwrap_or(&"").to_string(),
                subject: f.get(2).unwrap_or(&"").to_string(),
                id,
                name,
                time,
            })
        })
        .collect();
    out.sort_by_key(|d| std::cmp::Reverse(d.time));
    out
}

/// Brings a deleted branch back on this computer, under its old name or, when that's taken,
/// with "-restored". Returns the name.
pub fn restore_branch(log: &Log, p: &Project, id: &str) -> Result<String, String> {
    let d = deleted_branches(p)
        .into_iter()
        .find(|d| d.id == id)
        .ok_or("That copy isn't kept anymore.")?;
    let wanted = d
        .name
        .strip_prefix("detached-")
        .map_or(d.name.as_str(), |_| "restored");
    let mut name = wanted.to_string();
    let mut n = 1;
    while ref_exists(p, &format!("refs/heads/{name}")) || valid_name(p, &name).is_err() {
        name = if n == 1 {
            format!("{wanted}-restored")
        } else {
            format!("{wanted}-restored-{n}")
        };
        n += 1;
        if n > 50 {
            return Err("Couldn't find a free name to bring it back under.".into());
        }
    }
    git_ok(
        log,
        p,
        &["branch", &name, id],
        "Couldn't bring the branch back.",
    )?;
    let _ = git(log, p, &["update-ref", "-d", id]);
    Ok(name)
}

/// Renames the local branch `old` to `new`, also when it's open in another folder. The server
/// isn't touched: the next push puts it there under the new name. Returns whether the old name
/// is still on the server.
pub fn rename_branch(log: &Log, p: &Project, old: &str, new: &str) -> Result<bool, String> {
    let new = new.trim();
    valid_name(p, new)?;
    refuse_if_busy(p)?;
    let base = p.default_branch();
    if old == base {
        return Err(format!(
            "{base} is the team's base branch, so it can't be renamed."
        ));
    }
    if new == base {
        return Err(format!(
            "{base} is the team's base branch. Pick another name."
        ));
    }
    if new == old {
        return Err("That's its name already.".into());
    }
    if !ref_exists(p, &format!("refs/heads/{old}")) {
        return Err(format!("There's no branch called {old} on this computer."));
    }
    // Names differing only in case clash on Windows.
    let taken = lines(
        p,
        &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
    )
    .into_iter()
    .any(|b| b.eq_ignore_ascii_case(new) && b != old);
    if taken {
        return Err(format!("There's already a branch called {new}."));
    }
    // Pushing under someone else's branch name would put your work on their branch.
    if !new.eq_ignore_ascii_case(old) && ref_exists(p, &format!("refs/remotes/origin/{new}")) {
        return Err(format!(
            "There's a branch called {new} on the server already. Pick another name."
        ));
    }
    let old_on_server = ref_exists(p, &format!("refs/remotes/origin/{old}"));
    git_ok(
        log,
        p,
        &["branch", "-m", old, new],
        "Couldn't rename the branch.",
    )?;
    // Otherwise pushing would go to the old name.
    let _ = git(log, p, &["branch", "--unset-upstream", new]);
    Ok(old_on_server)
}

/// Renames (moves) the folder whose project is at `root` to `new_top`, never the main one.
/// Returns where the project is in it now.
pub fn move_folder(log: &Log, p: &Project, root: &Path, new_top: &Path) -> Result<PathBuf, String> {
    let folder = folders(p)
        .into_iter()
        .find(|f| same_dir(&f.root, root))
        .ok_or("That folder isn't one of this project's anymore.")?;
    if folder.main {
        return Err("The main folder can't be renamed from here.".into());
    }
    if new_top.exists() {
        return Err(format!(
            "{} already exists. Pick another name.",
            new_top.display()
        ));
    }
    refuse_if_editor_open(&folder.root, "renaming it")?;
    let there = Project::load(&folder.root)?;
    refuse_if_busy(&there)?;
    let inside = folder
        .root
        .strip_prefix(&folder.top)
        .map(Path::to_path_buf)
        .unwrap_or_default();
    if let Some(parent) = new_top.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Couldn't make {}: {e}", parent.display()))?;
    }
    // Git never moves a folder that has nested repositories (submodules) in it, so the hub
    // moves it and reconnects it and them.
    let nested = nested_repositories(&folder.top)?;
    log.info(format!(
        "Moving {} to {}",
        folder.top.display(),
        new_top.display()
    ));
    std::fs::rename(&folder.top, new_top).map_err(|e| {
        // Windows: access denied (5) or a sharing violation (32) while a program holds a file.
        let held = matches!(e.raw_os_error(), Some(5 | 32));
        proc::with_details(
            if held {
                "Couldn't rename the folder. Close programs that have files open in it (Rider, Visual Studio, Explorer, a terminal) and try again."
            } else {
                "Couldn't rename the folder."
            },
            &e.to_string(),
        )
    })?;
    if let Err(e) = connect_folder(log, p, new_top, &nested) {
        // Back to where it was, so nothing stays half renamed.
        if std::fs::rename(new_top, &folder.top).is_ok() {
            let _ = connect_folder(log, p, &folder.top, &nested);
        }
        return Err(e);
    }
    Ok(new_top.join(inside))
}

/// Each nested repository (submodule) that has files in the folder at `top`, also the ones
/// inside others: its path in the folder, and where its history is stored.
fn nested_repositories(top: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    if !top.join(".gitmodules").is_file() {
        return Ok(vec![]);
    }
    // Two lines for each. Git runs it in its own shell.
    let each = r#"echo "$displaypath"; git rev-parse --absolute-git-dir"#;
    let args: Vec<&str> = READ_ONLY
        .iter()
        .copied()
        .chain(["submodule", "--quiet", "foreach", "--recursive", each])
        .collect();
    let out = proc::run_timeout("git", &args, Some(top), 120)?;
    if !out.ok {
        return Err(failure(
            "Couldn't read the nested repositories (submodules) in this folder, so nothing was renamed.",
            &args,
            &out,
        ));
    }
    let lines: Vec<&str> = out.stdout.lines().filter(|l| !l.is_empty()).collect();
    Ok(lines
        .as_chunks::<2>()
        .0
        .iter()
        .map(|[key, path]| (key.to_string(), native_path(path)))
        .collect())
}

/// Tells Git that the folder is at `top` now, and reconnects each of `nested` with its history:
/// the two name each other by path.
fn connect_folder(
    log: &Log,
    p: &Project,
    top: &Path,
    nested: &[(String, PathBuf)],
) -> Result<(), String> {
    const FAILED: &str = "Couldn't reconnect the folder under its new name, so it wasn't renamed.";
    let path = top.to_string_lossy().to_string();
    git_ok(log, p, &["worktree", "repair", &path], FAILED)?;
    for (sub, store) in nested {
        let dir = top.join(sub);
        // Git writes this link as a relative path, which is often still right.
        let link = dir.join(".git");
        let right = std::fs::read_to_string(&link)
            .ok()
            .and_then(|s| s.trim().strip_prefix("gitdir: ").map(|g| dir.join(g.trim())))
            .is_some_and(|g| same_dir(&g, store));
        if !right {
            std::fs::write(&link, format!("gitdir: {}\n", relative(&dir, store)))
                .map_err(|e| proc::with_details(FAILED, &format!("{}: {e}", link.display())))?;
        }
        // Straight into its settings file: opened as a repository, Git would first go to the
        // folder's old place and fail.
        let config = store.join("config").to_string_lossy().to_string();
        let work_tree = relative(store, &dir);
        let args = ["config", "--file", &config, "core.worktree", &work_tree];
        let out = proc::run_timeout("git", &args, Some(top), 60)?;
        if !out.ok {
            return Err(failure(FAILED, &args, &out));
        }
    }
    Ok(())
}

/// The path from the folder `from` to `to`, the way Git writes it: relative, with forward
/// slashes. The full path when they share no start (another drive).
fn relative(from: &Path, to: &Path) -> String {
    // Both spelled the same way first: one may come with a short name like CHILLP~1 in it.
    let full = |p: &Path| std::fs::canonicalize(p).ok();
    let (from_full, to_full) = match (full(from), full(to)) {
        (Some(a), Some(b)) => (a, b),
        _ => (from.to_path_buf(), to.to_path_buf()),
    };
    let (a, b): (Vec<_>, Vec<_>) = (
        from_full.components().collect(),
        to_full.components().collect(),
    );
    let shared = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    if shared == 0 {
        return to.to_string_lossy().replace('\\', "/");
    }
    let up = std::iter::repeat_n("..".to_string(), a.len() - shared);
    let down = b[shared..]
        .iter()
        .map(|c| c.as_os_str().to_string_lossy().to_string());
    let parts: Vec<String> = up.chain(down).collect();
    if parts.is_empty() {
        ".".into()
    } else {
        parts.join("/")
    }
}

fn count(p: &Project, args: &[&str]) -> usize {
    let mut all = vec!["rev-list", "--count"];
    all.extend_from_slice(args);
    all.push("--");
    read(p, &all)
        .and_then(|o| o.trim().parse().ok())
        .unwrap_or(0)
}

/// What deleting `name` would lose or touch, for the dialog.
pub fn delete_check(p: &Project, name: &str) -> Result<DeleteCheck, String> {
    let base = base_ref(p);
    let here = format!("refs/heads/{name}");
    let there = format!("refs/remotes/origin/{name}");
    let local = ref_exists(p, &here);
    let server_sha =
        read(p, &["rev-parse", "--verify", "--quiet", &there]).map(|s| s.trim().to_string());
    // Commits whose changes are all on the base branch lose nothing, also when they're there
    // under other commits: GitHub's "Squash and merge" and "Rebase and merge" copy them.
    let base_tree =
        read(p, &["rev-parse", &format!("{base}^{{tree}}")]).map(|t| t.trim().to_string());
    let on_base = |tip: &str| {
        base_tree
            .as_deref()
            .is_some_and(|tree| adds_nothing(p, &base, tree, tip))
    };
    let unpushed = if !local {
        0
    } else if server_sha.is_some() {
        count(p, &[&here, &format!("^{there}"), &format!("^{base}")])
    } else {
        count(p, &[&here, &format!("^{base}")])
    };
    let unpushed = if unpushed > 0 && on_base(&here) {
        0
    } else {
        unpushed
    };
    let (server_only, others) = match &server_sha {
        Some(_) => {
            let mut args = vec![there.as_str()];
            let not_base = format!("^{base}");
            let not_here = format!("^{here}");
            args.push(&not_base);
            if local {
                args.push(&not_here);
            }
            let mut log_args = vec!["log", "--format=%ae"];
            log_args.extend(args.iter().copied());
            log_args.push("--");
            let mut emails = lines(p, &log_args);
            if !emails.is_empty() && on_base(&there) {
                emails.clear();
            }
            let me = read(p, &["config", "user.email"])
                .unwrap_or_default()
                .trim()
                .to_lowercase();
            let others = emails
                .iter()
                .filter(|e| e.trim().to_lowercase() != me)
                .count();
            (emails.len(), others)
        }
        None => (0, 0),
    };
    let folder = checked_out_elsewhere(p, name).and_then(|top| {
        folders(p)
            .into_iter()
            .find(|f| same_dir(&f.top, &top))
            .map(|f| f.root)
    });
    Ok(DeleteCheck {
        local,
        on_server: server_sha.is_some(),
        unpushed,
        server_only,
        others,
        server_sha,
        folder,
    })
}

/// Deletes `name` here, and on the server with `server`. `allow_loss`: the person confirmed
/// that commits nowhere else go (they're still kept as a restore point). `expect_server`: the
/// server's commit when they looked; its copy is only deleted if it's still that. A branch open
/// in another folder must have that folder removed first.
pub fn delete_branch(
    log: &Log,
    p: &Project,
    name: &str,
    server: bool,
    allow_loss: bool,
    expect_server: Option<&str>,
) -> Result<(), String> {
    valid_name(p, name)?;
    refuse_if_busy(p)?;
    let base = p.default_branch();
    if name == base {
        return Err(format!(
            "{base} is the team's base branch. It can't be deleted from here."
        ));
    }
    if p.current_branch().as_deref() == Some(name) {
        return Err("This folder has the branch open. Switch it to another branch first.".into());
    }
    let c = delete_check(p, name)?;
    if c.folder.is_some() {
        return Err(format!(
            "{name} is open in another folder. Remove that folder first."
        ));
    }
    if c.local && c.unpushed > 0 && !allow_loss {
        return Err(format!(
            "{name} has {} commit(s) that are nowhere else. Confirm that they may go first.",
            c.unpushed
        ));
    }
    if server {
        if !c.on_server {
            return Err(format!("{name} isn't on the server (anymore)."));
        }
        if c.others > 0 {
            return Err(format!(
                "{name} on the server has {} commit(s) by someone else that aren't on {base}. Deleting it would throw their work away, so it's blocked. Ask them first.",
                c.others
            ));
        }
        if c.server_only > 0 && !allow_loss {
            return Err(format!(
                "{name} on the server has {} commit(s) that aren't on this computer or on {base}. Confirm that they may go first.",
                c.server_only
            ));
        }
        let sha = c.server_sha.clone().unwrap_or_default();
        if expect_server.is_some_and(|e| e != sha) {
            return Err(format!(
                "{name} changed on the server since you looked, so nothing was deleted. Look again."
            ));
        }
        back_up(log, p, name, &sha)?;
        let lease = format!("--force-with-lease=refs/heads/{name}:{sha}");
        git_ok(
            log,
            p,
            &["push", &lease, "origin", &format!(":refs/heads/{name}")],
            "Couldn't delete the branch on the server. It may be protected, or it changed meanwhile.",
        )?;
        let _ = git(
            log,
            p,
            &["update-ref", "-d", &format!("refs/remotes/origin/{name}")],
        );
    }
    if c.local {
        let sha =
            read(p, &["rev-parse", "--verify", &format!("refs/heads/{name}")]).unwrap_or_default();
        if !server || c.server_sha.as_deref() != Some(sha.trim()) {
            back_up(log, p, name, sha.trim())?;
        }
        git_ok(
            log,
            p,
            &["branch", "-D", name],
            "Couldn't delete the branch on this computer.",
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sh(dir: &Path, args: &[&str]) -> String {
        let o = proc::run("git", args, Some(dir)).unwrap();
        assert!(o.ok, "git {args:?}: {}", o.message());
        o.stdout
    }

    /// An origin with develop, a clone on develop with the project, and a server branch feat/x.
    fn repo(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("ue-dev-hub-branches-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let origin = root.join("origin.git");
        sh(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "develop",
                origin.to_str().unwrap(),
            ],
        );
        let work = root.join("work");
        sh(&root, &["clone", "-q", origin.to_str().unwrap(), "work"]);
        for (k, v) in [
            ("user.name", "Me"),
            ("user.email", "me@example.com"),
            ("core.autocrlf", "false"),
        ] {
            sh(&work, &["config", k, v]);
        }
        std::fs::write(
            work.join("Game.uproject"),
            br#"{"EngineAssociation":"5.8"}"#,
        )
        .unwrap();
        std::fs::write(
            work.join("ue-dev-hub.toml"),
            b"[project]\nbase_branch = \"develop\"\n",
        )
        .unwrap();
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Initial"]);
        sh(&work, &["push", "-q", "origin", "HEAD:develop"]);
        sh(&work, &["switch", "-q", "-c", "feat/x"]);
        std::fs::write(work.join("X.txt"), b"x\n").unwrap();
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "X"]);
        sh(&work, &["push", "-q", "-u", "origin", "feat/x"]);
        sh(&work, &["switch", "-q", "develop"]);
        sh(&work, &["branch", "-q", "-D", "feat/x"]);
        sh(&work, &["fetch", "-q", "origin"]);
        work
    }

    #[test]
    fn reads_a_file_on_each_branch_without_switching() {
        let work = repo("read-on");
        let p = Project::load(&work).unwrap();
        // feat/local only here, with another engine; feat/x only on the server.
        sh(&work, &["switch", "-q", "-c", "feat/local"]);
        std::fs::write(
            work.join("Game.uproject"),
            br#"{"EngineAssociation":"5.7"}"#,
        )
        .unwrap();
        sh(&work, &["commit", "-qam", "Older engine"]);
        sh(&work, &["switch", "-q", "develop"]);
        let names: Vec<String> = ["develop", "feat/local", "feat/x", "feat/none"]
            .map(String::from)
            .into();
        let got = read_on_branches(&p, Path::new("Game.uproject"), &names);
        assert_eq!(
            got,
            vec![
                Some(r#"{"EngineAssociation":"5.8"}"#.to_string()),
                Some(r#"{"EngineAssociation":"5.7"}"#.to_string()),
                Some(r#"{"EngineAssociation":"5.8"}"#.to_string()),
                None,
            ]
        );
        assert_eq!(
            read_on_branches(&p, Path::new("Missing.txt"), &names),
            vec![None; 4]
        );
        let _ = std::fs::remove_dir_all(work.parent().unwrap());
    }

    #[test]
    fn reads_the_answers_of_cat_file_batch() {
        let out = b"abc blob 5\nhello\nrefs/heads/x:My Game.uproject missing\ndef tree 3\nabc\n";
        assert_eq!(
            parse_batch(out),
            vec![Some("hello".to_string()), None, None]
        );
    }

    #[test]
    fn marks_branches_whose_changes_are_on_the_base_branch() {
        let work = repo("merged");
        let log = Log::none();
        let p = Project::load(&work).unwrap();
        let get = |name: &str| {
            branches(&log, &p, false)
                .unwrap()
                .into_iter()
                .find(|b| b.name == name)
                .unwrap()
        };
        let merged = |name: &str| get(name).merged;
        let empty = |name: &str| get(name).empty;
        // feat/x has a commit develop doesn't have.
        assert!(!merged("feat/x"));
        // Squashed into develop on the server, like GitHub's "Squash and merge".
        sh(&work, &["merge", "--squash", "origin/feat/x"]);
        sh(&work, &["commit", "-qm", "Squashed feat/x"]);
        sh(&work, &["push", "-q", "origin", "develop"]);
        sh(&work, &["fetch", "-q", "origin"]);
        assert!(merged("feat/x"));
        assert!(!empty("feat/x"));
        // A commit added after the merge: not merged anymore.
        sh(&work, &["switch", "-q", "-c", "feat/x", "origin/feat/x"]);
        std::fs::write(work.join("More.txt"), b"more\n").unwrap();
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "More"]);
        sh(&work, &["switch", "-q", "develop"]);
        assert!(!merged("feat/x"));
        // A new branch with nothing in it loses nothing either.
        sh(&work, &["branch", "feat/empty"]);
        assert!(merged("feat/empty"));
        // ...and it's told apart from a merged one: it never had commits of its own.
        assert!(empty("feat/empty"));
        // Merged with a merge commit, like GitHub's "Create a merge commit": merged, not empty,
        // although none of its commits is ahead of develop anymore.
        sh(&work, &["switch", "-q", "-c", "feat/y"]);
        std::fs::write(work.join("Y.txt"), b"y\n").unwrap();
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Y"]);
        sh(&work, &["switch", "-q", "develop"]);
        sh(&work, &["merge", "-q", "--no-ff", "-m", "Merge feat/y", "feat/y"]);
        sh(&work, &["push", "-q", "origin", "develop"]);
        sh(&work, &["fetch", "-q", "origin"]);
        assert!(merged("feat/y"));
        assert!(!empty("feat/y"));
        // The branch made from develop before that merge still has nothing of its own.
        assert!(empty("feat/empty"));
        // Deleting asks about commits only when their changes aren't on develop. GitHub's
        // "Rebase and merge" puts them there as copies: nothing to confirm then.
        sh(&work, &["switch", "-q", "-c", "feat/r"]);
        std::fs::write(work.join("R.txt"), b"r\n").unwrap();
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "R"]);
        sh(&work, &["push", "-q", "-u", "origin", "feat/r"]);
        std::fs::write(work.join("R2.txt"), b"r2\n").unwrap();
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "R2"]);
        sh(&work, &["switch", "-q", "develop"]);
        let asks = || {
            let c = delete_check(&p, "feat/r").unwrap();
            (c.unpushed, c.server_only)
        };
        // R2 is only here; R is also on the server's feat/r.
        assert_eq!(asks(), (1, 0));
        sh(&work, &["branch", "-q", "-D", "feat/r"]);
        sh(&work, &["fetch", "-q", "origin"]);
        assert_eq!(asks(), (0, 1));
        sh(&work, &["switch", "-q", "-c", "feat/r", "origin/feat/r"]);
        std::fs::write(work.join("R2.txt"), b"r2\n").unwrap();
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "R2"]);
        sh(&work, &["switch", "-q", "develop"]);
        sh(&work, &["cherry-pick", "feat/r~1", "feat/r"]);
        sh(&work, &["push", "-q", "origin", "develop"]);
        sh(&work, &["fetch", "-q", "origin"]);
        assert_eq!(asks(), (0, 0));
        sh(&work, &["branch", "-q", "-D", "feat/r"]);
        assert_eq!(asks(), (0, 0));
        let _ = std::fs::remove_dir_all(work.parent().unwrap());
    }

    /// Windows doesn't delete a folder a program runs in. Its files go, and that counts.
    #[cfg(windows)]
    #[test]
    fn removes_a_folder_a_program_still_runs_in() {
        let work = repo("held");
        let log = Log::none();
        let p = Project::load(&work).unwrap();
        let top = work.parent().unwrap().join("work-Worktrees/h");
        let root = add_folder(&log, &p, "feat/h", &top, Some("develop")).unwrap();
        let mut runs_there = std::process::Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .current_dir(&top)
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let removed = remove_folder(&log, &p, &root, false);
        let left = (top.exists(), has_files(&top), folders(&p).len());
        runs_there.kill().unwrap();
        runs_there.wait().unwrap();
        removed.unwrap();
        assert_eq!(left, (true, false, 1));
        let _ = std::fs::remove_dir_all(work.parent().unwrap());
    }

    #[test]
    fn removes_a_folder_with_a_nested_repository() {
        let work = repo("nested");
        let log = Log::none();
        let p = Project::load(&work).unwrap();
        let base = work.parent().unwrap();
        // Git only clones from a local path when told it may.
        let file = ["-c", "protocol.file.allow=always"];
        let me = ["-c", "user.name=Me", "-c", "user.email=me@example.com"];
        fn with<'a>(pre: &[&'a str], rest: &[&'a str]) -> Vec<&'a str> {
            [pre, rest].concat()
        }

        // The project gets a nested repository Sub, with its own server.
        let sub_origin = base.join("sub.git");
        let sub_url = sub_origin.to_str().unwrap();
        sh(base, &["init", "-q", "--bare", "-b", "main", sub_url]);
        sh(base, &["clone", "-q", sub_url, "sub-work"]);
        let sub_work = base.join("sub-work");
        std::fs::write(sub_work.join("S.txt"), b"s\n").unwrap();
        sh(&sub_work, &["add", "-A"]);
        sh(&sub_work, &with(&me, &["commit", "-qm", "S"]));
        sh(&sub_work, &["push", "-q", "origin", "HEAD:main"]);
        let mut add = with(&file, &["submodule", "add", "-q"]);
        add.extend([sub_url, "Sub"]);
        sh(&work, &add);
        sh(&work, &["commit", "-qm", "Add Sub"]);
        sh(&work, &["push", "-q", "origin", "develop"]);

        let top = base.join("work-Worktrees/n");
        let init = with(&file, &["submodule", "update", "-q", "--init"]);
        let root = add_folder(&log, &p, "feat/n", &top, Some("develop")).unwrap();
        sh(&top, &init);
        assert!(top.join("Sub/S.txt").is_file());

        // Clean: it goes without being forced, which Git alone refuses.
        remove_folder(&log, &p, &root, false).unwrap();
        assert!(!top.exists());
        assert!(ref_exists(&p, "refs/heads/feat/n"), "the branch stays");
        assert_eq!(folders(&p).len(), 1);

        // A commit in the nested repository that's on no server: never, not even forced.
        let root = add_folder(&log, &p, "feat/n", &top, None).unwrap();
        sh(&top, &init);
        let sub = top.join("Sub");
        std::fs::write(sub.join("New.txt"), b"new\n").unwrap();
        sh(&sub, &["add", "-A"]);
        sh(&sub, &with(&me, &["commit", "-qm", "New"]));
        for force in [false, true] {
            let err = remove_folder(&log, &p, &root, force).unwrap_err();
            assert!(err.contains("Sub") && err.contains("nowhere else"), "{err}");
        }
        assert!(top.exists());

        // Renaming keeps the nested repository working, also with its unpushed commit, and
        // also when the folder goes somewhere deeper.
        let mut root = root;
        let mut top = top;
        for to in [top.with_file_name("m"), base.join("deeper/down/m")] {
            root = move_folder(&log, &p, &root, &to).unwrap();
            assert!(!top.exists() && to.join("Sub/New.txt").is_file());
            top = to;
            let sub = top.join("Sub");
            assert_eq!(sh(&sub, &["log", "-1", "--format=%s"]).trim(), "New");
            assert_eq!(sh(&sub, &["status", "--porcelain"]).trim(), "");
            let sub_top = native_path(&sh(&sub, &["rev-parse", "--show-toplevel"]));
            assert!(same_dir(&sub_top, &sub), "{sub_top:?}");
            // Only Sub's new commit shows in the folder.
            assert_eq!(sh(&top, &["status", "--porcelain"]).trim(), "M Sub");
            let moved = Project::load(&root).unwrap();
            assert_eq!(moved.current_branch().as_deref(), Some("feat/n"));
        }
        assert_eq!(folders(&p).len(), 2);
        let sub = top.join("Sub");

        // Pushed: the folder now differs from its commit, so it needs the confirmation.
        sh(&sub, &["push", "-q", "origin", "HEAD:main"]);
        assert!(
            remove_folder(&log, &p, &root, false)
                .unwrap_err()
                .contains("uncommitted")
        );
        remove_folder(&log, &p, &root, true).unwrap();
        assert!(!top.exists());
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn lists_switches_and_makes_branches_and_folders() {
        let work = repo("flow");
        let log = Log::none();
        let p = Project::load(&work).unwrap();
        assert!(crate::settings::same_path(
            &main_folder(&work).unwrap(),
            &work
        ));

        let list = branches(&log, &p, false).unwrap();
        let x = list.iter().find(|b| b.name == "feat/x").unwrap();
        assert!(!x.local && x.on_server && x.ahead == 1, "{x:?}");

        // A server branch: switching makes it here.
        switch_branch(&log, &p, "feat/x", None).unwrap();
        assert_eq!(p.current_branch().as_deref(), Some("feat/x"));

        // Uncommitted changes need a stash name; they go to a stash with it.
        std::fs::write(work.join("X.txt"), b"changed\n").unwrap();
        assert!(
            switch_branch(&log, &p, "develop", None)
                .unwrap_err()
                .contains("uncommitted")
        );
        switch_branch(&log, &p, "develop", Some("feat/x")).unwrap();
        assert!(sh(&work, &["stash", "list"]).contains("feat/x"));

        // A new branch here, and one in a new folder.
        create_branch(&log, &p, "feat/y", "develop").unwrap();
        assert_eq!(p.current_branch().as_deref(), Some("feat/y"));
        let top = work.parent().unwrap().join("work-Worktrees/z");
        let root = add_folder(&log, &p, "feat/z", &top, Some("develop")).unwrap();
        let z = Project::load(&root).unwrap();
        assert_eq!(z.current_branch().as_deref(), Some("feat/z"));
        let full = |x: &Path| std::fs::canonicalize(x).unwrap();
        assert_eq!(full(&main_folder(&root).unwrap()), full(&work));

        let all = folders(&p);
        assert_eq!(all.len(), 2);
        assert!(all[0].main && all[1].branch.as_deref() == Some("feat/z"));

        // Open elsewhere: not switchable here, not deletable until the folder goes.
        assert!(
            switch_branch(&log, &p, "feat/z", None)
                .unwrap_err()
                .contains("another folder")
        );
        assert!(
            delete_branch(&log, &p, "feat/z", false, true, None)
                .unwrap_err()
                .contains("Remove that folder")
        );
        remove_folder(&log, &p, &root, false).unwrap();
        assert!(!top.exists());
        assert!(ref_exists(&p, "refs/heads/feat/z"), "the branch stays");
        assert!(
            remove_folder(&log, &p, &work, true)
                .unwrap_err()
                .contains("main folder")
        );

        // Deleting: commits only here need a confirmation, and a copy is kept.
        let check = delete_check(&p, "feat/z").unwrap();
        assert_eq!(
            (check.local, check.on_server, check.unpushed),
            (true, false, 0)
        );
        sh(&work, &["switch", "-q", "feat/z"]);
        std::fs::write(work.join("Z.txt"), b"z\n").unwrap();
        sh(&work, &["add", "-A"]);
        sh(&work, &["commit", "-qm", "Z"]);
        sh(&work, &["switch", "-q", "develop"]);
        assert!(
            delete_branch(&log, &p, "feat/z", false, false, None)
                .unwrap_err()
                .contains("nowhere else")
        );
        delete_branch(&log, &p, "feat/z", false, true, None).unwrap();
        assert!(!ref_exists(&p, "refs/heads/feat/z"));
        assert!(sh(&work, &["for-each-ref", DELETED]).contains("/feat/z"));

        // On the server too, only if it didn't change since.
        let sha = sh(&work, &["rev-parse", "origin/feat/x"]);
        assert!(
            delete_branch(&log, &p, "feat/x", true, false, Some("0000000"))
                .unwrap_err()
                .contains("changed")
        );
        delete_branch(&log, &p, "feat/x", true, false, Some(sha.trim())).unwrap();
        assert!(sh(&work, &["ls-remote", "origin", "refs/heads/feat/x"]).is_empty());
        assert!(delete_branch(&log, &p, "develop", false, true, None).is_err());

        // Deleted branches are listed, newest first, and come back under their name.
        let gone = deleted_branches(&p);
        assert_eq!(gone[0].name, "feat/x", "{gone:?}");
        assert!(gone.iter().any(|d| d.name == "feat/z"));
        let z = gone.iter().find(|d| d.name == "feat/z").unwrap().id.clone();
        assert_eq!(restore_branch(&log, &p, &z).unwrap(), "feat/z");
        assert!(ref_exists(&p, "refs/heads/feat/z"));
        assert!(!deleted_branches(&p).iter().any(|d| d.id == z));

        // Renaming a branch, also one open in another folder; never the base branch.
        assert!(rename_branch(&log, &p, "develop", "dev").is_err());
        assert!(
            rename_branch(&log, &p, "feat/y", "feat/z")
                .unwrap_err()
                .contains("already")
        );
        assert!(!rename_branch(&log, &p, "feat/y", "feat/why").unwrap());
        assert!(ref_exists(&p, "refs/heads/feat/why") && !ref_exists(&p, "refs/heads/feat/y"));
        let root = add_folder(&log, &p, "feat/z", &top, None).unwrap();
        rename_branch(&log, &p, "feat/z", "feat/zed").unwrap();
        let there = Project::load(&root).unwrap();
        assert_eq!(there.current_branch().as_deref(), Some("feat/zed"));

        // Renaming a folder keeps its branch; never the main folder.
        let moved = move_folder(&log, &p, &root, &top.with_file_name("zed")).unwrap();
        assert!(!top.exists() && moved.is_dir());
        let moved_project = Project::load(&moved).unwrap();
        assert_eq!(moved_project.current_branch().as_deref(), Some("feat/zed"));
        assert!(
            move_folder(&log, &p, &work, &top)
                .unwrap_err()
                .contains("main folder")
        );
        let _ = std::fs::remove_dir_all(work.parent().unwrap());
    }
}
