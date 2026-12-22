// Addon pages: loading the addons that are on for the project, and what they may use.
// The types an addon sees are in addon-api/index.d.ts; this file implements them.
import { convertFileSrc } from "@tauri-apps/api/core";
import type * as Contract from "../addon-api/index";
import { api, type AddonInfo, type Commit, type ProjectInfo, type UpdateInfo, type UpdateResult } from "./api";
import { avatar, loadAvatars } from "./avatars";
import { go, openSettings, setHidden, sidebarEntries } from "./nav";
import { busy, busyLabel, current, rerender, store, type Screen } from "./store";
import { confirmDialog, dialogOpen, errorText, h, icon, modal, plural, registerIcon, toast } from "./ui";
import { contextMenu, type MenuEntry } from "./menu";
import { pickerServices } from "./branches";
import { editorOpen } from "./screens/launch";
import { addLinkHandler, addLinkRoute, dropLinkHandlers, openLink, type LinkHandler, type LinkRoute } from "./links";
import { closeWeb, onWebNavigate, onWebNewWindow, onWebTitle, preloadWeb, retryWeb, signOutWeb, webAction, webSlot, webUrl } from "./web";

// The hub's own types must stay usable as the ones addons were promised.
type Assignable<T extends U, U> = T;
export type ContractCheck = [
  Assignable<ProjectInfo, Contract.ProjectInfo>,
  Assignable<Commit, Contract.Commit>,
  Assignable<UpdateInfo, Contract.UpdateInfo>,
  Assignable<UpdateResult, Contract.UpdateResult>,
];

interface Loaded {
  info: AddonInfo;
  pages: Record<string, Contract.AddonPage>;
  settings: Contract.AddonSettings | null;
  style: HTMLElement | null;
  deactivate?: () => void;
  projectChanged?: (reason: Contract.ProjectChange) => void;
  lookForChanges?: () => void | Promise<void>;
  branchMenu?: (row: Contract.BranchMenuRow) => Contract.MenuEntry[];
  settingsCard: Contract.AddonSettingsCard | null;
}

type PageEntry = { id: string; label: string; icon: string };

/// Pages an addon added with `hub.app.setPages`, after the ones in its addon.toml.
const extraPages = new Map<string, PageEntry[]>();

/// Every page of an addon: the ones in its addon.toml, then the ones it added.
function pagesOf(a: AddonInfo): PageEntry[] {
  return [...a.pages, ...(extraPages.get(a.id) ?? [])];
}

/// What `setPages` accepts: ids like "tasks", and labels and icons that are short strings.
function checkPages(id: string, pages: unknown): PageEntry[] {
  if (!Array.isArray(pages)) throw new Error("setPages takes a list of pages.");
  const seen = new Set(store.addons.find((a) => a.id === id)?.pages.map((p) => p.id) ?? []);
  return pages.map((p) => {
    const e = p as Partial<PageEntry>;
    if (typeof e?.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(e.id)) throw new Error(`"${String(e?.id)}" isn't a page id like "tasks".`);
    if (seen.has(e.id)) throw new Error(`There's already a page "${e.id}".`);
    seen.add(e.id);
    if (typeof e.label !== "string" || !e.label.trim()) throw new Error(`Page "${e.id}" needs a label.`);
    return { id: e.id, label: e.label.trim().slice(0, 40), icon: typeof e.icon === "string" && e.icon ? e.icon : "link" };
  });
}

type LogListener = (level: "info" | "detail", text: string) => void;

const loaded = new Map<string, Loaded>();
/// What each addon covers its pages with (`hub.app.cover`), like while a step runs.
const covers = new Map<string, HTMLElement>();

/// The cover of the addon whose page `screen` is, if it has one.
export function addonCover(screen: Screen): HTMLElement | null {
  const s = parse(screen);
  return (s && loaded.has(s.id) && covers.get(s.id)) || null;
}

