//! The hub's own window: finding it, bringing it back, and recovering its page when that stopped
//! answering.
//!
//! Look the window up with [`get`], never with `get_webview_window("main")`: Tauri only counts a
//! window as a webview window while every webview in it has the window's label, so that finds
//! nothing once a web page is shown inside the window (or loaded out of sight for later). The tray
//! and a second start then couldn't open a window hidden to the tray, until the hub was quit.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WebviewWindowBuilder, Window};

/// The label of the hub's window and of its own page in it.
pub const LABEL: &str = "main";

/// How long the hub's page gets to answer before it's reloaded.
const ANSWER_TIME: Duration = Duration::from_secs(5);
/// How long a reloaded page gets to answer before the window is built again.
const RELOAD_TIME: Duration = Duration::from_secs(20);

static PINGED: AtomicU64 = AtomicU64::new(0);
static ANSWERED: AtomicU64 = AtomicU64::new(0);
static CHECKING: AtomicBool = AtomicBool::new(false);
static REBUILDING: AtomicBool = AtomicBool::new(false);

pub fn get(app: &AppHandle) -> Option<Window> {
    app.get_window(LABEL)
}

/// Shows the window, and makes sure its page still answers: a page that crashed or hangs is
/// reloaded, and the window is built again if that doesn't bring it back.
pub fn show(app: &AppHandle) {
    let Some(w) = get(app) else {
        crate::log::write_file("info", "The hub's window was gone. Opening it again.");
        rebuild_later(app);
        return;
    };
    // The window library keeps its own note of whether the window is shown, and `show` does
    // nothing while that note says it is. Another program can hide the window behind that note's
    // back (on Windows, any program may), and then the tray and a second start could never open it
    // again. `is_visible` asks the system; hiding first corrects the note.
    if !w.is_visible().unwrap_or(true) {
        let _ = w.hide();
    }
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
    check_page(app);
}

/// Whether the app should keep running although its last window closed: the window is being
/// built again.
pub fn keeps_running(code: Option<i32>) -> bool {
    code.is_none() && REBUILDING.load(Ordering::SeqCst)
}

/// The hub's page answering a ping.
#[tauri::command]
pub fn frontend_alive(id: u64) {
    ANSWERED.fetch_max(id, Ordering::SeqCst);
}

/// Shows Windows' snap layouts for the hub's window, as resting the pointer on a maximise button
/// does. Windows only does that for a button it draws, and the hub draws its own title bar, so this
/// presses Win+Z, the keys for the same list. Win+Z acts on the window in front, so nothing happens
/// unless that's the hub. Someone who turned snap layouts off gets nothing, as with any window.
#[tauri::command]
pub fn show_snap_layouts(app: AppHandle) {
    #[cfg(windows)]
    {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            INPUT, INPUT_0, INPUT_KEYBOARD, KEYBD_EVENT_FLAGS, KEYBDINPUT, KEYEVENTF_KEYUP, SendInput, VIRTUAL_KEY, VK_LWIN,
        };
        if !get(&app).is_some_and(|w| w.is_focused().unwrap_or(false)) {
            return;
        }
        let key = |vk: VIRTUAL_KEY, up: bool| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT { wVk: vk, wScan: 0, dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) }, time: 0, dwExtraInfo: 0 },
            },
        };
        let z = VIRTUAL_KEY(u16::from(b'Z'));
        let keys = [key(VK_LWIN, false), key(z, false), key(z, true), key(VK_LWIN, true)];
        // SAFETY: the inputs are fully set up and the size given is theirs.
        unsafe {
            SendInput(&keys, std::mem::size_of::<INPUT>() as i32);
        }
    }
    #[cfg(not(windows))]
    let _ = app;
}

/// Asks the hub's page to answer. A page whose renderer crashed or hangs never does.
fn ping(app: &AppHandle) -> Option<u64> {
    let page = app.get_webview(LABEL)?;
    let id = PINGED.fetch_add(1, Ordering::SeqCst) + 1;
    page.eval(format!(
        "window.__TAURI_INTERNALS__&&window.__TAURI_INTERNALS__.invoke('frontend_alive',{{id:{id}}})"
    ))
    .ok()?;
    Some(id)
}

fn answered(id: u64, within: Duration) -> bool {
    let since = Instant::now();
    while since.elapsed() < within {
        if ANSWERED.load(Ordering::SeqCst) >= id {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    false
}

/// Pings until the page answers, for a page that is loading.
fn answers_within(app: &AppHandle, within: Duration) -> bool {
    let since = Instant::now();
    while since.elapsed() < within {
        if ping(app).is_some_and(|id| answered(id, Duration::from_secs(1))) {
            return true;
        }
    }
    false
}

fn check_page(app: &AppHandle) {
    if CHECKING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    // Off the main thread: the answer comes through the event loop that this waits for.
    std::thread::spawn(move || {
        if !ping(&app).is_some_and(|id| answered(id, ANSWER_TIME)) {
            crate::log::write_file("warn", "The hub's page didn't answer. Reloading it.");
            if let Some(page) = app.get_webview(LABEL) {
                let _ = page.reload();
            }
            if !answers_within(&app, RELOAD_TIME) {
                crate::log::write_file(
                    "warn",
                    "The hub's page didn't answer after reloading. Opening its window again.",
                );
                rebuild(&app);
            }
        }
        CHECKING.store(false, Ordering::SeqCst);
    });
}

fn rebuild_later(app: &AppHandle) {
    let app = app.clone();
    // Creating a webview on the main thread waits for the event loop it holds up (on Windows).
    std::thread::spawn(move || rebuild(&app));
}

/// Closes the window, with the web pages in it, and builds it again from the app's config.
fn rebuild(app: &AppHandle) {
    if REBUILDING.swap(true, Ordering::SeqCst) {
        return;
    }
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == LABEL)
        .cloned();
    match config {
        Some(config) => {
            if let Some(w) = get(app) {
                let _ = w.destroy();
            }
            if let Err(e) = WebviewWindowBuilder::from_config(app, &config).and_then(|b| b.build()) {
                crate::log::write_file("error", &format!("Couldn't open the hub's window: {e}"));
            }
        }
        None => crate::log::write_file("error", "The app's config has no window for the hub."),
    }
    REBUILDING.store(false, Ordering::SeqCst);
}
