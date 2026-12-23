//! Reading the Unreal project: its .uproject and its `ue-dev-hub.toml`.

use crate::config::{self, Config, Issue};
use crate::vcs::Vcs;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct Project {
    pub root: PathBuf,
    /// The project in the repository's main folder. The same as `root` unless this is a second
    /// copy (a worktree). Personal choices are kept under it, so they follow every copy.
    pub main_root: PathBuf,
    /// The .uproject's name, used for targets and file names.
    pub name: String,
    pub uproject: PathBuf,
    /// "5.8" for hub installs, or a "{GUID}" for registered source builds.
    pub engine_version: String,
    pub config: Config,
    pub config_issues: Vec<Issue>,
    pub has_config: bool,
    pub has_local_config: bool,
    /// Set when the Git settings in the config may be wrong, so updating must wait.
    pub config_git_problem: Option<String>,
    /// How the project is versioned. Tests may swap in a fake.
    pub(crate) vcs: &'static dyn Vcs,
    /// This person's own builds folder (`Prefs::builds_dir`), used instead of the team's.
    pub builds_override: Option<PathBuf>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub root: PathBuf,
    pub name: String,
    pub display_name: String,
    pub engine_version: String,
    pub branch: Option<String>,
    pub base_branch: String,
    pub has_config: bool,
    pub color: Option<String>,
    /// `project.image` as a data: URL, shown instead of the letter tile.
    pub image: Option<String>,
    pub links: Vec<config::Link>,
    pub tools: Vec<String>,
    pub default_widgets: Vec<String>,
    /// The team's sidebar order, used while a person hasn't saved their own.
    pub sidebar_order: Option<Vec<String>>,
    pub checklist_url: Option<String>,
    pub issue_url: Option<String>,
    pub launch_args: String,
    pub launch_presets: Vec<config::LaunchPreset>,
    pub main_level_suffix: String,
    pub lighting_quality: String,
    pub wwise_version: Option<String>,
    pub soundbanks: bool,
    pub zip: bool,
    pub has_dependencies: bool,
    pub upload_configured: bool,
    pub upload_after_packaging: bool,
    /// `upload.build_info`: builds get a `<build>.json`, with an optional note for the team.
    pub build_info: bool,
    /// Each addon's settings from `[addons.<id>]`.
    pub addon_settings: std::collections::BTreeMap<String, serde_json::Value>,
    /// Which copy of the project this is.
    pub folder: FolderInfo,
}

/// Which copy of the project is open: the main folder, or another one (a Git worktree).
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FolderInfo {
    /// The project in the repository's main folder.
    pub main_root: PathBuf,
    pub main: bool,
    /// The copy's folder name, like "level-path-progress".
    pub name: String,
}

/// The .uproject in `root`, if there is one.
pub fn find_uproject(root: &Path) -> Option<PathBuf> {
    std::fs::read_dir(root)
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .find(|p| {
            p.extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("uproject"))
        })
}

/// The engine version a copy of the project asks for, from its files' text: `engine_version` in
/// [project] of the local ue-dev-hub file, else the team's, else the .uproject's EngineAssociation.
/// The same order `Project::load` uses. None when none of them names a version the hub understands.
pub fn engine_version_in(
    local: Option<&str>,
    team: Option<&str>,
    uproject: Option<&str>,
) -> Option<String> {
    let from_config = |text: Option<&str>| {
        let table: toml::Table = text?.parse().ok()?;
        table
            .get("project")?
            .get("engine_version")?
            .as_str()
            .map(str::to_string)
    };
    let association = || {
        serde_json::from_str::<serde_json::Value>(uproject?.trim_start_matches('\u{feff}'))
            .ok()?
            .get("EngineAssociation")?
            .as_str()
            .map(str::to_string)
    };
    [from_config(local), from_config(team), association()]
        .into_iter()
        .flatten()
        .find(|v| config::is_engine_version(v))
}

