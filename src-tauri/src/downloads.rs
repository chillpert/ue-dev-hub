//! Downloading builds from the team's Nextcloud into the builds folder. Any number run at once,
//! each on its own thread. A download goes to `<builds>/.downloads` first and only becomes a
//! build folder once it's unpacked, so a half-finished one never shows up as a build.

use crate::nextcloud;
use crate::project::Project;
use serde::Serialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub name: String,
    /// The zip's size in bytes, 0 until it's known.
    pub size: u64,
    pub got: u64,
    /// "download", "unpack" or "failed".
    pub phase: &'static str,
    /// Bytes per second over the last few seconds.
    pub speed: Option<f64>,
    /// How far unpacking is, 0-100, when the unzip tool says.
    pub unpacked: Option<f32>,
    pub error: Option<String>,
}

struct Entry {
    snap: Snapshot,
    cancel: Arc<AtomicBool>,
    last_emit: Option<Instant>,
}

static LIST: Mutex<Vec<Entry>> = Mutex::new(Vec::new());

fn lock() -> std::sync::MutexGuard<'static, Vec<Entry>> {
    LIST.lock().unwrap_or_else(|e| e.into_inner())
}

/// How many downloads are still going (failed ones wait to be retried and don't count).
pub fn is_active(name: &str) -> bool {
    lock()
        .iter()
        .any(|e| e.snap.name == name && e.snap.phase != "failed")
}

pub fn active() -> usize {
    lock().iter().filter(|e| e.snap.phase != "failed").count()
}

pub fn list() -> Vec<Snapshot> {
    lock().iter().map(|e| e.snap.clone()).collect()
}

fn emit(app: &AppHandle) {
    let _ = app.emit("downloads", list());
}

/// Changes a download's snapshot. With `throttle`, tells the window at most every 250 ms.
fn update(app: &AppHandle, name: &str, throttle: bool, f: impl FnOnce(&mut Snapshot)) {
    let now = Instant::now();
    let send = {
        let mut l = lock();
        let Some(e) = l.iter_mut().find(|e| e.snap.name == name) else {
            return;
        };
        f(&mut e.snap);
        let send = !throttle
            || e.last_emit
                .is_none_or(|t| now - t >= Duration::from_millis(250));
        if send {
            e.last_emit = Some(now);
        }
        send
    };
    if send {
        emit(app);
    }
}

fn remove(app: &AppHandle, name: &str) {
    lock().retain(|e| e.snap.name != name);
    emit(app);
}

/// A build name that's safe as a folder name: no separators, no "..", not hidden.
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && !name.contains(['/', '\\', ':'])
        && name.trim() == name
}

/// Starts downloading the build zip at `remote_path` on Nextcloud. A failed download of the same
/// build is started again and continues where it stopped.
pub fn start(
    app: AppHandle,
    project: Project,
    name: String,
    remote_path: String,
) -> Result<(), String> {
    if !valid_name(&name) || !remote_path.ends_with(&format!("/{name}.zip")) {
        return Err("That isn't a build on Nextcloud.".into());
    }
    let builds = project.builds_dir();
    if builds.join(&name).exists() {
        return Err(format!("{name} is already on this computer."));
    }
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut l = lock();
        if l.iter()
            .any(|e| e.snap.name == name && e.snap.phase != "failed")
        {
            return Err(format!("{name} is already downloading."));
        }
        l.retain(|e| e.snap.name != name);
        l.push(Entry {
            snap: Snapshot {
                name: name.clone(),
                size: 0,
                got: 0,
                phase: "download",
                speed: None,
                unpacked: None,
                error: None,
            },
            cancel: cancel.clone(),
            last_emit: None,
        });
    }
    emit(&app);
    std::thread::spawn(move || {
        let cancelled = || cancel.load(Ordering::SeqCst);
        let work = builds.join(".downloads");
        let result = run(
            &app,
            &project,
            &name,
            &remote_path,
            &builds,
            &work,
            &cancelled,
        );
        let _ = std::fs::remove_dir_all(work.join(format!("{name}.extract")));
        match result {
            Ok(()) => {
                remove(&app, &name);
                let _ = app.emit("build-downloaded", &name);
            }
            Err(_) if cancelled() => {
                let _ = std::fs::remove_file(work.join(format!("{name}.zip.partial")));
                let _ = std::fs::remove_file(work.join(format!("{name}.zip")));
                remove(&app, &name);
            }
            Err(e) => update(&app, &name, false, |s| {
                s.phase = "failed";
                s.speed = None;
                s.error = Some(e);
            }),
        }
    });
    Ok(())
}

/// Stops a download, or clears a failed one from the list. A failed one's partial file stays, so
/// getting it again continues where it stopped.
pub fn cancel(app: &AppHandle, name: &str) {
    let failed = {
        let l = lock();
        match l.iter().find(|e| e.snap.name == name) {
            Some(e) if e.snap.phase == "failed" => true,
            Some(e) => {
                e.cancel.store(true, Ordering::SeqCst);
                false
            }
            None => false,
        }
    };
    if failed {
        remove(app, name);
    }
}

