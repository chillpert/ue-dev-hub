//! A stand-in version control for tests of the core's own logic: answers from fields, runs
//! nothing. Leak one per test (`Box::leak`) and put it in `Project::vcs`.

use super::{
    Branch, DeleteCheck, DeletedBranch, Folder, Head, Hooks, OtherVersion, RepoStatus, Requirement, UpdateInfo,
    UpdateResult, Vcs,
};
use crate::log::Log;
use crate::project::Project;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Default)]
pub struct Fake {
    pub branch: Option<String>,
    pub base: String,
    pub head: Option<Head>,
    pub user: Option<String>,
    pub remote: Option<String>,
    pub top: Option<PathBuf>,
    /// Paths `tracked` says yes to; None makes it unable to tell.
    pub tracked: Option<Vec<String>>,
    pub status: RepoStatus,
    pub locked: Option<BTreeSet<String>>,
}

const NOT_HERE: &str = "The fake version control doesn't do that.";

impl Fake {
    /// A fake for `project`, which keeps it for the rest of the test run.
    pub fn install(self, project: &mut Project) -> &'static Fake {
        let fake: &'static Fake = Box::leak(Box::new(self));
        project.vcs = fake;
        fake
    }
}

impl Vcs for Fake {
    fn requirements(&self) -> Vec<Requirement> {
        vec![]
    }

    fn stored_files(&self, _: &Project) -> Result<Option<super::StoredFiles>, String> {
        Ok(None)
    }

    fn delete_old_versions(&self, _: &Log, _: &Project) -> Result<super::Freed, String> {
        Err(NOT_HERE.into())
    }

    fn manages(&self, _: &Project) -> bool {
        self.tracked.is_some()
    }

    fn current_branch(&self, _: &Project) -> Option<String> {
        self.branch.clone()
    }

    fn base_branch(&self, _: &Project) -> String {
        self.base.clone()
    }

    fn head(&self, _: &Project) -> Option<Head> {
        self.head.clone()
    }

    fn user_name(&self, _: &Project) -> Option<String> {
        self.user.clone()
    }

    fn remote_url(&self, _: &Project) -> Option<String> {
        self.remote.clone()
    }

    fn top_level(&self, _: &Project) -> Option<PathBuf> {
        self.top.clone()
    }

    fn tracked(&self, _: &Project, rel: &str, _: bool) -> Option<bool> {
        let paths = self.tracked.as_ref()?;
        Some(
            paths
                .iter()
                .any(|p| p == rel || p.starts_with(&format!("{rel}/"))),
        )
    }

    fn status(&self, _: &Project, _: bool) -> Result<RepoStatus, String> {
        Ok(self.status.clone())
    }

    fn locked_by_others(&self, _: &Project) -> Option<BTreeSet<String>> {
        self.locked.clone()
    }

    fn busy(&self, _: &Project) -> Option<String> {
        None
    }

    fn check_updates(&self, _: &Log, _: &Project) -> Result<UpdateInfo, String> {
        Err(NOT_HERE.into())
    }

    fn check_updates_if_idle(&self, _: &Log, _: &Project) -> Result<UpdateInfo, String> {
        Err(NOT_HERE.into())
    }

    fn apply_update(&self, _: &Log, _: &Project, _: bool) -> Result<UpdateResult, String> {
        Err(NOT_HERE.into())
    }

    fn other_version(&self, _: &Project, _: &str, _: &str) -> Option<OtherVersion> {
        None
    }

    fn take_server_version(&self, _: &Log, _: &Project, _: &str) -> Result<UpdateResult, String> {
        Err(NOT_HERE.into())
    }

    fn foreign_server_commits(
        &self,
        _: &Log,
        _: &Project,
        _: &str,
        _: &str,
    ) -> Result<usize, String> {
        Err(NOT_HERE.into())
    }

    fn update_nested(&self, _: &Log, _: &Project) -> Vec<String> {
        vec![]
    }

    fn prepare(
        &self,
        _: &Log,
        _: &Project,
        _: Option<bool>,
        _: Option<&str>,
    ) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn hooks(&self, _: &Project) -> Option<Hooks> {
        None
    }

    fn use_hooks(&self, _: &Log, _: &Project, _: &Hooks) -> Result<(), String> {
        Err(NOT_HERE.into())
    }

    fn stop_using_hooks(&self, _: &Log, _: &Project) -> Result<(), String> {
        Err(NOT_HERE.into())
    }

    fn main_folder(&self, _: &Path) -> Option<PathBuf> {
        None
    }

    fn folders(&self, _: &Project) -> Vec<Folder> {
        vec![]
    }

    fn changed_count(&self, _: &Path) -> usize {
        0
    }

    fn branches(&self, _: &Log, _: &Project, _: bool) -> Result<Vec<Branch>, String> {
        Ok(vec![])
    }

    fn read_on_branches(&self, _: &Project, _: &Path, branches: &[String]) -> Vec<Option<String>> {
        vec![None; branches.len()]
    }

