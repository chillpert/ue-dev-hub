// Web pages inside the hub: native webviews placed over empty "slot" elements of addon pages.
//
// A native webview always draws above the hub's own page, so it's hidden while anything of the
// hub's would be under it: dialogs, menus, the busy overlay. Toasts move to the sidebar instead.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { rerender, store } from "./store";
import { errorText, h, toast } from "./ui";

interface Shown {
  id: string;
  bounds: string;
}

/// What's on screen now, so unchanged repaints don't call the backend.
let shown: Shown | null = null;
/// Pages that couldn't open, with why, shown in their slot.
const errors = new Map<string, string>();
let queued = false;

const id = (addon: string, key: string) => `${addon}\u0000${key}`;

/// The element an addon page puts where the web page goes. It fills its parent's free space.
export function webSlot(addon: string, key: string, url: string, allow: string[], hidden = false): HTMLElement {
  const why = errors.get(id(addon, key));
  return h(
    "div",
    { class: "web-slot", "data-addon": addon, "data-key": key, "data-url": url, "data-allow": JSON.stringify(allow), "data-hidden": hidden ? "1" : undefined },
    why && h("div", { class: "web-error col gap" }, h("strong", {}, "This page couldn't be opened."), h("p", { class: "muted pre" }, why)),
  );
}

/// Listeners of each page's loads, from `hub.web.onNavigate`.
const navListeners = new Map<string, Set<(url: string) => void>>();

/// Calls `fn` with the address each time the page finishes loading one. Returns a function that
/// stops listening.
export function onWebNavigate(addon: string, key: string, fn: (url: string) => void): () => void {
  const k = id(addon, key);
  let set = navListeners.get(k);
  if (!set) navListeners.set(k, (set = new Set()));
  set.add(fn);
  return () => set.delete(fn);
}

/// Takers of each page's new windows, from `hub.web.onNewWindow`. They stay until removed or the
/// addon is turned off, since the page may close and open again.
const newWindowTakers = new Map<string, Set<(url: string) => void>>();

/// Calls `fn` with the address of each link on the page's own sites that asks for a new window,
/// instead of opening it in place. Returns a function that stops it.
export function onWebNewWindow(addon: string, key: string, fn: (url: string) => void): () => void {
  const k = id(addon, key);
  let set = newWindowTakers.get(k);
  if (!set) newWindowTakers.set(k, (set = new Set()));
  if (set.size === 0) void invoke("web_take_new_windows", { addon, key, take: true }).catch(() => {});
  set.add(fn);
  return () => {
    if (!set.delete(fn) || set.size > 0 || newWindowTakers.get(k) !== set) return;
    newWindowTakers.delete(k);
    void invoke("web_take_new_windows", { addon, key, take: false }).catch(() => {});
  };
}

/// Each page's last title, and who wants to hear when it changes. Listeners stay, like the
/// takers of new windows, until removed or the addon is turned off.
const titles = new Map<string, string>();
const titleListeners = new Map<string, Set<(title: string) => void>>();

/// Calls `fn` with the page's title now, if it has one, and each time it changes.
export function onWebTitle(addon: string, key: string, fn: (title: string) => void): () => void {
  const k = id(addon, key);
  let set = titleListeners.get(k);
  if (!set) titleListeners.set(k, (set = new Set()));
  set.add(fn);
  const now = titles.get(k);
  if (now !== undefined) fn(now);
  return () => set.delete(fn);
}

/// The address the page is at now, or null when it isn't open.
export function webUrl(addon: string, key: string): Promise<string | null> {
  return invoke<string | null>("web_url", { addon, key });
}

/// Anything of the hub's that would be under the page in `slot`. A slot inside a dialog shows
/// above everything up to that dialog.
function covered(slot: HTMLElement): boolean {
  if (store.swapperOpen && !slot.closest(".backdrop")) return true;
  // The branch and folder list opens over the page from the sidebar.
  if (!slot.closest(".backdrop") && document.querySelector("#app .bp-drop, #app .bp-palette-wrap")) return true;
  if (!slot.closest(".backdrop") && document.querySelector("#app .page-cover")) return true;
  const host = [...document.body.children].find((el) => el.contains(slot));
  let above = false;
  for (const el of document.body.children) {
    if (el === host) {
      above = true;
      continue;
    }
    if (!above && host && host.id !== "app") continue;
    if (el.id === "app" || el.classList.contains("toast")) continue;
    if (el instanceof HTMLScriptElement || el instanceof HTMLStyleElement || el instanceof HTMLLinkElement) continue;
    // Kept around but hidden.
    if (el instanceof HTMLElement && (el.hidden || getComputedStyle(el).display === "none")) continue;
    return true;
  }
  return false;
}

function hideAll() {
  if (!shown) return;
  shown = null;
  invoke("web_hide_all", { keep: [] }).catch(() => {});
}

