//! What the home screen shows: incoming changes, the state of your branch, and the last compile.

use crate::build;
use crate::git::Commit;
use crate::proc;
use crate::project::Project;
use crate::report;
use serde::Serialize;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HomeStatus {
    pub branch: String,
    pub base_branch: String,
    pub on_base_branch: bool,
    /// Your commits that aren't on the base branch.
    pub ahead: usize,
    /// Commits on the base branch that you don't have yet.
    pub incoming: Vec<Commit>,
    /// How many commits there are in all, when there are more than `incoming` lists.
    pub incoming_total: usize,
    /// "upToDate", "ahead", "behind", "diverged" or "notOnServer".
    pub server: String,
    pub unsaved_files: usize,
    /// The uncommitted files, for the home screen's list: at most `CHANGED_LIMIT`.
    pub changed: Vec<ChangedFile>,
    /// Your newest commits on this branch that aren't on the base branch, at most `MINE_LIMIT`.
    pub mine: Vec<Commit>,
    pub last_compile: Option<String>,
    pub last_compile_failed: Option<bool>,
    pub editor_running: bool,
    /// Set when fetching failed, for example without internet.
    pub fetch_error: Option<String>,
}

/// An uncommitted file. `kind` is "M" (changed), "A" (added), "D" (deleted), "R" (renamed) or
/// "U" (new, not added to Git yet). A new folder Git lists as a whole ends in "/".
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ChangedFile {
    pub kind: String,
    pub path: String,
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

fn count(project: &Project, range: &str) -> usize {
    project
        .git(&["rev-list", "--count", range])
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
}

/// Reads the state of the repo. With `fetch`, downloads the latest refs first. Fetching only
/// updates `origin/*`; it never changes your branches or files.
pub fn status(project: &Project, fetch: bool) -> Result<HomeStatus, String> {
    let branch = project
        .current_branch()
        .ok_or("This folder isn't a Git repository.")?;
    let base = project.default_branch();
    let mut fetch_error = None;
    // Never fetch while a step runs: a fetch in the middle of an update or push could move the
    // server refs its safety checks rely on.
    if fetch && crate::jobs::busy_with().is_none() {
        let _fetching = crate::git::FETCH.lock().unwrap_or_else(|e| e.into_inner());
        // Fetching updates refs, which runs the reference-transaction hook; this fetch only
        // happens because the home screen is open, so it runs no hooks.
        let args: Vec<&str> = crate::git::READ_ONLY
            .iter()
            .copied()
            .chain(["fetch", "--quiet", "origin"])
            .collect();
        match proc::run_timeout("git", &args, Some(&project.root), 180) {
            Ok(out) if !out.ok => fetch_error = Some(out.message()),
            Ok(_) => {}
            Err(e) => fetch_error = Some(e),
        }
    }
    // Full ref names, so a local branch that happens to be called "origin/develop" can't stand in.
    let upstream = format!("refs/remotes/origin/{base}");
    let range = format!("HEAD..{upstream}");
    let incoming = Commit::parse_log(
        &project
            .git(&[
                "log",
                Commit::FORMAT,
                "-n",
                &INCOMING_LIMIT.to_string(),
                &range,
            ])
            .unwrap_or_default(),
    );
    let mine = if branch == base {
        Vec::new()
    } else {
        Commit::parse_log(
            &project
                .git(&[
                    "log",
                    Commit::FORMAT,
                    "-n",
                    &MINE_LIMIT.to_string(),
                    &format!("{upstream}..HEAD"),
                ])
                .unwrap_or_default(),
        )
    };
    let incoming_total = if incoming.len() < INCOMING_LIMIT {
        incoming.len()
    } else {
        count(project, &range)
    };

    let remote_ref = format!("refs/remotes/origin/{branch}");
    let server = if project
        .git(&["rev-parse", "--verify", "--quiet", &remote_ref])
        .is_none()
    {
        "notOnServer"
    } else {
        let mine = count(project, &format!("{remote_ref}..HEAD"));
        let theirs = count(project, &format!("HEAD..{remote_ref}"));
        match (mine, theirs) {
            (0, 0) => "upToDate",
            (_, 0) => "ahead",
            (0, _) => "behind",
            _ => "diverged",
        }
    };

    let build_log = build::build_log_path(project);
    let changed_all = project
        .git(&[
            "--no-optional-locks",
            "-c",
            "core.quotepath=off",
            "status",
            "--porcelain",
        ])
        .map(|s| parse_changed(&s))
        .unwrap_or_default();
    let unsaved_files = changed_all.len();
    let changed: Vec<ChangedFile> = changed_all.into_iter().take(CHANGED_LIMIT).collect();

    Ok(HomeStatus {
        on_base_branch: branch == base,
        ahead: if branch == base {
            0
        } else {
            count(project, &format!("{upstream}..HEAD"))
        },
        branch,
        base_branch: base,
        incoming,
        incoming_total,
        server: server.into(),
        unsaved_files,
        changed,
        mine,
        last_compile: report::friendly_time(&build_log),
        last_compile_failed: report::last_build_failed(&build_log),
        editor_running: proc::editor_running_for(&project.uproject),
        fetch_error,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_changed_files_even_when_trimmed() {
        let files = super::parse_changed(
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
}
