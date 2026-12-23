//! Packaging the game: compile the editor, optionally generate soundbanks and bake lighting,
//! cook and package, then zip.

use crate::build;
use crate::engine::{self, Engine};
use crate::jobs::{self, Job, Snapshot};
use crate::lighting;
use crate::log::Log;
use crate::proc;
use crate::project::Project;
use crate::wwise;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::AppHandle;

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    /// A release build for players, instead of an internal test build.
    pub for_players: bool,
    /// Long package names of the maps to bake. Empty skips the bake.
    pub bake_maps: Vec<String>,
    pub quality: String,
    pub soundbanks: bool,
    pub zip: bool,
    /// Upload the zip to the team's Nextcloud when done. Needs `zip`.
    #[serde(default)]
    pub upload: bool,
    /// "Development", "Test" or "Shipping" (the default). Builds for players are always Shipping.
    #[serde(default)]
    pub build_type: Option<String>,
    /// A note for the team, kept in the build's `<build>.json` when `upload.build_info` is on.
    #[serde(default)]
    pub note: Option<String>,
    /// The `package.commandlets` to run, by name. Names the config doesn't list are ignored.
    #[serde(default)]
    pub commandlets: Vec<String>,
}

impl Options {
    /// The configuration to build: the one asked for, Shipping for players and by default.
    pub fn build_type(&self) -> &str {
        if self.for_players {
            "Shipping"
        } else {
            self.build_type.as_deref().unwrap_or("Shipping")
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BuildEntry {
    pub name: String,
    pub path: PathBuf,
    /// Seconds since the epoch.
    pub modified: i64,
    pub zip: Option<PathBuf>,
    /// The game to start, if the build has one.
    pub exe: Option<PathBuf>,
    /// Internal builds are named InternalOnly-...
    pub for_players: bool,
    /// "Development", "Test" or "Shipping", when the game's files say which.
    pub build_type: Option<&'static str>,
    /// The note in the build's `<build>.json`, if it has one.
    pub note: Option<String>,
    /// The branch and commit it was made from, from `<build>.json`.
    pub branch: Option<String>,
    pub commit: Option<String>,
    /// When it was packaged (RFC 3339), from `<build>.json`.
    pub created_at: Option<String>,
    /// When it was downloaded from Nextcloud (seconds since the epoch), for builds that were.
    pub downloaded_at: Option<i64>,
    /// When Play last started it (seconds since the epoch).
    pub played_at: Option<i64>,
    /// When its folder was made here (seconds since the epoch): unpacked or packaged.
    pub folder_created: Option<i64>,
    /// When the game in it was last written (seconds since the epoch). Unzipping keeps file
    /// times, so this is close to when it was packaged.
    pub exe_modified: Option<i64>,
}

fn epoch(t: std::io::Result<std::time::SystemTime>) -> Option<i64> {
    t.ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs() as i64)
}

/// Marked a build folder as downloaded, with when, before the hub kept that in its settings.
pub const DOWNLOADED_MARK: &str = ".ue-dev-hub-downloaded";

/// Deletes a build folder from the builds folder: the game, its zip and its `<build>.json`.
/// Never anything outside the builds folder.
pub fn delete_build(project: &Project, path: &Path) -> Result<String, String> {
    let build = builds(project)
        .into_iter()
        .find(|b| crate::settings::same_path(&b.path, path))
        .ok_or("That build isn't in the project's builds folder.")?;
    let name = build.name.clone();
    if name.is_empty()
        || name.starts_with('.')
        || name.contains(['/', '\\', ':'])
        || name.contains("..")
    {
        return Err("That isn't a build folder.".into());
    }
    let dir = project.builds_dir().join(&name);
    if !dir.is_dir()
        || build
            .path
            .parent()
            .map(|p| crate::settings::same_path(p, &project.builds_dir()))
            != Some(true)
    {
        return Err("That build isn't in the project's builds folder.".into());
    }
    std::fs::remove_dir_all(&dir).map_err(|e| {
        // 32: another program has a file open; 5: access denied, also what a running game causes.
        if matches!(e.raw_os_error(), Some(32) | Some(5)) || e.kind() == std::io::ErrorKind::PermissionDenied {
            format!("Couldn't delete {name}: its files are in use. Close the game first, then try again.")
        } else {
            format!("Couldn't delete {name}: {e}")
        }
    })?;
    Ok(name)
}

/// What `<build>.json` says about a build, for scripts that announce or sort builds. Fields can
/// be added in the same schema; a reader ignores the ones it doesn't know.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuildInfo {
    pub schema: u32,
    pub project: String,
    /// The build's name, which is also the zip's and this file's name without the extension.
    pub build: String,
    pub zip: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configuration: Option<String>,
    #[serde(default)]
    pub for_players: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default)]
    pub hub: String,
}

/// A note is one paragraph or a few lines; longer text is cut, so a pasted log can't end up in
/// the team's channel.
const MAX_NOTE: usize = 1000;

fn clean_note(note: Option<&str>) -> Option<String> {
    let note = note?.trim().replace("\r\n", "\n");
    if note.is_empty() {
        return None;
    }
    Some(if note.chars().count() > MAX_NOTE {
        note.chars()
            .take(MAX_NOTE)
            .collect::<String>()
            .trim_end()
            .to_string()
            + "..."
    } else {
        note
    })
}

/// `<build>/<build>.json`, next to the zip.
pub fn build_info_path(build: &Path) -> PathBuf {
    let name = build
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    build.join(format!("{name}.json"))
}

pub fn read_build_info(build: &Path) -> Option<BuildInfo> {
    serde_json::from_str(&std::fs::read_to_string(build_info_path(build)).ok()?).ok()
}

