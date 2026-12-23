//! Version control, as the core sees it: which branch you're on, what changed, what's new on
//! the server, and updating. Every core feature reaches the repository through [`Vcs`], so the
//! safety rules live in one place and another system can be added next to Git later. Git is
//! the only one today ([`git`]).
//!
//! Words here are the ones the hub shows: branch, changes, history, update. Git's own terms stay
//! inside `git.rs`.

#[cfg(test)]
pub mod fake;
pub mod git;
pub mod git_branches;
pub mod git_lfs;
pub mod git_versions;

use crate::config::{PushPolicy, UpdateStrategy};
use crate::log::Log;
use crate::project::Project;
use serde::Serialize;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

pub use git::Hooks;

/// What the core asks of a version control system. Methods take the project they act on, so one
/// implementation serves every project.
pub trait Vcs: Sync + std::fmt::Debug {
    /// The programs this needs on the computer, for the Setup screen.
    fn requirements(&self) -> Vec<Requirement>;
    /// Whether the project is under this version control at all.
    fn manages(&self, p: &Project) -> bool;

    // ---------- Reading ----------

    /// The branch the project's folder is on: "HEAD" when it's on no branch (a detached commit).
    fn current_branch(&self, p: &Project) -> Option<String>;
    /// The team's main branch, like "develop".
    fn base_branch(&self, p: &Project) -> String;
    /// The commit the folder is on.
    fn head(&self, p: &Project) -> Option<Head>;
    /// The name this person commits under.
    fn user_name(&self, p: &Project) -> Option<String>;
    /// The server's address, as configured.
    fn remote_url(&self, p: &Project) -> Option<String>;
    /// The top folder of the repository, which may be above the project's folder.
    fn top_level(&self, p: &Project) -> Option<PathBuf>;
    /// Whether anything under `rel` (relative to the project's folder, forward slashes) is in
    /// the repository; `nested` also looks inside nested repositories. None when it can't tell.
    fn tracked(&self, p: &Project, rel: &str, nested: bool) -> Option<bool>;
    /// The branch, changed files, your commits and what's new on the server. With `fetch`,
    /// downloads what's new first (never changing your branches or files).
    fn status(&self, p: &Project, fetch: bool) -> Result<RepoStatus, String>;
    /// Files someone else has locked, relative to the repository. None when they can't be read.
    fn locked_by_others(&self, p: &Project) -> Option<BTreeSet<String>>;
    /// Why the repository can't be changed right now (an unfinished operation, a lock file).
    fn busy(&self, p: &Project) -> Option<String>;

    // ---------- Updating ----------

    /// What an update would bring in, after downloading the latest.
    fn check_updates(&self, log: &Log, p: &Project) -> Result<UpdateInfo, String>;
    /// The same, but without downloading while something else runs.
    fn check_updates_if_idle(&self, log: &Log, p: &Project) -> Result<UpdateInfo, String>;
    fn apply_update(&self, log: &Log, p: &Project, push: bool) -> Result<UpdateResult, String>;
    /// How the server's version of `branch` (at `server`) and the one here relate, when one is a
    /// rebased version of the other and it's clear which is newer.
    fn other_version(&self, p: &Project, branch: &str, server: &str) -> Option<OtherVersion>;
    /// Moves this computer to the server's newer version of the branch, if the server still has
    /// `expected`. Commits that were never pushed go on top.
    fn take_server_version(
        &self,
        log: &Log,
        p: &Project,
        expected: &str,
    ) -> Result<UpdateResult, String>;
    /// Commits on `branch` on the server (at `server`) that an update would overwrite.
    fn foreign_server_commits(
        &self,
        log: &Log,
        p: &Project,
        branch: &str,
        server: &str,
    ) -> Result<usize, String>;
    /// Brings nested repositories to what the project expects. Returns warnings.
    fn update_nested(&self, log: &Log, p: &Project) -> Vec<String>;

    // ---------- Setup ----------

    /// Gets the repository ready before launching. The project's hooks are used unless the person
    /// turned them off (`use_hooks` is `Some(false)`). `hub_set` is the hooks setting the hub made
    /// before. Returns the one it made.
    fn prepare(
        &self,
        log: &Log,
        p: &Project,
        use_hooks: Option<bool>,
        hub_set: Option<&str>,
    ) -> Result<Option<String>, String>;
    /// The project's hooks folder and how the repository is set up for it, if it names one.
    fn hooks(&self, p: &Project) -> Option<Hooks>;
    fn use_hooks(&self, log: &Log, p: &Project, hooks: &Hooks) -> Result<(), String>;
    fn stop_using_hooks(&self, log: &Log, p: &Project) -> Result<(), String>;

    // ---------- Branches and folders ----------

