//! `uedevhub://` links, so a link in a browser or a chat can open a place in the hub.
//!
//! The scheme is registered for the current user: by the installer on Windows (in
//! `HKCU\Software\Classes`) and by the `.desktop` file on Linux, and once more at every start of
//! an installed hub, so AppImages and moved installs work too. Clicking a link starts the hub
//! with the link as its only argument; a hub that's already running gets it through the
//! single-instance check instead.
//!
//! The backend only checks that a link is one of ours and hands it to the page, which decides
//! where it goes. Links only ever lead somewhere: nothing runs, downloads or changes because of
//! one, since anyone can post a link.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter};

pub const SCHEME: &str = "uedevhub";
/// Longer links are cut off somewhere along the way anyway, and nothing of ours needs one.
const MAX_LEN: usize = 4096;

/// Links that came before the page was ready to take them, like the one the hub started with.
static PENDING: Mutex<Vec<String>> = Mutex::new(Vec::new());
static PAGE_READY: AtomicBool = AtomicBool::new(false);

/// The link among the arguments, if the hub was started for one.
pub fn from_args(args: &[String]) -> Option<String> {
    args.iter().skip(1).find_map(|a| valid(a))
}

/// `link` when it's a `uedevhub://` link of a sane size, without control characters.
fn valid(link: &str) -> Option<String> {
    let link = link.trim().trim_matches('"');
    let scheme = link.get(..SCHEME.len() + 1)?;
    (scheme.eq_ignore_ascii_case(&format!("{SCHEME}:"))
        && link.len() <= MAX_LEN
        && !link.chars().any(char::is_control))
    .then(|| link.to_string())
}

/// Hands a link to the page, or keeps it until the page asks.
pub fn accept(app: &AppHandle, link: &str) {
    let Some(link) = valid(link) else { return };
    crate::log::write_file("info", &format!("Opened from a link: {link}"));
    if PAGE_READY.load(Ordering::SeqCst) {
        let _ = app.emit("deep-link", link);
    } else {
        PENDING.lock().unwrap_or_else(|e| e.into_inner()).push(link);
    }
}

/// The links that came before the page was ready. From now on they come as `deep-link` events.
#[tauri::command]
pub fn take_deep_links() -> Vec<String> {
    PAGE_READY.store(true, Ordering::SeqCst);
    std::mem::take(&mut *PENDING.lock().unwrap_or_else(|e| e.into_inner()))
}

/// Registers the scheme for this program. Development builds leave it alone, so the scheme keeps
/// pointing at the installed hub.
pub fn register(app: &AppHandle) {
    if cfg!(debug_assertions) || !(cfg!(windows) || cfg!(target_os = "linux")) {
        return;
    }
    use tauri_plugin_deep_link::DeepLinkExt;
    if let Err(e) = app.deep_link().register_all() {
        crate::log::write_file("info", &format!("Couldn't register {SCHEME}:// links: {e}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_our_links_only() {
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            from_args(&args(&[
                "hub.exe",
                "uedevhub://build/Game-26.11.24-11.12-Win64"
            ])),
            Some("uedevhub://build/Game-26.11.24-11.12-Win64".into())
        );
        assert_eq!(
            from_args(&args(&[
                "hub.exe",
                "\"UEDEVHUB://open?url=https%3A%2F%2Fx\""
            ])),
            Some("UEDEVHUB://open?url=https%3A%2F%2Fx".into())
        );
        assert_eq!(from_args(&args(&["hub.exe", "C:\\Repos\\Game"])), None);
        assert_eq!(from_args(&args(&["hub.exe", "https://example.com"])), None);
        assert_eq!(from_args(&args(&["hub.exe", "uedevhubx://y"])), None);
        assert_eq!(from_args(&args(&["hub.exe", "uedevhub://a\nb"])), None);
        let long = format!("uedevhub://{}", "a".repeat(MAX_LEN));
        assert_eq!(from_args(&args(&["hub.exe", &long])), None);
    }
}
