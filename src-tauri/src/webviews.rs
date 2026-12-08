//! Web pages shown inside the hub window, for addons like `webviews`.
//!
//! Each page is a native child webview of the main window, placed over an empty element of the
//! addon's page. It's a top-level page of its own, not a frame, so the site's logins and cookies
//! work like in a browser tab. Remote pages can't call the hub: Tauri refuses commands from
//! non-local origins unless a capability names them. The only one is each page's own: showing
//! notifications while it's on its own site.
//!
//! Navigation stays on the page's own site and the hosts its addon allows (like the login
//! server). Everything else, including new windows to other sites, opens in the person's browser.
//! New windows to its own sites open in place, or go to the addon when it takes them (for tabs).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::ipc::CapabilityBuilder;
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// A page finished loading an address, for the addon that shows it.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PageLoaded {
    addon: String,
    key: String,
    url: String,
}

/// A page's title changed, or a link on its own sites asked for a new window, for the addon.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PageText {
    addon: String,
    key: String,
    text: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DownloadDone {
    addon: String,
    path: Option<PathBuf>,
    ok: bool,
}

/// The webview's label: `web:<addon>:<key>`, with anything else than letters, digits, `-` and `_`
/// replaced, so the colons only ever separate the parts.
fn label(addon: &str, key: &str) -> String {
    let clean = |s: &str| {
        s.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '-'
                }
            })
            .collect::<String>()
    };
    format!("web:{}:{}", clean(addon), clean(key))
}

/// The page's address, if the hub may show it: https, or http on this computer only.
pub fn parse_url(url: &str) -> Result<Url, String> {
    let u = Url::parse(url.trim()).map_err(|_| format!("'{url}' isn't a web address."))?;
    let local = matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    match u.scheme() {
        "https" if u.host_str().is_some() => Ok(u),
        "http" if local => Ok(u),
        _ => Err(format!(
            "Only https addresses can be shown in the hub, not '{url}'."
        )),
    }
}

/// Whether `host` matches an allowed entry: the same host, or a subdomain for `*.example.com`.
fn host_matches(host: &str, entry: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let entry = entry.trim().to_ascii_lowercase();
    match entry.strip_prefix("*.") {
        Some(base) => host.ends_with(&format!(".{base}")),
        None => host == entry,
    }
}

/// Whether the page may go to `to` without leaving the hub.
pub fn stays_inside(home: &Url, allow: &[String], to: &Url) -> bool {
    match to.scheme() {
        "about" | "data" | "blob" => return true,
        "https" | "http" => {}
        _ => return false,
    }
    if to.scheme() == "http" && home.scheme() != "http" {
        return false;
    }
    let Some(host) = to.host_str() else {
        return false;
    };
    home.host_str().is_some_and(|h| host_matches(host, h))
        || allow.iter().any(|a| host_matches(host, a))
}

/// What a page's own site may use of the hub: showing notifications, through the notification
/// plugin that stands in for the browser's `Notification` in every webview. Nothing else.
const PAGE_PERMISSIONS: [&str; 3] = [
    "notification:allow-is-permission-granted",
    "notification:allow-request-permission",
    "notification:allow-notify",
];

/// The address pattern a page's capability applies to: its own site, any path.
pub fn site_pattern(home: &Url) -> Option<String> {
    let host = home.host_str()?;
    let port = home.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!("{}://{host}{port}/*", home.scheme()))
}

/// Lets the page with `label` show notifications while it's on its own site. Pages without it
/// get "not allowed" from the notification plugin, which replaces the browser's notifications.
fn allow_notifications(app: &AppHandle, label: &str, home: &Url) {
    static GRANTED: std::sync::Mutex<Option<HashSet<String>>> = std::sync::Mutex::new(None);
    let Some(pattern) = site_pattern(home) else {
        return;
    };
    let id = format!("web-page-{}", label.replace(':', "-"));
    let key = format!("{id} {pattern}");
    let mut granted = GRANTED.lock().unwrap();
    let granted = granted.get_or_insert_with(HashSet::new);
    if granted.contains(&key) {
        return;
    }
    let mut cap = CapabilityBuilder::new(format!("{id}-{}", granted.len()))
        .webview(label)
        .local(false)
        .remote(pattern);
    for p in PAGE_PERMISSIONS {
        cap = cap.permission(p);
    }
    match app.add_capability(cap) {
        Ok(()) => {
            granted.insert(key);
        }
        Err(e) => {
            crate::log::write_file("warn", &format!("Notifications stay off for {label}: {e}"))
        }
    }
}