/// Who listens to each addon's step log lines.
const logListeners = new Map<string, Set<LogListener>>();
/// Addons that failed to load, with why. Their pages show the error.
const failed = new Map<string, string>();
/// Loads in progress, so overlapping refreshes activate each addon only once.
const loading = new Map<string, Promise<void>>();

export function screenOf(id: string, page: string): Screen {
  return `addon:${id}:${page}`;
}

function parse(screen: Screen): { id: string; page: string } | null {
  if (!screen.startsWith("addon:")) return null;
  const [, id, page] = screen.split(":");
  return id && page ? { id, page } : null;
}

/// Where an addon's file is served. Slashes stay slashes, so the page can find its other files
/// relative to `import.meta.url`.
function url(id: string, file: string) {
  return `${convertFileSrc(id, "addon")}/${file.split("/").map(encodeURIComponent).join("/")}`;
}

function storageKey(id: string, key: string) {
  return `addon:${id}:${key}`;
}

/// The page each running step was started from, so the title bar can lead back to it.
const stepScreens = new Map<string, Screen>();
export function stepScreen(step: string): Screen | null {
  return stepScreens.get(step) ?? null;
}

function hubFor(id: string): Contract.Hub {
  return {
    // What the backend implements; it refuses addons made for another version.
    version: store.addonApi as Contract.Hub["version"],
    id,
    call: async <T>(method: string, params: Record<string, unknown> = {}, options: Contract.CallOptions = {}) => {
      const step = options.step ?? null;
      if (!step) return api.addonCall<T>(id, method, params, null);
      // The rest of the hub waits while a step runs, like it does for jobs.
      store.steps.push(step);
      stepScreens.set(step, store.screen);
      rerender();
      try {
        return await api.addonCall<T>(id, method, params, step);
      } finally {
        store.steps.splice(store.steps.indexOf(step), 1);
        if (!store.steps.includes(step)) stepScreens.delete(step);
        rerender();
      }
    },
    onLog: (fn: LogListener) => {
      let set = logListeners.get(id);
      if (!set) logListeners.set(id, (set = new Set()));
      set.add(fn);
      return () => set.delete(fn);
    },
    // Dialogs an addon builds are its own, so its stylesheet applies in them.
    ui: { h, icon, registerIcon, toast, modal: (build, onDismiss, options) => modal((close) => mark(id, build(close)), onDismiss, { dismissible: options?.dismissible !== false }), dialogOpen, confirmDialog, errorText, plural, contextMenu },
    storage: {
      get: <T>(key: string): T | null => {
        try {
          const raw = localStorage.getItem(storageKey(id, key));
          return raw === null ? null : (JSON.parse(raw) as T);
        } catch {
          return null;
        }
      },
      set: (key: string, value: unknown) => {
        try {
          if (value === null || value === undefined) localStorage.removeItem(storageKey(id, key));
          else localStorage.setItem(storageKey(id, key), JSON.stringify(value));
        } catch {
          // Storage is full or turned off: the value just isn't kept.
        }
      },
    },
    avatars: { avatar, loadAvatars },
    links: {
      register: (handler: LinkHandler) => addLinkHandler(id, handler),
      route: (route: LinkRoute) => addLinkRoute(id, route),
    },
    web: {
      slot: (key: string, url: string, options: { allow?: string[]; hidden?: boolean } = {}) =>
        webSlot(id, key, url, (options.allow ?? []).filter((a) => typeof a === "string"), options.hidden === true),
      signOutAll: () => signOutWeb(),
      preload: (key: string, url: string, options: { allow?: string[] } = {}) => preloadWeb(id, key, url, (options.allow ?? []).filter((a) => typeof a === "string")),
      back: (key: string) => webAction(id, key, "back"),
      forward: (key: string) => webAction(id, key, "forward"),
      reload: (key: string) => {
        retryWeb(id, key);
        rerender();
        return webAction(id, key, "reload").catch(() => {});
      },
      home: (key: string, url: string) => webAction(id, key, "home", url),
      openInBrowser: (key: string) => webAction(id, key, "browser"),
      close: (key?: string) => closeWeb(id, key),
      onNavigate: (key: string, fn: (url: string) => void) => onWebNavigate(id, key, fn),
      onNewWindow: (key: string, fn: (url: string) => void) => onWebNewWindow(id, key, fn),
      onTitle: (key: string, fn: (title: string) => void) => onWebTitle(id, key, fn),
      url: (key: string) => webUrl(id, key),
    },
    app: {
      busy,
      busyLabel,
      rerender,
      // A copy, so a page can't change the hub's own state by accident.
      project: () => (store.project ? Object.freeze(structuredClone(store.project)) : null),
      setBranch: (branch: string) => {
        if (store.project) store.project.branch = branch;
      },
      activePage: () => {
        const s = parse(store.screen);
        return s && s.id === id ? s.page : null;
      },
      go: (page: string) => go(screenOf(id, page)),
      cover: (el: HTMLElement | null) => {
        if (el !== null && !(el instanceof HTMLElement)) throw new Error("cover takes an element or null.");
        if ((covers.get(id) ?? null) === el) return;
        if (el) {
          el.classList.add("page-cover");
          covers.set(id, mark(id, el));
        } else covers.delete(id);
        rerender();
      },
      settings: <T>(): T | null => {
        const v = store.project?.addonSettings?.[id];
        return v === undefined ? null : (structuredClone(v) as T);
      },
      sidebarItems: () => sidebarEntries().map((e) => ({ screen: e.screen, label: e.label, hidden: e.hidden })),
      setHidden: (screens: string[]) => setHidden(screens.filter((s) => typeof s === "string")),
      setPages: (pages: { id: string; label: string; icon?: string }[]) => {
        extraPages.set(id, checkPages(id, pages));
        const s = parse(store.screen);
        const info = store.addons.find((a) => a.id === id);
        if (s && s.id === id && info && !pagesOf(info).some((p) => p.id === s.page)) store.screen = "launch";
        rerender();
      },
      revealPath: (path: string) => api.revealPath(path),
      openUrl: (url: string) => openLink(url),
      lastLookedForChanges: () => store.lookedAt || null,
      editorOpen: () => editorOpen(),
      checkUpdates: () => api.checkUpdates(id),
      branches: () => pickerServices.list(),
      switchBranch: (name: string) => pickerServices.switchBranch(String(name)),
      goToFolder: (root: string) => pickerServices.goToFolder(String(root)),
    },
  };
}