    /// The project's folder in the repository's main folder, for the one at `root`. None when
    /// `root` isn't in a repository this knows.
    fn main_folder(&self, root: &Path) -> Option<PathBuf>;
    /// Every folder with this project in it, the main one first.
    fn folders(&self, p: &Project) -> Vec<Folder>;
    /// How many uncommitted changes the folder at `root` has.
    fn changed_count(&self, root: &Path) -> usize;
    /// Every branch here and on the server, newest first. `fetch`: ask the server first.
    fn branches(&self, log: &Log, p: &Project, fetch: bool) -> Result<Vec<Branch>, String>;
    /// The text of `file` (a path in the project's folder, like "Game.uproject") at the newest
    /// commit of each of `branches`, this computer's copy before the server's. None where a branch
    /// doesn't have it.
    fn read_on_branches(
        &self,
        p: &Project,
        file: &Path,
        branches: &[String],
    ) -> Vec<Option<String>>;
    /// The text of `file` (a path in the project's folder) as the base branch has it on the
    /// server, for a folder that hasn't changed the file itself: the team's version of today, where
    /// the folder still has the one it was made with. None when the folder changed the file, and
    /// when the base branch doesn't have it.
    fn team_version(&self, _p: &Project, _file: &Path) -> Option<String> {
        None
    }
    /// Switches this folder to `name`. Uncommitted changes go to a stash called `stash` first;
    /// without a name they block the switch.
    fn switch_branch(
        &self,
        log: &Log,
        p: &Project,
        name: &str,
        stash: Option<&str>,
    ) -> Result<(), String>;
    /// Makes `name` from `from` and switches this folder to it; uncommitted changes come along.
    fn create_branch(&self, log: &Log, p: &Project, name: &str, from: &str) -> Result<(), String>;
    /// Opens `branch` in a new folder at `top` (made from `new_from` when given). Returns the
    /// project's folder in it.
    fn add_folder(
        &self,
        log: &Log,
        p: &Project,
        branch: &str,
        top: &Path,
        new_from: Option<&str>,
    ) -> Result<PathBuf, String>;
    /// Removes the folder whose project is at `root`. `force`: its uncommitted changes may go.
    fn remove_folder(&self, log: &Log, p: &Project, root: &Path, force: bool)
    -> Result<(), String>;
    /// What deleting `name` would lose or touch.
    fn delete_check(&self, p: &Project, name: &str) -> Result<DeleteCheck, String>;
    fn delete_branch(
        &self,
        log: &Log,
        p: &Project,
        name: &str,
        server: bool,
        allow_loss: bool,
        expect_server: Option<&str>,
    ) -> Result<(), String>;
    /// Renames the local branch `old` to `new`, also when another folder has it open. Returns
    /// whether the old name is still on the server.
    fn rename_branch(&self, log: &Log, p: &Project, old: &str, new: &str) -> Result<bool, String>;
    /// Renames or moves the folder whose project is at `root` to `new_top`. Returns where the
    /// project is in it now.
    fn move_folder(
        &self,
        log: &Log,
        p: &Project,
        root: &Path,
        new_top: &Path,
    ) -> Result<PathBuf, String>;
    /// Copies kept of deleted branches, newest first.
    fn deleted_branches(&self, p: &Project) -> Vec<DeletedBranch>;
    /// Brings a deleted branch back. Returns its name, which may differ when the old is taken.
    fn restore_branch(&self, log: &Log, p: &Project, id: &str) -> Result<String, String>;

    // ---------- Disk space ----------

    /// The downloaded copies of large files (art, audio) kept for the history, and how much of
    /// that is old versions. None when this keeps no such copies.
    fn stored_files(&self, p: &Project) -> Result<Option<StoredFiles>, String>;
    /// Deletes old versions the server confirms it has. Keeps what any folder has checked out,
    /// recent branches and commits, and anything not pushed.
    fn delete_old_versions(&self, log: &Log, p: &Project) -> Result<Freed, String>;
}

/// The version control a project folder uses. Git is the only one so far.
pub fn detect(_root: &Path) -> &'static dyn Vcs {
    &git::GIT
}

/// Downloaded copies of large files, in bytes: all of them, and the old versions among them.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct StoredFiles {
    pub total: u64,
    pub old: u64,
}

/// What deleting old versions freed, and how many the server couldn't confirm, which stayed.
#[derive(Clone, Debug, PartialEq)]
pub struct Freed {
    pub bytes: u64,
    pub unconfirmed: usize,
}

/// "11.2 GB", "340 MB" or "12 KB".
pub fn size(bytes: u64) -> String {
    let b = bytes as f64;
    if b >= 1e9 {
        format!("{:.1} GB", b / 1e9)
    } else if b >= 1e6 {
        format!("{:.0} MB", b / 1e6)
    } else {
        format!("{:.0} KB", (b / 1e3).max(1.0))
    }
}