/// The nearest folder at or above `start` with a .uproject.
pub fn find_root(start: &Path) -> Option<PathBuf> {
    start
        .ancestors()
        .find(|d| find_uproject(d).is_some())
        .map(Path::to_path_buf)
}

impl Project {
    pub fn load(root: &Path) -> Result<Project, String> {
        if !root.is_dir() {
            return Err(format!(
                "The folder {} doesn't exist anymore.",
                root.display()
            ));
        }
        let uproject = find_uproject(root)
            .ok_or("This folder doesn't contain an Unreal project (.uproject file).")?;
        let name = uproject.file_stem().unwrap().to_string_lossy().to_string();
        let vcs = crate::vcs::detect(root);
        let main_root = vcs.main_folder(root).unwrap_or_else(|| root.to_path_buf());
        let loaded = config::load_in(root, &main_root);

        let association = std::fs::read_to_string(&uproject)
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .and_then(|v| v.get("EngineAssociation")?.as_str().map(str::to_string))
            .unwrap_or_default();

        let engine_version = loaded
            .config
            .project
            .engine_version
            .clone()
            .filter(|v| !v.is_empty())
            .or(Some(association).filter(|v| !v.is_empty()))
            .ok_or("The .uproject doesn't say which engine version it uses (EngineAssociation).")?;
        if !config::is_engine_version(&engine_version) {
            return Err(format!(
                "The engine version '{engine_version}' in the .uproject isn't one the hub understands."
            ));
        }

        let mut p = Project {
            root: root.to_path_buf(),
            name,
            uproject,
            engine_version,
            config: loaded.config,
            config_issues: loaded.issues,
            has_config: loaded.has_file,
            has_local_config: loaded.has_local_file,
            config_git_problem: loaded.git_problem,
            vcs,
            main_root,
            builds_override: None,
        };
        if let Err(e) = p.image() {
            p.config_issues.push(config::Issue::warn(e));
        }
        Ok(p)
    }

