//! What the home screen shows: incoming changes, the state of your branch, and the last compile.

use crate::build;
use crate::proc;
use crate::project::Project;
use crate::report;
use crate::vcs::RepoStatus;
use serde::Serialize;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HomeStatus {
    /// The branch, changes and commits, from the project's version control.
    #[serde(flatten)]
    pub repo: RepoStatus,
    pub last_compile: Option<String>,
    pub last_compile_failed: Option<bool>,
    pub editor_running: bool,
}

/// Reads the state of the repo. With `fetch`, downloads the latest first. That never changes
/// your branches or files.
pub fn status(project: &Project, fetch: bool) -> Result<HomeStatus, String> {
    let repo = project.vcs().status(project, fetch)?;
    let build_log = build::build_log_path(project);
    Ok(HomeStatus {
        repo,
        last_compile: report::friendly_time(&build_log),
        last_compile_failed: report::last_build_failed(&build_log),
        editor_running: proc::editor_running_for(&project.uproject),
    })
}