/// A program the version control needs, for the Setup screen.
pub struct Requirement {
    pub id: &'static str,
    pub title: &'static str,
    pub installed: bool,
    /// Why it's needed, shown when it's missing.
    pub why: &'static str,
    pub download: (&'static str, &'static str),
}

/// One copy of the project on disk with a branch open in it (a Git worktree).
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    /// Where the project is in it: the folder with the .uproject.
    pub root: PathBuf,
    /// The top of the copy, which may be above `root`.
    pub top: PathBuf,
    /// None on a detached commit.
    pub branch: Option<String>,
    /// The commit it's on, short.
    pub commit: String,
    pub main: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    pub name: String,
    /// On this computer, and on the server.
    pub local: bool,
    pub on_server: bool,
    /// Commits not on the base branch, and commits on it this one doesn't have.
    pub ahead: usize,
    pub behind: usize,
    /// The newest commit: when (seconds since the epoch), and its summary.
    pub time: i64,
    pub subject: String,
    /// It was on the server and isn't anymore, usually because it was merged there.
    pub gone: bool,
    /// Everything in it is on the base branch already, also when it was squashed or rebased
    /// there: deleting it loses nothing. A commit added after it was merged makes this false.
    pub merged: bool,
    /// It never had commits of its own: its newest commit is one the base branch was on itself
    /// (on its main line, not brought in by a merge). Such a branch is also `merged`. A branch
    /// fast-forwarded into the base branch looks the same; GitHub never merges that way.
    pub empty: bool,
}

/// A deleted branch's kept copy, to bring it back.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeletedBranch {
    pub id: String,
    pub name: String,
    /// When it was deleted, seconds since the epoch.
    pub time: i64,
    pub commit: String,
    pub subject: String,
}

/// What deleting a branch would lose or touch.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeleteCheck {
    pub local: bool,
    pub on_server: bool,
    /// Commits only on this computer: not on the server, not on the base branch.
    pub unpushed: usize,
    /// Commits only on the server, not here and not on the base branch; `others` of them by
    /// someone else.
    pub server_only: usize,
    pub others: usize,
    /// The server's commit now, to delete only that.
    pub server_sha: Option<String>,
    /// The other folder that has it open.
    pub folder: Option<PathBuf>,
}

/// A commit, by its full and short id, with its subject.
#[derive(Clone, Debug, PartialEq)]
pub struct Head {
    pub id: String,
    pub short: String,
    pub subject: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatus {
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
    /// Of `mine`, the ones the server doesn't have yet (all of them when the branch isn't on the
    /// server), by their short hash. Not the old copies of commits the server has rebased.
    pub unpushed: Vec<String>,
    /// How many commits that makes in all, and how many the server's copy of the branch has that
    /// you don't.
    pub unpushed_total: usize,
    pub server_only: usize,
    /// When one of the two is a rebased version of the other: which has the newer one.
    pub newer: Option<Side>,
    pub unsaved_files: usize,
    /// The uncommitted files, for the home screen's list: at most a few hundred.
    pub changed: Vec<ChangedFile>,
    /// Your newest commits on this branch that aren't on the base branch.
    pub mine: Vec<Commit>,
    /// Set when downloading failed, for example without internet.
    pub fetch_error: Option<String>,
}

/// An uncommitted file. `kind` is "M" (changed), "A" (added), "D" (deleted), "R" (renamed) or
/// "U" (new, not in the repository yet). A new folder listed as a whole ends in "/".
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ChangedFile {
    pub kind: String,
    pub path: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Commit {
    pub hash: String,
    pub author: String,
    pub email: String,
    /// How long ago it was committed, like "3 hours ago".
    pub when: String,
    pub subject: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub branch: String,
    pub default_branch: String,
    pub on_default_branch: bool,
    /// The base branch is checked out in another worktree, so its local copy can't be
    /// fast-forwarded: the update brings in the server's copy instead.
    pub base_from_server: bool,
    /// New commits on the default branch that the current branch doesn't have yet.
    pub commits: Vec<Commit>,
    /// Your commits that get rebased onto the default branch.
    pub my_commits: usize,
    pub has_local_changes: bool,
    /// Whether the branch exists on the server, so it can be force-pushed after the rebase.
    pub can_push: bool,
    /// Files you changed locally that the incoming commits change too. Binary assets like
    /// .umap can't be merged, so updating is refused while this isn't empty.
    pub conflicting_files: Vec<String>,
    /// Unreal Editor holds the project's files open, so updating is refused while it runs.
    pub editor_running: bool,
    /// Commits on your branch on the server that you don't have locally. A force push would
    /// delete them, so updating is refused.
    pub server_has_more: usize,
    /// A rebase, merge or cherry-pick that wasn't finished, or a leftover lock file.
    pub repo_busy: Option<String>,
    /// "merge" or "rebase", from the project's settings.
    pub strategy: UpdateStrategy,
    /// "ask", "always" or "never".
    pub push_policy: PushPolicy,
    /// Set when updating isn't safe right now; the UI then offers only skipping.
    pub blocked_reason: Option<String>,
    /// The commit of your branch on the server when this was checked. A force push only
    /// replaces exactly this commit, so a push that lands later is never overwritten.
    pub server_sha: Option<String>,
    /// Set when the server's version of your branch is a rebased version of the one here, or the
    /// other way round. `server_has_more` counts its commits too.
    pub other_version: Option<OtherVersion>,
    /// Why the project's Git settings can't be trusted right now, if they can't.
    #[serde(skip)]
    pub config_problem: Option<String>,
}

/// Which copy of a branch: the one on this computer, or the server's.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Here,
    Server,
}

/// A commit both versions of a branch have, as the server has it.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SharedCommit {
    #[serde(flatten)]
    pub commit: Commit,
    /// Its contents differ between the two, for example because the rebase solved a conflict.
    pub changed: bool,
}