/// Counts loads, so reinstalling the same version (a local build, say) loads fresh too.
let loads = 0;

async function load(info: AddonInfo): Promise<Loaded> {
  // A new URL each time makes the addon load fresh instead of from the module cache, which
  // would otherwise keep the first copy loaded until the hub restarts.
  const v = `v=${encodeURIComponent(info.version)}&n=${++loads}`;
  const mod = await import(/* @vite-ignore */ `${url(info.id, "index.js")}?${v}`);
  const activate = mod.default as Contract.Activate | undefined;
  if (typeof activate !== "function") throw new Error("Its ui/index.js has no activate function as its default export.");
  const ui = activate(hubFor(info.id));
  let style: HTMLElement | null = null;
  if (info.hasStyle) {
    style = await addonStyle(info.id, `${url(info.id, "style.css")}?${v}`);
    document.head.append(style);
  }
  const settings = typeof ui?.settings?.render === "function" ? ui.settings : null;
  return {
    info,
    pages: ui?.pages ?? {},
    settings,
    style,
    deactivate: typeof ui?.deactivate === "function" ? () => ui.deactivate!() : undefined,
    projectChanged: typeof ui?.projectChanged === "function" ? (reason) => ui.projectChanged!(reason) : undefined,
    lookForChanges: typeof ui?.lookForChanges === "function" ? () => ui.lookForChanges!() : undefined,
    branchMenu: typeof ui?.branchMenu === "function" ? (row) => ui.branchMenu!(row) : undefined,
    settingsCard: typeof ui?.settingsCard?.render === "function" && typeof ui.settingsCard.title === "string" ? ui.settingsCard : null,
  };
}