/// A free name in `dir` for `name`: "file.zip", then "file (1).zip" and so on.
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let name = Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("download");
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let p = Path::new(name);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("download");
    let ext = p
        .extension()
        .and_then(|s| s.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    (1..)
        .map(|i| dir.join(format!("{stem} ({i}){ext}")))
        .find(|p| !p.exists())
        .unwrap()
}

/// The https address for an http one, when the hub would show that inside: logins often
/// redirect back over http, and the server then upgrades it anyway.
pub fn https_instead(home: &Url, allow: &[String], to: &Url) -> Option<Url> {
    if to.scheme() != "http" || home.scheme() != "https" {
        return None;
    }
    let mut u = to.clone();
    u.set_scheme("https").ok()?;
    if u.port() == Some(80) {
        u.set_port(None).ok()?;
    }
    stays_inside(home, allow, &u).then_some(u)
}

/// Pages whose addon takes their new windows, by label: those go to the addon instead of opening
/// in place.
static TAKES_NEW_WINDOWS: std::sync::Mutex<Option<HashSet<String>>> = std::sync::Mutex::new(None);

fn takes_new_windows(label: &str) -> bool {
    TAKES_NEW_WINDOWS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|s| s.contains(label))
}

/// Whether the addon takes the page's new windows, or they open in place.
#[tauri::command]
pub fn web_take_new_windows(addon: String, key: String, take: bool) {
    let mut guard = TAKES_NEW_WINDOWS.lock().unwrap_or_else(|e| e.into_inner());
    let set = guard.get_or_insert_with(HashSet::new);
    if take {
        set.insert(label(&addon, &key));
    } else {
        set.remove(&label(&addon, &key));
    }
}

/// Goes to `url` in the page, after the event that asked for it is handled.
fn navigate_later(app: &AppHandle, label: &str, url: Url) {
    let app = app.clone();
    let label = label.to_string();
    tauri::async_runtime::spawn(async move {
        if let Some(w) = app.get_webview(&label) {
            let _ = w.navigate(url);
        }
    });
}

fn open_outside(app: &AppHandle, url: &Url) {
    // Without the query, which can hold login codes.
    crate::log::write_file(
        "info",
        &format!(
            "A web page in the hub opened {}://{}{} in the browser.",
            url.scheme(),
            url.host_str().unwrap_or(""),
            url.path()
        ),
    );
    if let Err(e) = crate::open_external(app, url.as_str()) {
        crate::log::write_file("warn", &format!("Couldn't open {url} in the browser: {e}"));
    }
}

// ---------- Pages left on a login ----------
//
// A page that loads while you're signed out ends on another site's page, like the Cloudflare
// Access or single sign-on login, and stays there. Once you've signed in somewhere else in the
// hub (a login step, another page), such a page would still show its login. So the hub keeps,
// for each page, its start address and whether it was last left on another site, and:
// - when any page comes back to its own site from another one (a login finished), pages that
//   are out of sight and still on another site start over at their start address;
// - a page that went to another site while out of sight starts over when it's shown;
// - Reload on a page that's on another site goes to its start address, since reloading a login
//   page with an expired link only shows the login again.
// It's the same for every addon's pages, and no addon needs to know about another's.

struct PageState {
    home: Url,
    /// Last left on a page of another site than `home`'s.
    away: bool,
    /// On screen now.
    visible: bool,
    /// Went to another site while out of sight: starts over when it's shown.
    stale: bool,
}

static PAGES: std::sync::Mutex<Option<HashMap<String, PageState>>> = std::sync::Mutex::new(None);

fn pages<R>(f: impl FnOnce(&mut HashMap<String, PageState>) -> R) -> R {
    let mut guard = PAGES.lock().unwrap_or_else(|e| e.into_inner());
    f(guard.get_or_insert_with(HashMap::new))
}

fn same_site(a: &Url, b: &Url) -> bool {
    a.host_str() == b.host_str()
}