/// Your branch exists in two versions, because it was rebased here or on the server.
/// All lists are newest first.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OtherVersion {
    pub newer: Side,
    /// Who made the newer version. Empty when that isn't known.
    pub by: String,
    pub by_you: bool,
    pub shared: Vec<SharedCommit>,
    /// Commits only the server has. When the version here is newer, replacing the server's would
    /// lose them.
    pub server_only: Vec<Commit>,
    /// Their full ids, in the same order.
    pub server_ids: Vec<String>,
    /// Commits only this computer has that were never pushed. Only when the server's is newer.
    pub here_only: Vec<Commit>,
    /// Commits of the older version that were taken out of the newer one, or squashed there.
    pub left_out: Vec<Commit>,
    /// The commit `here_only` starts after. Only when the server's is newer.
    pub keep_after: String,
    /// Why this computer can't move to the server's version right now.
    pub blocked_reason: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResult {
    /// Where your branch was before, to go back to: `git reset --hard <backup>`.
    pub backup: String,
    pub pushed: bool,
    pub commits: usize,
    /// Things that didn't stop the update but need attention, like a submodule left alone.
    pub warnings: Vec<String>,
}

impl UpdateInfo {
    /// What blocks every kind of update.
    pub fn basic_blocker(&self) -> Option<String> {
        if let Some(problem) = &self.config_problem {
            return Some(problem.clone());
        }
        if self.editor_running {
            return Some("Unreal Editor is open. Save your work and close it first, so it doesn't hold or overwrite the files the update changes.".into());
        }
        if let Some(busy) = &self.repo_busy {
            return Some(busy.clone());
        }
        None
    }

    /// Why updating from the base branch isn't safe right now, if it isn't.
    pub fn blocker(&self) -> Option<String> {
        if let Some(reason) = self.basic_blocker() {
            return Some(reason);
        }
        let rebasing = self.strategy == UpdateStrategy::Rebase;
        match &self.other_version {
            Some(v) if v.newer == Side::Server => {
                return Some(format!(
                    "Your branch '{}' was rebased on the server, and you have the version from before. Update to the new version first.",
                    self.branch
                ));
            }
            Some(v) if rebasing && v.server_only.is_empty() => {
                return Some(format!(
                    "You rebased '{}' outside the hub, and the server still has the version from before. Push yours first, then update.",
                    self.branch
                ));
            }
            Some(v) if rebasing => {
                return Some(format!(
                    "You rebased '{}' outside the hub, and the server has {} commit(s) your version doesn't, probably from a teammate. Get those and push first, then update.",
                    self.branch,
                    v.server_only.len()
                ));
            }
            _ => {}
        }
        // Merging brings those commits in; only a rebase and force push would delete them.
        if self.server_has_more > 0 && rebasing {
            return Some(format!(
                "Your branch '{}' on the server has {} commit(s) you don't have here, probably pushed from another computer or by a teammate. Updating would rebase and force push over them, so it's blocked until those commits are on this computer too.",
                self.branch, self.server_has_more
            ));
        }
        if !self.conflicting_files.is_empty() {
            return Some(format!(
                "You have uncommitted changes to {} file(s) that the team also changed. Unreal files can't be combined automatically, so updating now could lose your work. Commit, stash or discard your changes to these files first:\n\n{}",
                self.conflicting_files.len(),
                self.conflicting_files.join("\n")
            ));
        }
        None
    }
}