/// Marks what an addon draws, so its stylesheet applies there and nowhere else.
function mark<T>(id: string, el: T): T {
  if (el instanceof Element) el.setAttribute("data-addon", id);
  return el;
}

/// Splits `text` at `sep` where it isn't inside brackets, parentheses or quotes.
function splitTop(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "\\") i++;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (depth === 0 && text.startsWith(sep, i)) {
      parts.push(text.slice(start, i));
      start = i + sep.length;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/// `selector` limited to elements inside `scope` (the marked element included). The selector
/// itself is matched as it is, so its ancestors may be outside: `.git-main .empty` still matches
/// when `.git-main` is the marked element, which `@scope` wouldn't allow. Specificity stays the
/// same. Pseudo-elements can't go inside `:is()`, so they're kept after it (`selectorText`
/// writes `:before` as `::before`).
export function scopeSelector(selector: string, scope: string): string {
  const inside = `:where(${scope}, ${scope} *)`;
  return splitTop(selector, ",")
    .map((s) => {
      const [base, ...pseudo] = splitTop(s.trim(), "::");
      return `:is(${base.trim() || "*"})${inside}${pseudo.map((p) => "::" + p).join("")}`;
    })
    .join(", ");
}

/// Scopes every style rule in `rules`, also those in `@media`, `@supports`, `@layer` and
/// `@container`. Rules nested in a style rule follow their parent, so they're left as they are.
function scopeRules(rules: CSSRuleList, scope: string) {
  for (const rule of [...rules]) {
    if (rule instanceof CSSStyleRule) rule.selectorText = scopeSelector(rule.selectorText, scope);
    else if (rule instanceof CSSGroupingRule) scopeRules(rule.cssRules, scope);
  }
}

/// An addon's stylesheet, scoped to what that addon draws (`[data-addon="<id>"]`: its pages,
/// cover, dialogs and settings). An addon's rules for `.btn` or `.chip` then can't restyle the
/// hub's own screens, whatever it's named or whichever page was open before. Keyframes and fonts
/// stay global; they only take effect where the addon uses them.
async function addonStyle(id: string, href: string): Promise<HTMLElement> {
  let text = "";
  try {
    text = await (await fetch(href)).text();
  } catch (e) {
    console.error(`Addon ${id}: couldn't load its style.css`, e);
  }
  // A <style> resolves url() against the hub's page, so relative ones are made absolute first.
  const base = new URL(href, location.href);
  text = text.replace(/url\((\s*)(['"]?)(?![a-z][a-z0-9+.-]*:|\/|#)([^'")]+)\2\s*\)/gi, (_, _sp, q, path) => `url(${q}${new URL(path, base).href}${q})`);
  const sheet = new CSSStyleSheet();
  try {
    sheet.replaceSync(text);
  } catch (e) {
    console.error(`Addon ${id}: its style.css doesn't parse`, e);
  }
  scopeRules(sheet.cssRules, `[data-addon="${CSS.escape(id)}"]`);
  return h("style", { "data-addon": id }, [...sheet.cssRules].map((r) => r.cssText).join("\n"));
}

/// The cards addons add to the Settings page, in addon order.
export function addonSettingsCards(): HTMLElement[] {
  return [...loaded.values()]
    .filter((l) => l.settingsCard)
    .map((l) => {
      const c = l.settingsCard!;
      let body: Node;
      try {
        body = c.render(rerender);
      } catch (e) {
        body = h("p", { class: "pre error-text" }, `${l.info.name} couldn't show this.

${errorText(e)}`);
      }
      return h("section", { class: "card", "data-addon": l.info.id }, h("h2", {}, c.title), body);
    });
}

/// Whether a loaded addon has settings of its own, for the cog in Settings > Addons.
export function hasAddonSettings(id: string): boolean {
  return !!loaded.get(id)?.settings;
}

/// Shows an addon's settings in a dialog. The addon redraws them itself after a change.
export function openAddonSettings(id: string) {
  const l = loaded.get(id);
  if (!l?.settings) return;
  const settings = l.settings;
  void modal<void>((close) => {
    const body = h("div", { class: "col gap" });
    const draw = () => {
      try {
        body.replaceChildren(mark(id, settings.render(draw, () => close())));
      } catch (e) {
        console.error(`Addon ${id}:`, e);
        body.replaceChildren(h("p", { class: "pre error-text" }, `${l.info.name} couldn't show its settings.\n\n${errorText(e)}`));
      }
    };
    draw();
    return h(
      "div",
      { class: "card wide col gap" },
      h("h2", {}, `${l.info.name} settings`),
      body,
      h("div", { class: "actions end" }, h("button", { class: "btn primary", onclick: () => close() }, "Done")),
    );
  }, undefined);
}

/// Lets the addon clean up, then forgets it. `activate` runs again if it's turned on again.
function release(l: Loaded) {
  if (l.deactivate) safely(l.info.id, l.deactivate);
  forgetParts(l.info.id);
  l.style?.remove();
  void closeWeb(l.info.id);
}

/// After an install, so the next refresh loads the new files even when the version is the same.
export function forgetLoaded(id: string) {
  unload(id);
}

/// Link handlers and the cover an addon added go with it.
function forgetParts(id: string) {
  dropLinkHandlers(id);
  covers.delete(id);
}

function unload(id: string) {
  const l = loaded.get(id);
  if (l) release(l);
  forgetParts(id);
  logListeners.delete(id);
  extraPages.delete(id);
  loaded.delete(id);
  failed.delete(id);
}

/// Reads which addons are installed and on, loads the new ones and unloads the rest. Leaves an
/// addon page that's no longer there for Launch.
export async function refreshAddons() {
  const gen = store.gen;
  const state = await api.addonsList().catch(() => null);
  if (!current(gen)) return;
  store.addons = state?.installed ?? [];
  const on = new Map(store.addons.filter((a) => a.enabled).map((a) => [a.id, a]));
  for (const id of [...loaded.keys(), ...failed.keys()]) {
    const info = on.get(id);
    if (!info || info.version !== (loaded.get(id)?.info.version ?? "")) unload(id);
  }
  await Promise.all([...on.values()].filter((a) => !loaded.has(a.id) && !failed.has(a.id)).map(startLoad));
  const s = parse(store.screen);
  const open = s && on.get(s.id);
  if (s && !(open && pagesOf(open).some((p) => p.id === s.page))) store.screen = "launch";
  rerender();
}

/// Drops the log listeners an addon added while loading, unless a loaded copy still uses them,
/// so the next activation doesn't get each line twice.
function forgetLogListeners(id: string) {
  if (!loaded.has(id)) logListeners.delete(id);
}

function startLoad(a: AddonInfo): Promise<void> {
  const running = loading.get(a.id);
  if (running) return running;
  const p = (async () => {
    try {
      const l = await load(a);
      // Turned off or updated while it loaded: let it go again.
      const now = store.addons.find((x) => x.id === a.id);
      if (now?.enabled && now.version === a.version) loaded.set(a.id, l);
      else {
        release(l);
        extraPages.delete(a.id);
        forgetLogListeners(a.id);
      }
    } catch (e) {
      failed.set(a.id, errorText(e));
      // Its pages show why, but an addon whose pages come from the project has none yet.
      console.error(`Addon ${a.id} couldn't be loaded`, e);
      toast(`${a.name} couldn't be loaded: ${errorText(e)}`, "error");
      forgetLogListeners(a.id);
      if (!loaded.has(a.id)) forgetParts(a.id);
    } finally {
      loading.delete(a.id);
    }
  })();
  loading.set(a.id, p);
  return p;
}

/// Sidebar entries for the pages of addons that are on.
export function addonNavItems(): { screen: Screen; icon: string; label: string }[] {
  return store.addons.filter((a) => a.enabled).flatMap((a) => pagesOf(a).map((p) => ({ screen: screenOf(a.id, p.id), icon: p.icon, label: p.label })));
}

function errorPage(title: string, text: string) {
  return h(
    "main",
    { class: "main narrow" },
    h("header", { class: "page-head" }, h("h1", {}, title)),
    h("section", { class: "card" }, h("p", { class: "pre" }, text), h("button", { class: "btn", onclick: () => openSettings() }, "Open Settings")),
  );
}

export function addonScreen(screen: Screen): HTMLElement {
  const s = parse(screen);
  const info = s && store.addons.find((a) => a.id === s.id);
  if (!s || !info) return errorPage("Addon", "This addon isn't installed anymore.");
  const why = failed.get(s.id);
  if (why) return errorPage(info.name, `${info.name} couldn't be loaded. Try updating or reinstalling it in Settings > Addons.\n\n${why}`);
  const l = loaded.get(s.id);
  if (!l) return h("main", { class: "main" }, h("p", { class: "muted" }, `Loading ${info.name}...`));
  const page = l.pages[s.page];
  if (!page) return errorPage(info.name, `${info.name} is missing its page "${s.page}". Try updating or reinstalling it in Settings > Addons.`);
  try {
    return mark(s.id, page.render());
  } catch (e) {
    return errorPage(info.name, `${info.name} hit an error while drawing its page.\n\n${errorText(e)}`);
  }
}

function safely(id: string, f: () => void) {
  try {
    f();
  } catch (e) {
    toast(`${store.addons.find((a) => a.id === id)?.name ?? id}: ${errorText(e)}`, "error");
  }
}

export function enterAddon(screen: Screen) {
  const s = parse(screen);
  const page = s && loaded.get(s.id)?.pages[s.page];
  if (s && page?.enter) safely(s.id, () => page.enter!());
}

/// A log line from one of the addon's steps.
export function addonLog(id: string, level: string, text: string) {
  for (const fn of logListeners.get(id) ?? []) safely(id, () => fn(level === "detail" ? "detail" : "info", text));
}

/// Another project was opened.
export function resetAddons() {
  for (const [id, l] of loaded) for (const page of Object.values(l.pages)) if (page.reset) safely(id, () => page.reset!());
  projectChangedAddons("project");
}

/// The title bar's Refresh looked at the server: each addon looks again at what it shows from there
/// (see `AddonUi.lookForChanges`). Settles when all have, whether or not they managed.
export async function lookForChangesAddons() {
  await Promise.all(
    [...loaded].map(async ([id, l]) => {
      if (!l.lookForChanges) return;
      try {
        await l.lookForChanges();
      } catch (e) {
        toast(`${store.addons.find((a) => a.id === id)?.name ?? id}: ${errorText(e)}`, "error");
      }
    }),
  );
}

/// Something about the project changed (see `AddonUi.projectChanged`).
export function projectChangedAddons(reason: Contract.ProjectChange) {
  for (const [id, l] of loaded) if (l.projectChanged) safely(id, () => l.projectChanged!(reason));
}

/// What enabled addons add to the menu of a row in the branch and folder list.
export function addonBranchMenu(row: Contract.BranchMenuRow): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const [id, l] of loaded) {
    if (!l.branchMenu) continue;
    let entries: unknown = [];
    safely(id, () => (entries = l.branchMenu!(Object.freeze({ ...row }))));
    if (!Array.isArray(entries)) continue;
    const mine: MenuEntry[] = [];
    for (const e of entries as Contract.MenuEntry[]) {
      if (e === "separator") mine.push(e);
      else if (e && typeof e.label === "string" && typeof e.onClick === "function") {
        const click = e.onClick;
        mine.push({ label: e.label.slice(0, 80), disabled: !!e.disabled, danger: !!e.danger, onClick: () => safely(id, click) });
      }
    }
    if (mine.length) out.push("separator", ...mine);
  }
  return out;
}

/// How often the open hub looks for newer official addons, besides when a project opens.
const AUTO_UPDATE_EVERY_MS = 60 * 60_000;
/// How soon it tries again when an update had to wait, like for a helper that was busy.
const AUTO_UPDATE_RETRY_MS = 60_000;
const MAX_FAILED_RUNS = 10;
let autoUpdating = false;
let autoUpdateRetry: number | undefined;
let failedRuns = 0;

/// Updates the installed official addons to their newest version, without asking. Waits while
/// something runs or a dialog is open, and leaves the addon whose page is shown for later, so
/// nothing changes under the person's hands; what had to wait is tried again a minute later.
/// Addons installed from disk stay as they are.
export async function autoUpdateAddons() {
  window.clearTimeout(autoUpdateRetry);
  autoUpdateRetry = undefined;
  if (autoUpdating || !store.project) return;
  let again = true;
  if (!busy() && !dialogOpen()) {
    autoUpdating = true;
    try {
      const open = parse(store.screen)?.id;
      const r = await api.addonsAutoUpdate(open ? [open] : []);
      // An update that keeps failing (not just waiting) goes back to the hourly check.
      failedRuns = r.failed.length > 0 ? failedRuns + 1 : 0;
      again = (r.failed.length > 0 && failedRuns < MAX_FAILED_RUNS) || r.waiting.length > 0;
      if (r.updated.length > 0) {
        for (const u of r.updated) forgetLoaded(u.id);
        await refreshAddons();
        toast(r.updated.length === 1 ? `Updated ${r.updated[0].name} to ${r.updated[0].version}.` : `Updated ${r.updated.map((u) => `${u.name} to ${u.version}`).join(", ")}.`);
      }
    } catch {
      // Can't reach the list: the next hourly check tries again. The hub's log says why.
      again = false;
    } finally {
      autoUpdating = false;
    }
  }
  if (again) autoUpdateRetry = window.setTimeout(() => void autoUpdateAddons(), AUTO_UPDATE_RETRY_MS);
}

window.setInterval(() => void autoUpdateAddons(), AUTO_UPDATE_EVERY_MS);

/// Installs the project's default addons that are missing, without asking: only official
/// addons install this way, and each person can still turn one off in Settings > Addons, which
/// is remembered for the project. When installing isn't possible, Settings > Addons says so.
export async function installDefaults() {
  store.addonNotice = null;
  try {
    const o = await api.addonDefaultOffers();
    const missing = [...o.missing];
    if (o.offer.length > 0) {
      const r = await api.addonInstallDefaults(o.offer.map((a) => a.id), true);
      if (r.installed.length > 0) {
        toast(`Installed ${r.installed.join(", ")}, which this project uses. You can turn ${r.installed.length === 1 ? "it" : "them"} off in Settings > Addons.`);
        await refreshAddons();
      }
      missing.push(...r.missing);
    }
    if (missing.length > 0) {
      const [id, why] = missing[0];
      const name = store.addons.find((a) => a.id === id)?.name ?? id;
      const more = missing.length > 1 ? ` (and ${plural(missing.length - 1, "other addon")})` : "";
      store.addonNotice = `This project uses the addon ${name}${more}, but it couldn't be installed. ${why} Install it from a zip below.`;
      rerender();
    }
  } catch (e) {
    store.addonNotice = errorText(e);
  }
}