    fn switch_branch(&self, _: &Log, _: &Project, _: &str, _: Option<&str>) -> Result<(), String> {
        Err(NOT_HERE.into())
    }

    fn create_branch(&self, _: &Log, _: &Project, _: &str, _: &str) -> Result<(), String> {
        Err(NOT_HERE.into())
    }

    fn add_folder(
        &self,
        _: &Log,
        _: &Project,
        _: &str,
        _: &Path,
        _: Option<&str>,
    ) -> Result<PathBuf, String> {
        Err(NOT_HERE.into())
    }

    fn remove_folder(&self, _: &Log, _: &Project, _: &Path, _: bool) -> Result<(), String> {
        Err(NOT_HERE.into())
    }

    fn delete_check(&self, _: &Project, _: &str) -> Result<DeleteCheck, String> {
        Err(NOT_HERE.into())
    }

    fn delete_branch(
        &self,
        _: &Log,
        _: &Project,
        _: &str,
        _: bool,
        _: bool,
        _: Option<&str>,
    ) -> Result<(), String> {
        Err(NOT_HERE.into())
    }

    fn rename_branch(&self, _: &Log, _: &Project, _: &str, _: &str) -> Result<bool, String> {
        Err(NOT_HERE.into())
    }

    fn move_folder(&self, _: &Log, _: &Project, _: &Path, _: &Path) -> Result<PathBuf, String> {
        Err(NOT_HERE.into())
    }

    fn deleted_branches(&self, _: &Project) -> Vec<DeletedBranch> {
        vec![]
    }

    fn restore_branch(&self, _: &Log, _: &Project, _: &str) -> Result<String, String> {
        Err(NOT_HERE.into())
    }
}

/// The core's features reach the repository only through `Vcs`: with the fake in place, they
/// answer from it and never run Git.
#[cfg(test)]
mod tests {
    use super::*;

    fn project(name: &str) -> (PathBuf, Project) {
        let root =
            std::env::temp_dir().join(format!("ue-dev-hub-fake-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("Game.uproject"),
            br#"{"EngineAssociation":"5.8"}"#,
        )
        .unwrap();
        let p = Project::load(&root).unwrap();
        (root, p)
    }

    fn head() -> Head {
        Head {
            id: "0123456789abcdef".into(),
            short: "0123456".into(),
            subject: "Fix the door".into(),
        }
    }

    #[test]
    fn project_info_report_and_home_come_from_the_version_control() {
        let (root, mut p) = project("info");
        Fake {
            branch: Some("feat/doors".into()),
            base: "develop".into(),
            head: Some(head()),
            user: Some("Ada".into()),
            remote: Some("git@github.com:team/game.git".into()),
            status: RepoStatus {
                branch: "feat/doors".into(),
                ahead: 2,
                ..Default::default()
            },
            ..Default::default()
        }
        .install(&mut p);

        let info = p.info();
        assert_eq!(
            (info.branch.as_deref(), info.base_branch.as_str()),
            (Some("feat/doors"), "develop")
        );

        let c = crate::report::context(&p);
        assert_eq!(
            (
                c.branch.as_str(),
                c.commit.as_str(),
                c.commit_subject.as_str()
            ),
            ("feat/doors", "012345678", "Fix the door")
        );
        assert_eq!(c.reporter, "Ada");
        assert_eq!(
            c.commit_url.as_deref(),
            Some("https://github.com/team/game/commit/0123456789abcdef")
        );

        // The home screen's answer keeps its flat shape for the page.
        let home = serde_json::to_value(crate::home::status(&p, false).unwrap()).unwrap();
        assert_eq!(home["branch"], "feat/doors");
        assert_eq!(home["ahead"], 2);
        assert!(home.get("editorRunning").is_some() && home.get("repo").is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn builds_record_branch_and_commit_and_tracked_builds_are_refused() {
        let (root, mut p) = project("builds");
        let build = root.join("Builds/Game-1-Win64");
        std::fs::create_dir_all(&build).unwrap();
        Fake {
            branch: Some("HEAD".into()),
            head: Some(head()),
            tracked: Some(vec!["Builds/Game-1-Win64/Game.exe".into()]),
            ..Default::default()
        }
        .install(&mut p);

        crate::package::write_build_info(&p, &build, None, false, None, true).unwrap();
        let info = crate::package::read_build_info(&build).unwrap();
        // A detached commit has no branch to record.
        assert_eq!(
            (info.branch, info.commit.as_deref()),
            (None, Some("0123456"))
        );

        assert!(crate::package::refuse_if_tracked(&p, &build).is_err());
        let other = root.join("Builds/Game-2-Win64");
        std::fs::create_dir_all(&other).unwrap();
        assert!(crate::package::refuse_if_tracked(&p, &other).is_ok());
        let _ = std::fs::remove_dir_all(root);
    }
}