/// A page finished loading `url`. Returns the pages to send back to their start address.
fn page_loaded(label: &str, url: &Url) -> Vec<(String, Url)> {
    pages(|all| {
        let Some(p) = all.get_mut(label) else {
            return vec![];
        };
        let was_away = p.away;
        p.away = !same_site(url, &p.home);
        if p.away && !p.visible {
            p.stale = true;
        }
        if !(was_away && !p.away) {
            return vec![];
        }
        // Back from another site: a login probably finished. Others still on a login start over.
        all.iter_mut()
            .filter(|(l, o)| l.as_str() != label && o.away && !o.visible)
            .map(|(l, o)| {
                o.stale = false;
                (l.clone(), o.home.clone())
            })
            .collect()
    })
}

/// The page is shown or hidden. Returns its start address when it should start over first.
fn page_visible(label: &str, visible: bool) -> Option<Url> {
    pages(|all| {
        let p = all.get_mut(label)?;
        p.visible = visible;
        if visible && p.stale {
            p.stale = false;
            return Some(p.home.clone());
        }
        None
    })
}

fn go_home(app: &AppHandle, targets: Vec<(String, Url)>) {
    for (l, home) in targets {
        if let Some(w) = app.get_webview(&l) {
            let _ = w.navigate(home);
        }
    }
}

// The commands are async: on Windows, creating a webview from a command that runs on the main
// thread waits forever for the event loop that the command itself is holding up.