    /// `project.image` as a data: URL the page can show, None when there's none, or why it
    /// can't be shown.
    pub fn image(&self) -> Result<Option<String>, String> {
        let Some(rel) = self.config.project.image.as_deref() else {
            return Ok(None);
        };
        let path = self.root.join(rel);
        let ext = path
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        let mime = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "svg" => "image/svg+xml",
            "ico" => "image/x-icon",
            _ => {
                return Err(format!(
                    "project.image = '{rel}' isn't a PNG, JPG, WebP, GIF, SVG or ICO file. The letter tile shows instead."
                ));
            }
        };
        let size = std::fs::metadata(&path)
            .map_err(|_| {
                format!(
                    "project.image = '{rel}' isn't in the project. The letter tile shows instead."
                )
            })?
            .len();
        if size > 1 << 20 {
            return Err(format!(
                "project.image = '{rel}' is bigger than 1 MB. Use a smaller picture; the letter tile shows instead."
            ));
        }
        let bytes = std::fs::read(&path)
            .map_err(|e| format!("Couldn't read project.image = '{rel}': {e}"))?;
        use base64::Engine;
        Ok(Some(format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        )))
    }

    pub fn display_name(&self) -> String {
        self.config
            .project
            .display_name
            .clone()
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| self.name.clone())
    }

    /// The version control the project uses.
    pub fn vcs(&self) -> &'static dyn Vcs {
        self.vcs
    }

    /// The branch the project's folder is on ("HEAD" on a detached commit).
    pub fn current_branch(&self) -> Option<String> {
        self.vcs.current_branch(self)
    }

    /// The team's main branch, like "develop".
    /// How this folder updates and pushes. A folder follows what the base branch says now, not
    /// what it said when the folder's branch was made: a branch older than the team's file would
    /// otherwise merge in a project that rebases. A folder that changed the file follows its own.
    pub fn git_settings(&self) -> config::GitSettings {
        self.vcs
            .team_version(self, Path::new(config::FILE_NAME))
            .and_then(|team| config::git_settings_in(&team, &self.root, &self.main_root))
            .unwrap_or_else(|| self.config.git.clone())
    }

    pub fn default_branch(&self) -> String {
        self.vcs.base_branch(self)
    }

    pub fn tools(&self) -> Vec<String> {
        match &self.config.tools.enabled {
            Some(t) => t.clone(),
            None => config::TOOLS.iter().map(|t| t.to_string()).collect(),
        }
    }

    pub fn info(&self) -> ProjectInfo {
        let c = &self.config;
        ProjectInfo {
            root: self.root.clone(),
            name: self.name.clone(),
            display_name: self.display_name(),
            engine_version: self.engine_version.clone(),
            branch: self.current_branch(),
            base_branch: self.default_branch(),
            has_config: self.has_config,
            color: c.project.color.clone(),
            image: self.image().ok().flatten(),
            links: c.links.clone(),
            tools: self.tools(),
            default_widgets: c.home.widgets.clone().unwrap_or_else(|| {
                config::DEFAULT_WIDGETS
                    .iter()
                    .map(|w| w.to_string())
                    .collect()
            }),
            sidebar_order: c.sidebar.order.clone(),
            checklist_url: c.package.checklist_url.clone(),
            issue_url: c.report.issue_url.clone(),
            launch_args: c.test_map.launch_args.clone(),
            launch_presets: c.builds.launch_presets.clone(),
            main_level_suffix: c.test_map.main_level_suffix.clone(),
            lighting_quality: c.package.lighting_quality.clone(),
            wwise_version: c.requirements.wwise.clone(),
            soundbanks: c.package.soundbanks,
            zip: c.package.zip,
            has_dependencies: !c.dependencies.is_empty(),
            upload_configured: c.upload.nextcloud_url.is_some(),
            upload_after_packaging: c.upload.after_packaging,
            build_info: c.upload.build_info,
            folder: FolderInfo {
                main_root: self.main_root.clone(),
                main: crate::settings::same_path(&self.root, &self.main_root),
                name: self
                    .root
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .to_string(),
            },
            addon_settings: c
                .addons
                .settings
                .iter()
                .filter_map(|(id, v)| Some((id.clone(), serde_json::to_value(v).ok()?)))
                .collect(),
        }
    }

    pub fn has_source(&self) -> bool {
        self.root.join("Source").is_dir()
    }

    pub fn logs_dir(&self) -> PathBuf {
        self.root.join("Saved").join("Logs")
    }

    /// Where builds go: this person's own folder if they picked one, else the team's
    /// `package.output_dir` inside the project's main folder, so every copy of the project
    /// shares one list of builds.
    pub fn builds_dir(&self) -> PathBuf {
        self.builds_override
            .clone()
            .unwrap_or_else(|| self.main_root.join(&self.config.package.output_dir))
    }
}

#[cfg(test)]
mod tests {
    use super::engine_version_in;

    #[test]
    fn engine_version_comes_from_the_local_file_then_the_team_file_then_the_uproject() {
        let uproject = Some("\u{feff}{\"EngineAssociation\":\"5.8\"}");
        let team = Some("[project]\nengine_version = \"5.7\"\n");
        let local = Some("[project]\nengine_version = \"{A1B2-C3}\"\n");
        assert_eq!(
            engine_version_in(None, None, uproject).as_deref(),
            Some("5.8")
        );
        assert_eq!(
            engine_version_in(None, team, uproject).as_deref(),
            Some("5.7")
        );
        assert_eq!(
            engine_version_in(local, team, uproject).as_deref(),
            Some("{A1B2-C3}")
        );
        // Versions the hub doesn't understand are skipped, like Project::load does.
        assert_eq!(
            engine_version_in(
                Some("[project]\nengine_version = \"latest\"\n"),
                None,
                uproject
            )
            .as_deref(),
            Some("5.8")
        );
        assert_eq!(engine_version_in(None, Some("not toml ["), None), None);
    }
}