/// Writes the build's `<build>.json`. What's already in it (branch, commit, when it was made)
/// stays: those describe the build, not the moment of writing. `note` replaces the old note.
pub fn write_build_info(
    project: &Project,
    build: &Path,
    configuration: Option<&str>,
    for_players: bool,
    note: Option<&str>,
    fresh: bool,
) -> Result<PathBuf, String> {
    let name = build
        .file_name()
        .ok_or("That isn't a build folder.")?
        .to_string_lossy()
        .to_string();
    let old = if fresh { None } else { read_build_info(build) };
    let vcs = project.vcs();
    let clean = |s: String| Some(s.trim().to_string()).filter(|s| !s.is_empty() && s != "HEAD");
    let info = BuildInfo {
        schema: 1,
        project: project.name.clone(),
        build: name.clone(),
        zip: format!("{name}.zip"),
        platform: Some(engine::platform().to_string()),
        configuration: configuration
            .map(str::to_string)
            .or_else(|| old.as_ref().and_then(|o| o.configuration.clone())),
        for_players,
        // A build made earlier keeps its own branch and commit; only a new one asks.
        branch: if fresh {
            vcs.current_branch(project).and_then(clean)
        } else {
            old.as_ref().and_then(|o| o.branch.clone())
        },
        commit: if fresh {
            vcs.head(project).and_then(|h| clean(h.short))
        } else {
            old.as_ref().and_then(|o| o.commit.clone())
        },
        created_at: old.as_ref().and_then(|o| o.created_at.clone()).or_else(|| {
            Some(chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false))
        }),
        note: clean_note(note),
        hub: env!("CARGO_PKG_VERSION").to_string(),
    };
    let path = build_info_path(build);
    let text = serde_json::to_string_pretty(&info).map_err(|e| e.to_string())?;
    std::fs::write(&path, text + "\n")
        .map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    Ok(path)
}

/// Packaged builds, newest first.
pub fn builds(project: &Project) -> Vec<BuildEntry> {
    let Ok(entries) = std::fs::read_dir(project.builds_dir()) else {
        return vec![];
    };
    let mut builds: Vec<BuildEntry> = entries
        .flatten()
        // Hidden folders aren't builds: downloads in progress wait in .downloads.
        .filter(|e| {
            e.file_type().is_ok_and(|t| t.is_dir())
                && !e.file_name().to_string_lossy().starts_with('.')
        })
        .map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let meta = e.metadata();
            let modified = meta
                .as_ref()
                .ok()
                .and_then(|m| epoch(m.modified()))
                .unwrap_or(0);
            let folder_created = meta.as_ref().ok().and_then(|m| epoch(m.created()));
            let zip = Some(e.path().join(format!("{name}.zip"))).filter(|z| z.is_file());
            let exe = find_exe(project, &e.path());
            let build_type = build_type_of(project, &e.path());
            let info = read_build_info(&e.path()).unwrap_or_default();
            let downloaded_at = std::fs::read_to_string(e.path().join(DOWNLOADED_MARK))
                .ok()
                .and_then(|s| s.trim().parse().ok());
            BuildEntry {
                for_players: !name.starts_with("InternalOnly-"),
                name,
                path: e.path(),
                modified,
                zip,
                build_type,
                note: info.note,
                branch: info.branch,
                commit: info.commit,
                created_at: info.created_at,
                downloaded_at,
                played_at: None,
                folder_created,
                exe_modified: exe
                    .as_ref()
                    .and_then(|x| std::fs::metadata(x).ok())
                    .and_then(|m| epoch(m.modified())),
                exe,
            }
        })
        .collect();
    builds.sort_by_key(|b| std::cmp::Reverse(b.modified));
    builds
}

/// The game in a packaged build: `<build>/<build>/<Project>.exe`, or older layouts.
pub fn find_exe(project: &Project, build: &Path) -> Option<PathBuf> {
    let name = build.file_name()?.to_string_lossy().to_string();
    [
        build.join(&name),
        build.join(platform_folder()),
        build.to_path_buf(),
    ]
    .iter()
    .flat_map(|dir| game_candidates(dir, &project.name, "Shipping", cfg!(windows)))
    .find(|p| p.is_file())
}

/// Which configuration a packaged build is, from the name of its game program.
fn build_type_of(project: &Project, build: &Path) -> Option<&'static str> {
    let name = build.file_name()?.to_string_lossy().to_string();
    let (platform, ext) = if cfg!(windows) {
        ("Win64", ".exe")
    } else {
        ("Linux", "")
    };
    [
        build.join(&name),
        build.join(platform_folder()),
        build.to_path_buf(),
    ]
    .iter()
    .find_map(|dir| {
        let binaries = dir.join(&project.name).join("Binaries").join(platform);
        ["Shipping", "Test"]
            .into_iter()
            .find(|t| {
                binaries
                    .join(format!("{}-{platform}-{t}{ext}", project.name))
                    .is_file()
            })
            .or_else(|| {
                binaries
                    .join(format!("{}{ext}", project.name))
                    .is_file()
                    .then_some("Development")
            })
    })
}

/// Where the game can be in a staged platform folder (`Windows/` or `Linux/`), most likely first.
///
/// UAT puts a starter named after the target next to the game's folder, for every configuration:
/// `<Project>.exe` on Windows, a `<Project>.sh` script on Linux. The real program is in
/// `<Project>/Binaries/<Platform>/`, named `<Project>` for Development and
/// `<Project>-<Platform>-<Configuration>` otherwise.
pub(crate) fn game_candidates(
    dir: &Path,
    project: &str,
    build_type: &str,
    windows: bool,
) -> Vec<PathBuf> {
    let (platform, ext) = if windows {
        ("Win64", ".exe")
    } else {
        ("Linux", "")
    };
    let binary = if build_type == "Development" {
        project.to_string()
    } else {
        format!("{project}-{platform}-{build_type}")
    };
    let real = dir
        .join(project)
        .join("Binaries")
        .join(platform)
        .join(format!("{binary}{ext}"));
    if windows {
        let mut out = vec![];
        if build_type != "Development" {
            out.push(dir.join(format!("{binary}.exe")));
        }
        out.extend([dir.join(format!("{project}.exe")), real]);
        out
    } else {
        vec![dir.join(format!("{project}.sh")), real]
    }
}