/// Shows the page at `bounds` (in CSS pixels of the hub window), creating its webview the first
/// time. A page that's already there keeps where it is, unless its home address changed.
#[tauri::command]
pub async fn web_show(
    app: AppHandle,
    addon: String,
    key: String,
    url: String,
    allow: Vec<String>,
    bounds: Bounds,
    hidden: Option<bool>,
) -> Result<(), String> {
    let hidden = hidden.unwrap_or(false);
    let home = parse_url(&url)?;
    let label = label(&addon, &key);
    let pos = LogicalPosition::new(bounds.x.max(0.0), bounds.y.max(0.0));
    let size = LogicalSize::new(bounds.width.max(1.0), bounds.height.max(1.0));

    if let Some(w) = app.get_webview(&label) {
        w.set_position(pos).map_err(|e| e.to_string())?;
        w.set_size(size).map_err(|e| e.to_string())?;
        if let Some(home) = page_visible(&label, !hidden) {
            w.navigate(home).map_err(|e| e.to_string())?;
        }
        if hidden { w.hide() } else { w.show() }.map_err(|e| e.to_string())?;
        return Ok(());
    }

    let window = app.get_window("main").ok_or("The hub window isn't open.")?;
    allow_notifications(&app, &label, &home);
    let nav_app = app.clone();
    let nav_home = home.clone();
    let nav_allow = allow.clone();
    let nav_label = label.clone();
    let win_app = app.clone();
    let win_home = home.clone();
    let win_allow = allow.clone();
    let win_label = label.clone();
    let win_addon = addon.clone();
    let win_key = key.clone();
    let title_addon = addon.clone();
    let title_key = key.clone();
    let dl_addon = addon.clone();
    let load_addon = addon.clone();
    let load_key = key.clone();
    let downloads = app.path().download_dir().ok();

    let mut builder = WebviewBuilder::new(&label, WebviewUrl::External(home.clone()));
    if let Some(ua) = USER_AGENT.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        builder = builder.user_agent(&ua);
    }
    let builder = builder
        .on_navigation(move |to| {
            if stays_inside(&nav_home, &nav_allow, to) {
                return true;
            }
            if let Some(https) = https_instead(&nav_home, &nav_allow, to) {
                navigate_later(&nav_app, &nav_label, https);
                return false;
            }
            open_outside(&nav_app, to);
            false
        })
        .on_new_window(move |to, _features| {
            // Links that open a new window: on the page's own sites they go to the addon when it
            // takes them (like for a tab) or open in place, others open in the browser. The hub
            // never opens windows of its own for a page.
            let inside = if stays_inside(&win_home, &win_allow, &to) {
                Some(to)
            } else if let Some(https) = https_instead(&win_home, &win_allow, &to) {
                Some(https)
            } else {
                open_outside(&win_app, &to);
                None
            };
            if let Some(to) = inside {
                if takes_new_windows(&win_label) {
                    let _ = win_app.emit(
                        "web-new-window",
                        PageText {
                            addon: win_addon.clone(),
                            key: win_key.clone(),
                            text: to.to_string(),
                        },
                    );
                } else {
                    navigate_later(&win_app, &win_label, to);
                }
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(move |webview, title| {
            let _ = webview.app_handle().emit(
                "web-title",
                PageText {
                    addon: title_addon.clone(),
                    key: title_key.clone(),
                    text: title,
                },
            );
        })
        .on_page_load(move |webview, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let back_home = page_loaded(webview.label(), payload.url());
                if !back_home.is_empty() {
                    let app = webview.app_handle().clone();
                    tauri::async_runtime::spawn(async move { go_home(&app, back_home) });
                }
                let _ = webview.app_handle().emit(
                    "web-page",
                    PageLoaded {
                        addon: load_addon.clone(),
                        key: load_key.clone(),
                        url: payload.url().to_string(),
                    },
                );
            }
        })
        .on_download(move |webview, event| match event {
            DownloadEvent::Requested { url, destination } => {
                let Some(dir) = downloads.as_ref() else {
                    return false;
                };
                let suggested = destination
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(str::to_string)
                    .or_else(|| {
                        url.path_segments()
                            .and_then(|mut s| s.next_back())
                            .map(str::to_string)
                    })
                    .unwrap_or_default();
                *destination = free_path(dir, &suggested);
                true
            }
            DownloadEvent::Finished { path, success, .. } => {
                let _ = webview.app_handle().emit(
                    "web-download",
                    DownloadDone {
                        addon: dl_addon.clone(),
                        path,
                        ok: success,
                    },
                );
                true
            }
            _ => true,
        });

    // A webview is created visible and only hidden afterwards. A page loaded out of sight is
    // created far outside the window, so its empty grey area never flashes over the hub.
    let first_pos = if hidden {
        LogicalPosition::new(-30000.0, -30000.0)
    } else {
        pos
    };
    if let Err(e) = window.add_child(builder, first_pos, size) {
        // A preload of the same page may have created it a moment ago: use that one.
        let w = app
            .get_webview(&label)
            .ok_or_else(|| format!("Couldn't open the page: {e}"))?;
        w.set_position(pos).map_err(|e| e.to_string())?;
        w.set_size(size).map_err(|e| e.to_string())?;
        return if hidden { w.hide() } else { w.show() }.map_err(|e| e.to_string());
    }
    pages(|all| {
        all.insert(
            label.clone(),
            PageState {
                home: home.clone(),
                away: false,
                visible: !hidden,
                stale: false,
            },
        )
    });
    if hidden {
        // Loads in the background, for a page the addon checks before showing it.
        if let Some(w) = app.get_webview(&label) {
            w.hide().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Signs out of every web page: deletes the cookies of all sites, keeping the hub's own page's
/// storage. Open pages close, so they load fresh.
#[tauri::command]
pub async fn web_sign_out_all(app: AppHandle) -> Result<usize, String> {
    for (l, w) in app.webviews() {
        if l.starts_with("web:") {
            let _ = w.close();
        }
    }
    pages(|all| all.clear());
    let main = app
        .get_webview("main")
        .ok_or("The hub window isn't open.")?;
    let cookies = main.cookies().map_err(|e| e.to_string())?;
    let mut n = 0;
    for c in cookies {
        let local = c
            .domain()
            .is_some_and(|d| d.trim_start_matches('.').ends_with("localhost"));
        if !local && main.delete_cookie(c).is_ok() {
            n += 1;
        }
    }
    Ok(n)
}

/// The user agent of the hub's web pages: the web view's own, with "UEDevHub/<version>" added,
/// so the team's sites (and the link Worker in docs/link-worker.js) can tell a page in the hub
/// from one in a browser. Set by the page at startup, since only it knows the web view's own.
static USER_AGENT: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

#[tauri::command]
pub fn web_user_agent(app: AppHandle, base: String) {
    let base: String = base.chars().filter(|c| !c.is_control()).take(500).collect();
    *USER_AGENT.lock().unwrap_or_else(|e| e.into_inner()) = Some(format!(
        "{} UEDevHub/{}",
        base.trim(),
        app.package_info().version
    ));
}

/// Loads a page out of sight, so it's ready when it's shown. Does nothing for a page that's
/// already there, so a page on screen stays on screen.
#[tauri::command]
pub async fn web_preload(
    app: AppHandle,
    addon: String,
    key: String,
    url: String,
    allow: Vec<String>,
) -> Result<(), String> {
    if app.get_webview(&label(&addon, &key)).is_some() {
        return Ok(());
    }
    // Any size works: the page is placed where its slot is when it's shown.
    let bounds = Bounds {
        x: 0.0,
        y: 0.0,
        width: 1280.0,
        height: 800.0,
    };
    web_show(app, addon, key, url, allow, bounds, Some(true)).await
}

/// A picture of the page as it looks now, as JPEG. The hub shows it in the page's place while
/// something of its own is over the page, since the page itself would draw above it. Take it
/// while the page is on screen: a hidden page doesn't draw.
#[tauri::command]
pub async fn web_snapshot(
    app: AppHandle,
    addon: String,
    key: String,
) -> Result<tauri::ipc::Response, String> {
    let w = app
        .get_webview(&label(&addon, &key))
        .ok_or("The page isn't open.")?;
    let (tx, rx) = std::sync::mpsc::channel::<Result<Vec<u8>, String>>();
    w.with_webview(move |pw| capture(pw, tx))
        .map_err(|e| e.to_string())?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(std::time::Duration::from_secs(2))
            .map_err(|_| "The page didn't give a picture in time.".to_string())?
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Asks WebView2 for a JPEG of the page and sends it to `tx` once it's there. Runs on the
/// window's thread, which WebView2 needs, and doesn't wait there for the picture.
#[cfg(windows)]
fn capture(
    pw: tauri::webview::PlatformWebview,
    tx: std::sync::mpsc::Sender<Result<Vec<u8>, String>>,
) {
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG;
    use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};
    use windows::Win32::UI::Shell::SHCreateMemStream;

    let start = || -> windows::core::Result<()> {
        // SAFETY: WebView2 calls made on the window's thread, as with_webview runs them.
        unsafe {
            let view = pw.controller().CoreWebView2()?;
            let stream: IStream =
                SHCreateMemStream(None).ok_or_else(windows::core::Error::from_thread)?;
            let read = stream.clone();
            let tx2 = tx.clone();
            let done = CapturePreviewCompletedHandler::create(Box::new(move |result| {
                let bytes = result.and_then(|()| {
                    read.Seek(0, STREAM_SEEK_SET, None)?;
                    let mut all = Vec::new();
                    let mut chunk = vec![0u8; 256 * 1024];
                    loop {
                        let mut n = 0u32;
                        read.Read(chunk.as_mut_ptr().cast(), chunk.len() as u32, Some(&mut n))
                            .ok()?;
                        if n == 0 {
                            break;
                        }
                        all.extend_from_slice(&chunk[..n as usize]);
                    }
                    Ok(all)
                });
                let _ = tx2.send(bytes.map_err(|e| e.message()));
                Ok(())
            }));
            view.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
                &stream,
                &done,
            )
        }
    };
    if let Err(e) = start() {
        let _ = tx.send(Err(e.message()));
    }
}

#[cfg(not(windows))]
fn capture(
    _pw: tauri::webview::PlatformWebview,
    tx: std::sync::mpsc::Sender<Result<Vec<u8>, String>>,
) {
    let _ = tx.send(Err("Pictures of pages only work on Windows.".into()));
}

/// Hides pages without closing them, so they keep their place. `keep`: pages to leave alone, as
/// `[addon, key]`.
#[tauri::command]
pub async fn web_hide_all(app: AppHandle, keep: Vec<(String, String)>) {
    let keep: HashSet<String> = keep.iter().map(|(a, k)| label(a, k)).collect();
    for (l, w) in app.webviews() {
        if l.starts_with("web:") && !keep.contains(&l) {
            page_visible(&l, false);
            let _ = w.hide();
        }
    }
}

/// Closes an addon's pages: all of them, or the one with `key`.
#[tauri::command]
pub async fn web_close(app: AppHandle, addon: String, key: Option<String>) {
    let prefix = label(&addon, "");
    let one = key.map(|k| label(&addon, &k));
    for (l, w) in app.webviews() {
        let hit = match &one {
            Some(one) => &l == one,
            None => l.starts_with(&prefix),
        };
        if hit {
            pages(|all| all.remove(&l));
            let _ = w.close();
        }
    }
}

/// The address a page is at now, or None when it isn't open. Web apps change it without
/// loading a page, so this sees moves that `web-page` events don't.
#[tauri::command]
pub async fn web_url(app: AppHandle, addon: String, key: String) -> Option<String> {
    app.get_webview(&label(&addon, &key))?
        .url()
        .ok()
        .map(|u| u.to_string())
}

/// Back, forward, reload, going to the home address, or opening the current page in the browser.
#[tauri::command]
pub async fn web_action(
    app: AppHandle,
    addon: String,
    key: String,
    action: String,
    home: Option<String>,
) -> Result<(), String> {
    let w = app
        .get_webview(&label(&addon, &key))
        .ok_or("The page isn't open.")?;
    match action.as_str() {
        "back" => w.eval("history.back()").map_err(|e| e.to_string()),
        "forward" => w.eval("history.forward()").map_err(|e| e.to_string()),
        // A login page of another site with an expired link would only show the login again.
        "reload" => match pages(|all| {
            all.get(&label(&addon, &key))
                .filter(|p| p.away)
                .map(|p| p.home.clone())
        }) {
            Some(home) => w.navigate(home).map_err(|e| e.to_string()),
            None => w.reload().map_err(|e| e.to_string()),
        },
        "home" => {
            let home = parse_url(home.as_deref().unwrap_or_default())?;
            w.navigate(home).map_err(|e| e.to_string())
        }
        "browser" => {
            let url = w.url().map_err(|e| e.to_string())?;
            crate::open_external(&app, url.as_str())
        }
        "focus" => w.set_focus().map_err(|e| e.to_string()),
        _ => Err(format!("Unknown page action '{action}'.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn add_page(label: &str, home: &str, visible: bool) {
        pages(|all| {
            all.insert(
                label.to_string(),
                PageState {
                    home: Url::parse(home).unwrap(),
                    away: false,
                    visible,
                    stale: false,
                },
            )
        });
    }

    fn at(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn pages_left_on_a_login_start_over_after_a_login_elsewhere() {
        add_page("t1:docs", "https://docs.example.com/", false);
        add_page("t1:drive", "https://drive.example.com/", false);
        add_page("t1:signin", "https://auth.example.com/flow", true);
        // Preloaded while signed out: both end on the access login.
        assert!(page_loaded("t1:docs", &at("https://team.access.com/login")).is_empty());
        assert!(page_loaded("t1:drive", &at("https://team.access.com/login")).is_empty());
        // The login step goes to the access login and comes back: a login finished.
        assert!(page_loaded("t1:signin", &at("https://team.access.com/login")).is_empty());
        let mut back = page_loaded("t1:signin", &at("https://auth.example.com/user/"));
        back.sort_by(|a, b| a.0.cmp(&b.0));
        let back: Vec<_> = back
            .into_iter()
            .filter(|(l, _)| l.starts_with("t1:"))
            .collect();
        assert_eq!(
            back,
            vec![
                ("t1:docs".to_string(), at("https://docs.example.com/")),
                ("t1:drive".to_string(), at("https://drive.example.com/")),
            ]
        );
        // They were sent home, so showing them doesn't send them again.
        assert_eq!(page_visible("t1:docs", true), None);
    }

    #[test]
    fn a_page_that_left_while_hidden_starts_over_when_shown() {
        add_page("t2:tasks", "https://pm.example.com/", false);
        page_loaded("t2:tasks", &at("https://auth.example.com/login"));
        assert_eq!(
            page_visible("t2:tasks", true),
            Some(at("https://pm.example.com/"))
        );
        assert_eq!(page_visible("t2:tasks", true), None);
    }

    #[test]
    fn pages_on_screen_and_at_home_are_left_alone() {
        add_page("t3:open", "https://docs.example.com/", true);
        add_page("t3:home", "https://drive.example.com/", false);
        add_page("t3:other", "https://pm.example.com/", false);
        // Someone follows a link to another site in the page they're looking at.
        page_loaded("t3:open", &at("https://github.com/x"));
        assert_eq!(page_visible("t3:open", true), None);
        page_loaded("t3:home", &at("https://drive.example.com/files"));
        let back = page_loaded("t3:other", &at("https://pm.example.com/"));
        assert!(back.iter().all(|(l, _)| l != "t3:open" && l != "t3:home"));
    }

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn only_shows_https_or_local_http() {
        assert!(parse_url("https://pm.example.com").is_ok());
        assert!(parse_url("http://localhost:3000").is_ok());
        assert!(parse_url("http://pm.example.com").is_err());
        assert!(parse_url("file:///C:/x.html").is_err());
        assert!(parse_url("javascript:alert(1)").is_err());
        assert!(parse_url("not a url").is_err());
    }

    #[test]
    fn stays_on_its_site_and_allowed_hosts() {
        let home = u("https://pm.example.com/");
        let allow = vec![
            "auth.example.com".to_string(),
            "*.cloudflareaccess.com".to_string(),
        ];
        assert!(stays_inside(
            &home,
            &allow,
            &u("https://pm.example.com/issues")
        ));
        assert!(stays_inside(&home, &allow, &u("https://PM.example.com/")));
        assert!(stays_inside(
            &home,
            &allow,
            &u("https://auth.example.com/login")
        ));
        assert!(stays_inside(
            &home,
            &allow,
            &u("https://team.cloudflareaccess.com/cdn-cgi")
        ));
        assert!(stays_inside(&home, &allow, &u("about:blank")));
        assert!(!stays_inside(
            &home,
            &allow,
            &u("https://cloudflareaccess.com/")
        ));
        assert!(!stays_inside(
            &home,
            &allow,
            &u("https://evil.com/?pm.example.com")
        ));
        assert!(!stays_inside(
            &home,
            &allow,
            &u("https://pm.example.com.evil.com/")
        ));
        assert!(!stays_inside(&home, &allow, &u("http://pm.example.com/")));
        assert!(!stays_inside(&home, &allow, &u("mailto:a@example.com")));
    }

    #[test]
    fn upgrades_http_to_its_sites_only() {
        let home = u("https://pm.example.com/");
        let allow = vec!["*.example.com".to_string()];
        assert_eq!(
            https_instead(&home, &allow, &u("http://pm.example.com/auth/x?code=1")),
            Some(u("https://pm.example.com/auth/x?code=1"))
        );
        assert_eq!(
            https_instead(&home, &allow, &u("http://auth.example.com:80/")),
            Some(u("https://auth.example.com/"))
        );
        assert_eq!(https_instead(&home, &allow, &u("http://evil.com/")), None);
        assert_eq!(https_instead(&home, &allow, &u("https://evil.com/")), None);
    }

    #[test]
    fn capabilities_cover_only_the_pages_own_site() {
        assert_eq!(
            site_pattern(&u("https://pm.example.com/a/b?c")).as_deref(),
            Some("https://pm.example.com/*")
        );
        assert_eq!(
            site_pattern(&u("http://localhost:3000/")).as_deref(),
            Some("http://localhost:3000/*")
        );
        assert!(
            PAGE_PERMISSIONS
                .iter()
                .all(|p| p.starts_with("notification:allow-"))
        );
    }

    #[test]
    fn labels_are_valid_and_distinct() {
        assert_eq!(label("webviews", "tasks"), "web:webviews:tasks");
        assert_eq!(label("webviews", "my page/x:y"), "web:webviews:my-page-x-y");
        assert!(label("webviews", "tasks").starts_with(&label("webviews", "")));
        assert!(!label("webviews-x", "tasks").starts_with(&label("webviews", "")));
    }

    #[test]
    fn picks_a_free_download_name() {
        let dir = std::env::temp_dir().join(format!("hub-web-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(free_path(&dir, "a.zip"), dir.join("a.zip"));
        std::fs::write(dir.join("a.zip"), b"").unwrap();
        assert_eq!(free_path(&dir, "a.zip"), dir.join("a (1).zip"));
        assert_eq!(free_path(&dir, "../../evil.zip"), dir.join("evil.zip"));
        assert_eq!(free_path(&dir, ""), dir.join("download"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