fn run(
    app: &AppHandle,
    project: &Project,
    name: &str,
    remote_path: &str,
    builds: &Path,
    work: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    std::fs::create_dir_all(work)
        .map_err(|e| format!("Couldn't create {}: {e}", work.display()))?;
    let (size, info) = nextcloud::remote_zip(project, remote_path)?;
    update(app, name, false, |s| s.size = size);

    let zip = work.join(format!("{name}.zip"));
    if !zip.is_file() || std::fs::metadata(&zip).map(|m| m.len()).ok() != Some(size) {
        let partial = work.join(format!("{name}.zip.partial"));
        let mut samples: VecDeque<(Instant, u64)> = VecDeque::new();
        nextcloud::download(
            project,
            remote_path,
            size,
            &partial,
            cancelled,
            &mut |got| {
                let now = Instant::now();
                samples.push_back((now, got));
                while samples.len() > 2 && now - samples[1].0 >= Duration::from_secs(5) {
                    samples.pop_front();
                }
                let (t0, b0) = samples[0];
                let secs = (now - t0).as_secs_f64();
                let speed = (secs >= 0.5).then(|| got.saturating_sub(b0) as f64 / secs);
                update(app, name, true, |s| {
                    s.got = got;
                    if speed.is_some() {
                        s.speed = speed;
                    }
                });
            },
        )?;
        std::fs::rename(&partial, &zip).map_err(|e| e.to_string())?;
    }

    update(app, name, false, |s| {
        s.got = size;
        s.phase = "unpack";
        s.speed = None;
    });
    let extract = work.join(format!("{name}.extract"));
    let _ = std::fs::remove_dir_all(&extract);
    std::fs::create_dir_all(&extract).map_err(|e| e.to_string())?;
    unpack(app, name, &zip, &extract, cancelled)?;
    if cancelled() {
        return Err(crate::jobs::CANCELLED.into());
    }

    let dest = builds.join(name);
    if dest.exists() {
        return Err(format!(
            "{name} appeared in the builds folder while it was downloading."
        ));
    }
    std::fs::rename(&extract, &dest)
        .map_err(|e| format!("Couldn't move the build into {}: {e}", dest.display()))?;
    let now = chrono::Utc::now().timestamp();
    let _ = crate::settings::update(app, |s| {
        s.prefs_mut(&project.main_root)
            .downloaded
            .insert(name.to_string(), now)
    });
    // Kept like a build packaged here: Upload finds the zip, and the note shows.
    let _ = std::fs::rename(&zip, dest.join(format!("{name}.zip")));
    if let Some(info) = info
        && let Ok(text) = serde_json::to_string_pretty(&info)
    {
        let _ = std::fs::write(crate::package::build_info_path(&dest), text + "\n");
    }
    Ok(())
}

/// Unpacks with 7-Zip when it's installed, showing its progress; otherwise with the system's tar
/// or unzip.
fn unpack(
    app: &AppHandle,
    name: &str,
    zip: &Path,
    dest: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    let Some(seven) = crate::proc::seven_zip() else {
        return crate::proc::unzip(zip, dest);
    };
    use std::io::Read;
    let mut out = PathBuf::from("-o");
    out.as_mut_os_string().push(dest.as_os_str());
    let mut child = crate::proc::command(seven)
        .args(["x", "-y", "-bso0", "-bse1", "-bsp1"])
        .arg(out)
        .arg(zip)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("Couldn't start 7-Zip: {e}"))?;
    let mut stdout = child.stdout.take().ok_or("7-Zip has no output")?;
    let mut buf = [0u8; 4096];
    let mut line = String::new();
    let mut errors = String::new();
    loop {
        if cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(crate::jobs::CANCELLED.into());
        }
        let n = stdout.read(&mut buf).unwrap_or(0);
        if n == 0 {
            break;
        }
        for c in String::from_utf8_lossy(&buf[..n]).chars() {
            // 7-Zip redraws "  42% 13 - file" with backspaces and carriage returns.
            if c == '\r' || c == '\n' || c == '\u{8}' {
                if let Some(p) = line
                    .trim()
                    .split('%')
                    .next()
                    .and_then(|p| p.trim().parse::<f32>().ok())
                {
                    update(app, name, true, |s| s.unpacked = Some(p));
                } else if !line.trim().is_empty() && errors.len() < 500 {
                    errors.push_str(line.trim());
                    errors.push('\n');
                }
                line.clear();
            } else {
                line.push(c);
            }
        }
    }
    let ok = child.wait().map(|s| s.success()).unwrap_or(false);
    if !ok {
        return Err(format!(
            "Unpacking the build failed. The zip may be damaged; get it again.\n\n{}",
            errors.trim()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_names_are_builds() {
        assert!(valid_name("Game-26.11.24-11.12-Win64"));
        assert!(!valid_name("../Game"));
        assert!(!valid_name("a/b"));
        assert!(!valid_name("a\\b"));
        assert!(!valid_name(".downloads"));
        assert!(!valid_name("C:Game"));
        assert!(!valid_name(""));
    }
}