/// A command that starts the game at `exe`. Linux starter scripts run through `sh`, so they work
/// even if unzipping lost their executable bit.
pub(crate) fn game_command(exe: &Path) -> std::process::Command {
    if !cfg!(windows) && exe.extension().is_some_and(|e| e == "sh") {
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.arg(exe);
        cmd
    } else {
        std::process::Command::new(exe)
    }
}

/// Starts a packaged build with `args`, like "-trace=default". `build` must be a folder in the
/// project's builds folder.
pub fn run_build(project: &Project, build: &Path, args: &str) -> Result<(), String> {
    let dir = project.builds_dir();
    let inside = build
        .canonicalize()
        .ok()
        .zip(dir.canonicalize().ok())
        .is_some_and(|(b, d)| b.starts_with(&d) && b != d);
    if !inside {
        return Err("That build isn't in the project's builds folder.".into());
    }
    let exe = find_exe(project, build)
        .ok_or("This build has no game to start. It may be unfinished or only zipped.")?;
    refuse_if_tracked(project, build)?;
    let mut cmd = game_command(&exe);
    cmd.args(crate::testmap::split_args(args))
        .current_dir(exe.parent().unwrap());
    proc::spawn_detached(cmd)
}

/// Whether Git has files in `dir`, which then came with the repository instead of being built on
/// this computer. Builds are in the project's main folder, which may be on another branch than the
/// open one, so that folder is asked too.
pub fn tracked(project: &Project, dir: &Path) -> bool {
    if tracked_in(project, dir) {
        return true;
    }
    if crate::settings::same_path(&project.root, &project.main_root) {
        return false;
    }
    let main = Project {
        root: project.main_root.clone(),
        ..project.clone()
    };
    tracked_in(&main, dir)
}

/// Whether Git has files in `dir` in the project's open folder.
fn tracked_in(project: &Project, dir: &Path) -> bool {
    let (Ok(dir), Ok(root)) = (dir.canonicalize(), project.root.canonicalize()) else {
        return false;
    };
    let Ok(rel) = dir.strip_prefix(&root) else {
        return false;
    };
    let rel = rel.to_string_lossy().replace('\\', "/");
    let rel = if rel.is_empty() { ".".to_string() } else { rel };
    project.vcs().tracked(project, &rel, true).unwrap_or(false)
}

/// Builds are only started when they were made here: a repository could commit a "build" with
/// any program in it, to be started by a click on Play.
pub fn refuse_if_tracked(project: &Project, dir: &Path) -> Result<(), String> {
    if tracked(project, dir) {
        return Err("This build is part of the repository, not one made on this computer, so the hub doesn't start it. Open its folder if you trust it.".into());
    }
    Ok(())
}

/// Zips a finished build folder for uploading: the folder inside it with the game.
pub fn zip_build(log: &Log, build: &Path, name: &str) -> Result<PathBuf, String> {
    let inner = [name.to_string(), platform_folder().to_string()]
        .into_iter()
        .find(|n| build.join(n).is_dir())
        .ok_or("This build has no game folder to zip.")?;
    zip(log, build, &inner, name)
}

