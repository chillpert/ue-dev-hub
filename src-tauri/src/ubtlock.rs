//! UnrealBuildTool builds one thing at a time per engine install: every build takes a system-wide
//! lock named after the tool's own path. A build started while Rider, Visual Studio, Live Coding
//! or another project holds it fails at once with "A conflicting instance of UnrealBuildTool is
//! already running", unless it was asked to wait, and then it waits without saying anything.
//! So the hub looks for the lock itself, says what it's waiting for, and starts when it's free.

use crate::engine::Engine;
use crate::log::{Log, Progress};
use std::path::Path;
use std::time::Duration;

/// The lock's name, the way UnrealBuildTool makes it (UnrealBuildTool.cs, GlobalSingleInstanceMutex
/// and IoHash in the engine's source): the first 20 bytes of the BLAKE3 hash of the upper-case
/// full path of UnrealBuildTool.dll, in lower-case hex.
#[cfg(windows)]
pub fn mutex_name(engine: &Engine) -> String {
    mutex_name_for(
        &engine
            .path
            .join("Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll"),
    )
}

// Only the Windows lock check and the tests use it.
#[cfg_attr(not(windows), allow(dead_code))]
fn mutex_name_for(dll: &Path) -> String {
    let full = std::path::absolute(dll).unwrap_or_else(|_| dll.to_path_buf());
    let mut text = full.display().to_string();
    if cfg!(windows) {
        text = text.replace('/', "\\");
    }
    let hash = blake3::hash(text.to_uppercase().as_bytes());
    let hex: String = hash.as_bytes()[..20]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("Global\\UnrealBuildTool_Mutex_{hex}")
}

/// Whether another build holds this engine's lock right now.
#[cfg(windows)]
pub fn busy(engine: &Engine) -> bool {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenMutexW(access: u32, inherit: i32, name: *const u16) -> isize;
        fn CloseHandle(handle: isize) -> i32;
    }
    const SYNCHRONIZE: u32 = 0x0010_0000;
    let name: Vec<u16> = mutex_name(engine)
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    // The lock only exists while a build holds it, so being able to open it means it's taken.
    // SAFETY: `name` is a NUL-terminated UTF-16 string that outlives the call, and the handle is
    // closed right away.
    unsafe {
        let handle = OpenMutexW(SYNCHRONIZE, 0, name.as_ptr());
        if handle == 0 {
            return false;
        }
        CloseHandle(handle);
    }
    true
}

/// Whether another build is running with this engine. .NET keeps its locks to itself on Linux,
/// so this looks for the build tool among the running programs instead.
#[cfg(not(windows))]
pub fn busy(engine: &Engine) -> bool {
    let engine_dir = engine.path.display().to_string();
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return false;
    };
    dir.flatten().any(|e| {
        let Ok(bytes) = std::fs::read(e.path().join("cmdline")) else {
            return false;
        };
        let line = String::from_utf8_lossy(&bytes).replace('\0', " ");
        line.contains("UnrealBuildTool") && line.contains(&engine_dir) && is_build(&line)
    })
}

/// Only builds take the lock; Rider also runs the tool briefly to ask about targets.
#[cfg(not(windows))]
fn is_build(line: &str) -> bool {
    let l = line.to_ascii_lowercase();
    !l.contains("-mode=query")
        && !l.contains("-mode=jsonexport")
        && !l.contains("-projectfiles")
        && !l.contains("-mode=generateprojectfiles")
}

/// A short name for the engine, like "UE_5.8", for messages.
pub fn engine_label(engine: &Engine) -> String {
    engine
        .path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| engine.path.display().to_string())
}

/// What the person reads while the hub waits.
pub fn waiting_message(engine: &Engine) -> String {
    format!(
        "Another build is using {} right now: Rider, Visual Studio, Live Coding in an open editor, or another project. \
         An engine builds one thing at a time, so this waits and starts as soon as that build is done. Cancel to stop waiting.",
        engine_label(engine)
    )
}

/// Waits until no other build holds this engine's lock, saying so while it waits. Returns
/// "Cancelled." when the person cancels meanwhile.
pub fn wait_until_free(log: &Log, engine: &Engine) -> Result<(), String> {
    wait_with(
        log,
        || busy(engine),
        &waiting_message(engine),
        Duration::from_secs(1),
    )
}

fn wait_with(
    log: &Log,
    busy: impl Fn() -> bool,
    message: &str,
    every: Duration,
) -> Result<(), String> {
    if !busy() {
        return Ok(());
    }
    log.info(message);
    log.progress(Progress {
        percent: None,
        label: "Waiting for another Unreal build to finish".into(),
    });
    while busy() {
        log.check_cancel()?;
        std::thread::sleep(every);
    }
    log.check_cancel()?;
    log.info("The other build is done. Starting.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn names_the_lock_like_unrealbuildtool() {
        let name = mutex_name_for(Path::new(
            r"C:\Program Files\Epic Games\UE_5.8\Engine\Binaries\DotNET\UnrealBuildTool\UnrealBuildTool.dll",
        ));
        assert!(name.starts_with("Global\\UnrealBuildTool_Mutex_"));
        assert_eq!(name.len(), "Global\\UnrealBuildTool_Mutex_".len() + 40);
        // Case doesn't matter, like in UnrealBuildTool.
        assert_eq!(
            name,
            mutex_name_for(Path::new(
                r"C:\PROGRAM FILES\EPIC GAMES\UE_5.8\ENGINE\BINARIES\DOTNET\UNREALBUILDTOOL\UNREALBUILDTOOL.DLL"
            ))
        );
    }

    #[test]
    fn waits_while_busy_and_says_why() {
        let calls = AtomicUsize::new(0);
        let log = Log::none();
        wait_with(
            &log,
            || calls.fetch_add(1, Ordering::SeqCst) < 3,
            "busy",
            Duration::from_millis(1),
        )
        .unwrap();
        assert!(calls.load(Ordering::SeqCst) >= 4);
        let free = AtomicUsize::new(0);
        wait_with(
            &log,
            || free.fetch_add(1, Ordering::SeqCst) > 100,
            "busy",
            Duration::from_millis(1),
        )
        .unwrap();
        assert_eq!(free.load(Ordering::SeqCst), 1);
    }
}