function sync() {
  queued = false;
  // The last slot is the topmost: one in a dialog wins over the page under it.
  const slots = document.querySelectorAll<HTMLElement>(".web-slot");
  const slot = slots[slots.length - 1];
  document.body.classList.toggle("web-open", !!slot);
  if (!slot || covered(slot)) return hideAll();
  const addon = slot.dataset.addon!;
  const key = slot.dataset.key!;
  const url = slot.dataset.url!;
  if (errors.has(id(addon, key))) return hideAll();
  const r = slot.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return hideAll();
  const bounds = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  const hidden = slot.dataset.hidden === "1";
  const now: Shown = { id: id(addon, key), bounds: JSON.stringify(bounds) + (hidden ? " hidden" : "") };
  if (shown && shown.id === now.id && shown.bounds === now.bounds) return;
  const switching = shown && shown.id !== now.id;
  const wasShown = !!shown && !shown.bounds.endsWith(" hidden");
  shown = now;
  const allow = JSON.parse(slot.dataset.allow ?? "[]") as string[];
  (async () => {
    // Another page stays hidden behind this one, keeping its place.
    if (switching) await invoke("web_hide_all", { keep: [[addon, key]] });
    await invoke("web_show", { addon, key, url, allow, bounds, hidden });
    // A page that just came on screen gets the keyboard. Pages without it count as unfocused
    // even after a click, and Chromium refuses security keys and passkeys to unfocused pages.
    if (!hidden && (switching || !wasShown)) await invoke("web_action", { addon, key, action: "focus", home: null });
  })().catch((e) => {
    errors.set(id(addon, key), errorText(e));
    shown = null;
    rerender();
  });
}

/// Places the web page again, after a repaint, resize or dialog. At most once per frame.
export function syncWeb() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(sync);
}

export function webAction(addon: string, key: string, action: "back" | "forward" | "reload" | "home" | "browser" | "focus", home?: string) {
  return invoke<void>("web_action", { addon, key, action, home: home ?? null });
}

/// Closes an addon's pages (all, or one), e.g. when it's turned off or another project opens.
export function closeWeb(addon: string, key?: string) {
  const hit = (k: string) => k.startsWith(`${addon}\u0000`) && (key === undefined || k === id(addon, key));
  for (const k of [...navListeners.keys()]) if (hit(k)) navListeners.delete(k);
  for (const k of [...titles.keys()]) if (hit(k)) titles.delete(k);
  // Titles and taking new windows are the addon's choice for a key, kept while its page closes
  // and opens again. They end when the addon is turned off.
  if (key === undefined) for (const k of [...titleListeners.keys()]) if (hit(k)) titleListeners.delete(k);
  if (key === undefined)
    for (const k of [...newWindowTakers.keys()])
      if (hit(k)) {
        newWindowTakers.delete(k);
        void invoke("web_take_new_windows", { addon, key: k.slice(addon.length + 1), take: false }).catch(() => {});
      }
  if (shown?.id.startsWith(`${addon}\u0000`) && (key === undefined || shown.id === id(addon, key))) shown = null;
  for (const k of [...errors.keys()]) if (k.startsWith(`${addon}\u0000`) && (key === undefined || k === id(addon, key))) errors.delete(k);
  return invoke<void>("web_close", { addon, key: key ?? null }).catch(() => {});
}

/// Loads a page out of sight, so it's ready when its slot shows. A page that's open stays as it is.
export function preloadWeb(addon: string, key: string, url: string, allow: string[]): Promise<void> {
  return invoke<void>("web_preload", { addon, key, url, allow });
}

/// Signs out of every web page by deleting their cookies, and closes them so they load fresh.
export async function signOutWeb(): Promise<void> {
  shown = null;
  errors.clear();
  navListeners.clear();
  titles.clear();
  await invoke<number>("web_sign_out_all");
  syncWeb();
}

/// Forgets why a page failed, so the next repaint tries again.
export function retryWeb(addon: string, key: string) {
  errors.delete(id(addon, key));
}

export function initWeb() {
  // Pages in the hub say so in their user agent, so a site can tell them from a browser.
  void invoke("web_user_agent", { base: navigator.userAgent }).catch(() => {});
  window.addEventListener("resize", syncWeb);
  // Dialogs, menus and overlays are added to <body>.
  new MutationObserver(syncWeb).observe(document.body, { childList: true });
  listen<{ addon: string; key: string; url: string }>("web-page", (e) => {
    for (const fn of navListeners.get(id(e.payload.addon, e.payload.key)) ?? []) {
      try {
        fn(e.payload.url);
      } catch (err) {
        console.error(err);
      }
    }
  });
  listen<{ addon: string; key: string; text: string }>("web-new-window", (e) => {
    for (const fn of newWindowTakers.get(id(e.payload.addon, e.payload.key)) ?? []) {
      try {
        fn(e.payload.text);
      } catch (err) {
        console.error(err);
      }
    }
  });
  listen<{ addon: string; key: string; text: string }>("web-title", (e) => {
    const k = id(e.payload.addon, e.payload.key);
    titles.set(k, e.payload.text);
    for (const fn of titleListeners.get(k) ?? []) {
      try {
        fn(e.payload.text);
      } catch (err) {
        console.error(err);
      }
    }
  });
  listen<{ addon: string; path: string | null; ok: boolean }>("web-download", (e) => {
    const name = e.payload.path?.split(/[\\/]/).pop();
    if (e.payload.ok) toast(name ? `Downloaded ${name} to your Downloads folder.` : "Download finished.");
    else toast(name ? `Downloading ${name} failed.` : "A download failed.", "error");
  });
}