pub fn start(
    app: &AppHandle,
    project: Project,
    engine: Engine,
    opts: Options,
) -> Result<Snapshot, String> {
    if proc::editor_running_for(&project.uproject) {
        return Err("Unreal Editor is open. Save your work and close it first.".into());
    }
    // Only when Wwise is installed; the Package screen says it's skipped otherwise.
    let soundbanks = opts.soundbanks
        && project.config.requirements.wwise.is_some()
        && wwise::console(&project).is_some();
    let mut steps = vec!["Compile the editor".to_string()];
    let i_sound = soundbanks.then(|| {
        steps.push("Generate Wwise soundbanks".into());
        steps.len() - 1
    });
    let i_light = steps.len();
    steps.push(if opts.bake_maps.is_empty() {
        "Skip lighting".into()
    } else {
        "Bake lighting".into()
    });
    let commandlets = chosen_commandlets(&project, &opts.commandlets);
    let i_commandlets: Vec<usize> = commandlets
        .iter()
        .map(|c| {
            steps.push(c.label().to_string());
            steps.len() - 1
        })
        .collect();
    let i_cook = steps.len();
    steps.push("Cook and package".into());
    let i_zip = opts.zip.then(|| {
        steps.push("Zip it".into());
        steps.len() - 1
    });
    let upload = opts.upload && opts.zip && project.config.upload.nextcloud_url.is_some();
    let i_upload = upload.then(|| {
        steps.push("Upload to Nextcloud".into());
        steps.len() - 1
    });
    let state_dir = tauri::Manager::path(app)
        .app_config_dir()
        .unwrap_or_else(|_| std::env::temp_dir());

    let build_type = opts.build_type().to_string();
    if !crate::testmap::BUILD_TYPES.contains(&build_type.as_str()) {
        return Err(format!("Unknown build configuration {build_type}."));
    }
    if build_type == "Test" && !engine.is_source_build() {
        return Err(
            "Test builds need an engine built from source. Pick Development or Shipping.".into(),
        );
    }
    let subtitle = if opts.for_players {
        "Public build".to_string()
    } else {
        format!("Internal testing build, {build_type}")
    };
    jobs::start(
        app,
        jobs::JobKind::Package,
        "Packaging".into(),
        subtitle,
        steps,
        move |job| {
            let log = &job.log;

            job.running(0, "So the cook matches your C++");
            compile(job, &project, &engine, 0)?;

            if let Some(i) = i_sound {
                job.running(i, "For Windows");
                match wwise::generate(log, &project) {
                    Ok(()) => job.done(i, "Done"),
                    // Old soundbanks are better than no build.
                    Err(e) => {
                        log.info(format!(
                            "{e} Packaging continues with the soundbanks already there."
                        ));
                        job.failed(i, "Failed, using the existing soundbanks");
                    }
                }
            }
            log.check_cancel()?;

            if opts.bake_maps.is_empty() {
                job.skipped(i_light, "Uses the lighting already in the maps");
            } else {
                let n = opts.bake_maps.len();
                job.running(
                    i_light,
                    format!(
                        "{n} map{} at {} quality",
                        if n == 1 { "" } else { "s" },
                        opts.quality
                    ),
                );
                lighting::bake(log, &project, &engine, &opts.bake_maps, &opts.quality)?;
                job.done(
                    i_light,
                    format!("{n} map{} baked", if n == 1 { "" } else { "s" }),
                );
            }

            if !commandlets.is_empty() {
                let maps = maps_in_build(&project);
                for (c, &i) in commandlets.iter().zip(&i_commandlets) {
                    log.check_cancel()?;
                    job.running(i, format!("-run={}", c.run));
                    run_commandlet(job, &project, &engine, c, &maps)?;
                    job.done(i, "Done");
                }
            }
            log.check_cancel()?;

            job.running(
                i_cook,
                if opts.for_players {
                    "Shipping, for distribution".to_string()
                } else {
                    format!("{build_type}, with debug info")
                },
            );
            let (out_dir, folder_name, inner) = cook_and_package(
                job,
                &project,
                &engine,
                opts.for_players,
                &build_type,
                i_cook,
            )?;
            job.set_output(out_dir.clone());
            job.done(i_cook, format!("Saved to {}", out_dir.display()));
            let info = if project.config.upload.build_info {
                match write_build_info(
                    &project,
                    &out_dir,
                    Some(&build_type),
                    opts.for_players,
                    opts.note.as_deref(),
                    true,
                ) {
                    Ok(p) => Some(p),
                    Err(e) => {
                        log.info(format!("{e} The build is fine, it just has no build info."));
                        None
                    }
                }
            } else {
                None
            };

            let mut zipped = None;
            if let Some(i) = i_zip {
                job.running(i, "");
                match zip(log, &out_dir, &inner, &folder_name) {
                    Ok(z) => {
                        job.done(
                            i,
                            format!("{}", z.file_name().unwrap_or_default().to_string_lossy()),
                        );
                        zipped = Some(z);
                    }
                    Err(e) => {
                        job.failed(i, "The build is there, just not zipped");
                        return Err(format!(
                            "{e} The uncompressed build is in {}.",
                            out_dir.display()
                        ));
                    }
                }
            }

            if let (Some(i), Some(z)) = (i_upload, zipped.as_ref()) {
                job.running(i, "");
                if let Some(info) = &info {
                    upload_build_info(log, &project, info, &state_dir);
                }
                match crate::nextcloud::upload(log, &project, z, "", &state_dir) {
                    Ok(up) => job.done(i, up.note()),
                    Err(e) => {
                        job.failed(i, "The build is fine; upload it again from Builds");
                        return Err(format!("The build is ready, but uploading it failed: {e}"));
                    }
                }
            }

            let _ = tauri_plugin_opener::reveal_item_in_dir(&out_dir);
            Ok(if opts.for_players {
                "The build is ready.".into()
            } else {
                "The build is ready. Don't publish it anywhere: it's only for internal testing."
                    .into()
            })
        },
    )
}

/// Uploads `<build>.json` just before the zip, so whatever announces the zip finds it. A failure
/// only costs the note: the zip is uploaded anyway.
pub fn upload_build_info(log: &Log, project: &Project, info: &Path, state_dir: &Path) {
    if let Err(e) = crate::nextcloud::upload(log, project, info, "", state_dir) {
        log.info(format!(
            "Couldn't upload the build info, so the build is announced without it: {e}"
        ));
    }
}

/// Compiles the editor as step `i`. Used by packaging, baking and testing a map.
pub fn compile(job: &Job, project: &Project, engine: &Engine, i: usize) -> Result<(), String> {
    let result = build::build(&job.log, project, engine)?;
    if let Some(p) = &result.log_path {
        job.set_log_path(p.clone());
    }
    if !result.ok {
        job.set_errors(result.errors.clone());
        job.failed(i, "The game code didn't compile");
        return Err(result.hint.unwrap_or_else(|| {
            "The game code didn't compile. Usually someone pushed code that doesn't compile, or something on your computer is missing.".into()
        }));
    }
    job.done(
        i,
        if result.skipped {
            "No C++ code"
        } else {
            "Up to date"
        },
    );
    Ok(())
}

/// The maps the cook takes: the configured list, or every map in the project when there's none,
/// like the cook itself does.
pub fn maps_in_build(project: &Project) -> Vec<String> {
    let listed = crate::maps::maps_to_cook(project);
    if !listed.is_empty() {
        return listed;
    }
    crate::maps::all_umaps(project)
        .iter()
        .filter_map(|f| crate::maps::package_name(f))
        .filter(|m| crate::maps::is_map_name(m))
        .collect()
}

/// The `package.commandlets` named in `names`, in the config's order whatever order they were
/// ticked in. Names the config doesn't list are ignored.
pub fn chosen_commandlets(project: &Project, names: &[String]) -> Vec<crate::config::Commandlet> {
    project
        .config
        .package
        .commandlets
        .iter()
        .filter(|c| names.iter().any(|n| n.eq_ignore_ascii_case(&c.run)))
        .cloned()
        .collect()
}

/// The editor's command line for one commandlet, without the editor itself.
fn commandlet_args(
    project: &Project,
    c: &crate::config::Commandlet,
    maps: &[String],
    log_name: &str,
) -> Vec<String> {
    let mut args = vec![
        project.uproject.to_string_lossy().to_string(),
        format!("-run={}", c.run),
    ];
    if c.maps && !maps.is_empty() {
        args.push(format!("-map={}", maps.join("+")));
    }
    args.extend(c.args.iter().cloned());
    for a in ["-unattended", "-nopause", "-nosplash", "-utf8output"] {
        if !args.iter().any(|x| x.eq_ignore_ascii_case(a)) {
            args.push(a.into());
        }
    }
    args.push(format!("-log={log_name}"));
    args
}

/// Runs one of `package.commandlets` with the editor, without a window.
pub fn run_commandlet(
    job: &Job,
    project: &Project,
    engine: &Engine,
    c: &crate::config::Commandlet,
    maps: &[String],
) -> Result<(), String> {
    if proc::editor_running_for(&project.uproject) {
        return Err(
            "Unreal Editor is open. Close it so the commandlet doesn't fight over the same files."
                .into(),
        );
    }
    let editor = engine.editor_cmd();
    if !editor.is_file() {
        return Err(format!(
            "The editor is missing from the engine install ({}).",
            editor.display()
        ));
    }
    let log_name = format!(
        "{}_{}.log",
        c.run,
        chrono::Local::now().format("%Y%m%d_%H%M%S")
    );
    let log_file = project.logs_dir().join(&log_name);
    job.set_log_path(log_file.clone());
    if c.maps && !maps.is_empty() {
        job.log.info(format!(
            "Running {} on {} ...",
            c.label(),
            maps.iter()
                .map(|m| crate::maps::short_name(m))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    } else {
        job.log.info(format!("Running {} ...", c.label()));
    }
    // Commandlets that save maps skip or refuse read-only ones, and lockable files stay
    // read-only until locked.
    let writable = (c.maps && !maps.is_empty())
        .then(|| crate::lighting::WritableLevels::open_maps(&job.log, project, maps));
    let mut cmd = proc::command(&editor);
    cmd.current_dir(&project.root)
        .args(commandlet_args(project, c, maps, &log_name));
    let run = proc::stream(&job.log, cmd, None, |_| true);
    if let Some(w) = writable {
        w.close(&job.log, project, c.label());
    }
    let (ok, _) = run?;
    if !ok {
        let text = std::fs::read(&log_file)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let errors = commandlet_errors(&text);
        return Err(match errors.as_slice() {
            [] => format!(
                "{} failed, so the build was stopped. The output above and {} say why.",
                c.label(),
                log_file.display()
            ),
            _ => {
                let more = match errors.len() {
                    0..=3 => String::new(),
                    n => format!(" ({} more errors)", n - 3),
                };
                format!(
                    "{} failed, so the build was stopped: {}{more}. The whole log is in {}.",
                    c.label(),
                    errors[..errors.len().min(3)].join(" / "),
                    log_file.display()
                )
            }
        });
    }
    Ok(())
}

/// The errors a commandlet's log lists, without the log category. Read from the editor's
/// "Warning/Error Summary" when there is one, since errors printed during shutdown after it don't
/// make the commandlet fail; otherwise every error line.
fn commandlet_errors(log: &str) -> Vec<String> {
    fn message(line: &str) -> Option<String> {
        let (_, msg) = line.split_once(": Error: ")?;
        let msg = msg.trim().trim_end_matches('.');
        (!msg.is_empty()).then(|| msg.to_string())
    }
    let summary = log
        .lines()
        .skip_while(|l| !l.contains("Warning/Error Summary"))
        .skip(1)
        .take_while(|l| !l.contains("Commandlet->Main return"));
    let mut errors: Vec<String> = summary.filter_map(message).collect();
    if errors.is_empty() {
        errors = log.lines().filter_map(message).collect();
    }
    let mut seen = std::collections::HashSet::new();
    errors.retain(|e| seen.insert(e.clone()));
    errors
}

/// The folder UAT stages a build of this platform into.
pub(crate) fn platform_folder() -> &'static str {
    if cfg!(windows) { "Windows" } else { "Linux" }
}

/// Runs UAT BuildCookRun with the given arguments, streaming its output to `log_file`.
pub fn run_uat(
    job: &Job,
    project: &Project,
    engine: &Engine,
    args: &[String],
    log_file: &Path,
    step: usize,
) -> Result<bool, String> {
    let uat = engine.uat();
    if !uat.is_file() {
        return Err(format!(
            "RunUAT is missing from the engine install ({}).",
            uat.display()
        ));
    }
    job.set_log_path(log_file.to_path_buf());
    // RunUAT compiles through UnrealBuildTool without waiting for its lock, so wait here.
    crate::ubtlock::wait_until_free(&job.log, engine)?;
    let mut cmd = proc::command(&uat);
    cmd.args(args).current_dir(&project.root);
    let phases = [
        ("BUILD COMMAND STARTED", "Compiling the game"),
        ("COOK COMMAND STARTED", "Cooking content"),
        ("STAGE COMMAND STARTED", "Staging files"),
        ("PACKAGE COMMAND STARTED", "Packaging"),
        ("ARCHIVE COMMAND STARTED", "Copying to the output folder"),
    ];
    let (ok, _) = proc::stream(&job.log, cmd, Some(log_file), |line| {
        if let Some((_, label)) = phases.iter().find(|(m, _)| line.contains(m)) {
            job.running(step, *label);
        }
        true
    })?;
    Ok(ok)
}

/// Returns the build's folder, its name, and the name of the folder inside it with the game.
fn cook_and_package(
    job: &Job,
    project: &Project,
    engine: &Engine,
    for_players: bool,
    build_type: &str,
    step: usize,
) -> Result<(PathBuf, String, String), String> {
    let date = chrono::Local::now().format("%y.%m.%d-%H.%M").to_string();
    let platform = engine::platform();
    let mut folder_name = format!("{}-{date}-{platform}", project.name);
    if !for_players {
        folder_name = format!("InternalOnly-{folder_name}");
    }
    // Two builds in the same minute get their own folders.
    let base_name = folder_name.clone();
    let mut n = 2;
    while project.builds_dir().join(&folder_name).exists() {
        folder_name = format!("{base_name}-{n}");
        n += 1;
    }
    let out_dir = project.builds_dir().join(&folder_name);

    let mut args: Vec<String> = [
        "BuildCookRun",
        "-nop4",
        "-utf8output",
        "-nocompileeditor",
        "-skipbuildeditor",
        "-cook",
        "-installed",
        "-stage",
        "-archive",
        "-package",
        "-build",
        "-pak",
        "-iostore",
        "-compressed",
        "-prereqs",
        "-CrashReporter",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    args.push(format!("-clientconfig={build_type}"));
    args.push(format!("-project={}", project.uproject.display()));
    args.push(format!("-target={}", project.name));
    args.push(format!("-platform={platform}"));
    args.push(format!("-archivedirectory={}", out_dir.display()));
    if for_players {
        args.push("-nodebuginfo".into());
        args.push("-distribution".into());
    }

    let log_file = project
        .logs_dir()
        .join(format!("{}_Package.log", project.name));
    if !run_uat(job, project, engine, &args, &log_file, step)? {
        return Err(format!(
            "Packaging failed. The output above and {} say why.",
            log_file.display()
        ));
    }

    // Put the build in a folder named like the zip, with a README describing it.
    let staged = out_dir.join(platform_folder());
    let commit = project
        .vcs()
        .head(project)
        .map(|h| h.short)
        .unwrap_or_default();
    let readme = format!(
        "# {}\n## Build Specifications\n\nDate: {date}<br>\nCommit: {commit}<br>\nPlatform: {platform}<br>\n",
        project.name
    );
    let mut inner = folder_name.clone();
    if staged.is_dir() {
        let _ = std::fs::write(staged.join("README.md"), readme);
        // Antivirus and the search indexer often hold new files for a moment, so retry.
        let target = out_dir.join(&folder_name);
        let mut renamed = false;
        for attempt in 0..10 {
            if std::fs::rename(&staged, &target).is_ok() {
                renamed = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(500 * (attempt + 1)));
        }
        if !renamed {
            // The build is complete either way; only its folder name differs.
            job.log.info(format!(
                "Couldn't rename the {} folder, so the build stays in {}.",
                platform_folder(),
                staged.display()
            ));
            inner = platform_folder().to_string();
        }
    }
    Ok((out_dir, folder_name, inner))
}

/// Zips `<out_dir>/<folder>` to `<out_dir>/<name>.zip`, with the hub's own zipper (archive.rs).
fn zip(log: &Log, out_dir: &Path, folder: &str, name: &str) -> Result<PathBuf, String> {
    // Written under a temporary name, so a cancelled or failed zip never looks finished.
    let archive = out_dir.join(format!("{name}.zip"));
    let partial = out_dir.join(format!("{name}.zip.partial"));
    let _ = std::fs::remove_file(&archive);
    let _ = std::fs::remove_file(&partial);
    log.info("Creating the zip ...");
    let result = crate::archive::zip(
        out_dir,
        &[folder],
        &partial,
        &|p| {
            log.progress(crate::log::Progress {
                percent: Some(p),
                label: "Zipping".into(),
            })
        },
        &|| log.cancelled(),
    );
    let result = result.and_then(|()| {
        std::fs::rename(&partial, &archive).map_err(|e| format!("Couldn't name the zip: {e}"))
    });
    if let Err(e) = result {
        let _ = std::fs::remove_file(&partial);
        if e == crate::jobs::CANCELLED {
            return Err(e);
        }
        log.info(e);
        return Err("Zipping failed.".into());
    }
    Ok(archive)
}

#[cfg(test)]
mod tests {
    #[test]
    fn commandlet_errors_come_from_the_summary() {
        let log = "\
[2026.12.15-22.05.25:594][  0]LogMarFlightNav: Error: Can't save /Game/A: the file is read-only. Lock it in Git LFS first.
[2026.12.15-22.05.25:694][  0]LogInit: Display: Warning/Error Summary (Unique only)
[2026.12.15-22.05.25:694][  0]LogInit: Display: -----------------------------------
[2026.12.15-22.05.25:694][  0]LogInit: Display: LogMarFlightNav: Error: Can't save /Game/A: the file is read-only. Lock it in Git LFS first.
[2026.12.15-22.05.25:694][  0]LogInit: Display: LogConfig: Warning: Found a deprecated ini
[2026.12.15-22.05.25:694][  0]LogInit: Display: Commandlet->Main return this error code: 1
[2026.12.15-22.05.25:694][  0]LogAudiokineticTools: Error: LoadAllTextures: ProjectDatabase not loaded
";
        assert_eq!(
            commandlet_errors(log),
            vec!["Can't save /Game/A: the file is read-only. Lock it in Git LFS first".to_string()]
        );
    }

    #[test]
    fn commandlet_errors_without_a_summary() {
        let log =
            "LogFoo: Error: One.\nLogFoo: Display: fine\nLogBar: Error: Two\nLogFoo: Error: One.\n";
        assert_eq!(
            commandlet_errors(log),
            vec!["One".to_string(), "Two".to_string()]
        );
    }

    use super::*;

    #[test]
    fn knows_where_windows_games_are() {
        let d = Path::new("S/Windows");
        assert_eq!(
            game_candidates(d, "Game", "Development", true),
            vec![d.join("Game.exe"), d.join("Game/Binaries/Win64/Game.exe")]
        );
        assert_eq!(
            game_candidates(d, "Game", "Shipping", true),
            vec![
                d.join("Game-Win64-Shipping.exe"),
                d.join("Game.exe"),
                d.join("Game/Binaries/Win64/Game-Win64-Shipping.exe")
            ]
        );
    }

    #[test]
    fn knows_where_linux_games_are() {
        let d = Path::new("S/Linux");
        assert_eq!(
            game_candidates(d, "Game", "Development", false),
            vec![d.join("Game.sh"), d.join("Game/Binaries/Linux/Game")]
        );
        assert_eq!(
            game_candidates(d, "Game", "Test", false),
            vec![
                d.join("Game.sh"),
                d.join("Game/Binaries/Linux/Game-Linux-Test")
            ]
        );
        assert_eq!(
            game_candidates(d, "Game", "Shipping", false),
            vec![
                d.join("Game.sh"),
                d.join("Game/Binaries/Linux/Game-Linux-Shipping")
            ]
        );
    }

    #[test]
    fn starts_linux_scripts_through_sh() {
        let cmd = game_command(Path::new("/b/Game.sh"));
        if cfg!(windows) {
            assert_eq!(cmd.get_program(), "/b/Game.sh");
        } else {
            assert_eq!(cmd.get_program(), "/bin/sh");
            assert_eq!(cmd.get_args().collect::<Vec<_>>(), vec!["/b/Game.sh"]);
        }
        assert_eq!(game_command(Path::new("/b/Game")).get_program(), "/b/Game");
    }

    #[test]
    fn writes_and_keeps_build_info() {
        let root =
            std::env::temp_dir().join(format!("ue-dev-hub-buildinfo-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("Game.uproject"),
            br#"{"EngineAssociation":"5.8"}"#,
        )
        .unwrap();
        let build = root.join("Builds/Game-26.11.17-23.00-Win64");
        std::fs::create_dir_all(&build).unwrap();
        let p = Project::load(&root).unwrap();

        let path = write_build_info(
            &p,
            &build,
            Some("Shipping"),
            true,
            Some(
                "  For Friday's playtest
New boss arena  ",
            ),
            true,
        )
        .unwrap();
        assert_eq!(path, build.join("Game-26.11.17-23.00-Win64.json"));
        let first = read_build_info(&build).unwrap();
        assert_eq!(
            (first.schema, first.project.as_str(), first.zip.as_str()),
            (1, "Game", "Game-26.11.17-23.00-Win64.zip")
        );
        assert_eq!(
            (first.configuration.as_deref(), first.for_players),
            (Some("Shipping"), true)
        );
        assert_eq!(
            first.note.as_deref(),
            Some(
                "For Friday's playtest
New boss arena"
            )
        );
        assert!(first.created_at.is_some());
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(
            text.contains("\"forPlayers\": true") && text.contains("\"createdAt\""),
            "{text}"
        );

        // Uploading later with another note keeps what describes the build itself.
        write_build_info(&p, &build, None, true, Some(""), false).unwrap();
        let again = read_build_info(&build).unwrap();
        assert_eq!(
            (again.note, again.configuration.as_deref(), again.created_at),
            (None, Some("Shipping"), first.created_at)
        );

        write_build_info(&p, &build, None, true, Some(&"x".repeat(5000)), false).unwrap();
        assert_eq!(
            read_build_info(&build)
                .unwrap()
                .note
                .unwrap()
                .chars()
                .count(),
            MAX_NOTE + 3
        );
        assert_eq!(
            builds(&p)[0].note.as_deref().map(|n| n.len()),
            Some(MAX_NOTE + 3)
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn runs_commandlets_on_the_maps_in_the_build() {
        let root =
            std::env::temp_dir().join(format!("ue-dev-hub-commandlets-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("Content/Maps")).unwrap();
        std::fs::create_dir_all(root.join("Config")).unwrap();
        std::fs::write(
            root.join("Game.uproject"),
            br#"{"EngineAssociation":"5.8"}"#,
        )
        .unwrap();
        for m in ["Arena_P", "Menu", "Scratch"] {
            std::fs::write(root.join(format!("Content/Maps/{m}.umap")), b"").unwrap();
        }
        std::fs::write(
            root.join("ue-dev-hub.toml"),
            r#"
[[package.commandlets]]
run = "BuildLevelPaths"
label = "Build level paths"
args = ["-nosourcecontrol", "-Unattended"]

[[package.commandlets]]
run = "Other"
maps = false
on = false

[[package.commandlets]]
run = "bad name"
"#,
        )
        .unwrap();

        // No MapsToCook: the cook takes every map, and so do the commandlets.
        let p = Project::load(&root).unwrap();
        assert_eq!(p.config.package.commandlets.len(), 2);
        assert_eq!(maps_in_build(&p).len(), 3);

        std::fs::write(
            root.join("Config/DefaultGame.ini"),
            "[/Script/UnrealEd.ProjectPackagingSettings]
+MapsToCook=(FilePath=\"/Game/Maps/Arena_P\")
+MapsToCook=(FilePath=\"/Game/Maps/Menu\")
",
        )
        .unwrap();
        let p = Project::load(&root).unwrap();
        let maps = maps_in_build(&p);
        assert_eq!(maps, ["/Game/Maps/Arena_P", "/Game/Maps/Menu"]);

        let [level, other] = &p.config.package.commandlets[..] else {
            panic!()
        };
        assert_eq!(
            (level.label(), level.on, other.label(), other.on),
            ("Build level paths", true, "Other", false)
        );
        let args = commandlet_args(&p, level, &maps, "x.log");
        assert_eq!(
            args[1..],
            [
                "-run=BuildLevelPaths",
                "-map=/Game/Maps/Arena_P+/Game/Maps/Menu",
                "-nosourcecontrol",
                "-Unattended",
                "-nopause",
                "-nosplash",
                "-utf8output",
                "-log=x.log",
            ]
        );
        assert!(
            !commandlet_args(&p, other, &maps, "x.log")
                .iter()
                .any(|a| a.starts_with("-map="))
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn finds_and_lists_builds() {
        let root = std::env::temp_dir().join(format!("ue-dev-hub-builds-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("Game.uproject"),
            br#"{"EngineAssociation":"5.8"}"#,
        )
        .unwrap();
        let exe = if cfg!(windows) { "Game.exe" } else { "Game.sh" };
        let release = root.join("Builds/Game-26.11.10-21.31-Win64/Game-26.11.10-21.31-Win64");
        std::fs::create_dir_all(&release).unwrap();
        std::fs::write(release.join(exe), b"").unwrap();
        std::fs::create_dir_all(root.join("Builds/InternalOnly-Game-26.11.11-09.00-Win64"))
            .unwrap();

        let p = Project::load(&root).unwrap();
        let list = builds(&p);
        assert_eq!(list.len(), 2);
        let rel = list.iter().find(|b| b.for_players).unwrap();
        assert_eq!(rel.exe.as_deref(), Some(release.join(exe).as_path()));
        let internal = list.iter().find(|b| !b.for_players).unwrap();
        assert!(internal.exe.is_none());
        // The configuration comes from the game program's name.
        assert_eq!((rel.build_type, internal.build_type), (None, None));
        let (platform, ext) = if cfg!(windows) {
            ("Win64", ".exe")
        } else {
            ("Linux", "")
        };
        let binaries = release.join("Game/Binaries").join(platform);
        std::fs::create_dir_all(&binaries).unwrap();
        std::fs::write(binaries.join(format!("Game{ext}")), b"").unwrap();
        assert_eq!(
            build_type_of(&p, release.parent().unwrap()),
            Some("Development")
        );
        std::fs::write(binaries.join(format!("Game-{platform}-Test{ext}")), b"").unwrap();
        assert_eq!(build_type_of(&p, release.parent().unwrap()), Some("Test"));
        // Folders outside the builds folder are refused.
        assert!(run_build(&p, &root, "").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_builds_that_came_with_the_repository() {
        let root = std::env::temp_dir().join(format!("ue-dev-hub-tracked-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("Builds/Committed")).unwrap();
        std::fs::create_dir_all(root.join("Builds/Mine")).unwrap();
        std::fs::write(
            root.join("Game.uproject"),
            br#"{"EngineAssociation":"5.8"}"#,
        )
        .unwrap();
        std::fs::write(root.join("Builds/Committed/Game.exe"), b"x").unwrap();
        std::fs::write(root.join("Builds/Mine/Game.exe"), b"x").unwrap();
        let git =
            |args: &[&str]| assert!(proc::run("git", args, Some(&root)).unwrap().ok, "{args:?}");
        git(&["init", "-q"]);
        git(&["add", "Builds/Committed/Game.exe"]);
        let p = Project::load(&root).unwrap();
        assert!(tracked(&p, &root.join("Builds/Committed")));
        assert!(refuse_if_tracked(&p, &root.join("Builds/Committed")).is_err());
        assert!(!tracked(&p, &root.join("Builds/Mine")));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn every_copy_of_the_project_uses_the_main_folders_builds() {
        let base = std::env::temp_dir().join(format!("ue-dev-hub-shared-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (main, copy) = (base.join("Game"), base.join("Game-copy"));
        std::fs::create_dir_all(main.join("Builds/Mine")).unwrap();
        std::fs::create_dir_all(main.join("Builds/Committed")).unwrap();
        std::fs::write(
            main.join("Game.uproject"),
            br#"{"EngineAssociation":"5.8"}"#,
        )
        .unwrap();
        std::fs::write(main.join("Builds/Mine/Game.exe"), b"x").unwrap();
        std::fs::write(main.join("Builds/Committed/Game.exe"), b"x").unwrap();
        let git =
            |args: &[&str]| assert!(proc::run("git", args, Some(&main)).unwrap().ok, "{args:?}");
        git(&["init", "-q"]);
        git(&["config", "user.name", "Test"]);
        git(&["config", "user.email", "test@example.com"]);
        git(&["add", "Game.uproject"]);
        git(&["commit", "-qm", "Start"]);
        git(&["worktree", "add", "-q", "-b", "copy", "../Game-copy"]);
        // Only the main folder's branch has this one.
        git(&["add", "Builds/Committed/Game.exe"]);

        let p = Project::load(&copy).unwrap();
        assert!(!crate::settings::same_path(&p.root, &p.main_root));
        let mut names: Vec<_> = builds(&p).into_iter().map(|b| b.name).collect();
        names.sort();
        assert_eq!(names, ["Committed", "Mine"]);
        // A committed build is still refused from another copy.
        assert!(refuse_if_tracked(&p, &p.builds_dir().join("Committed")).is_err());
        assert!(refuse_if_tracked(&p, &p.builds_dir().join("Mine")).is_ok());

        // This person's own folder wins in every copy.
        let own = Project {
            builds_override: Some(base.join("Elsewhere")),
            ..p
        };
        assert_eq!(own.builds_dir(), base.join("Elsewhere"));
        let _ = std::fs::remove_dir_all(&base);
    }
}
