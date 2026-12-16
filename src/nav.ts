// Moving between screens, and the sidebar with the project swapper.
import { api, type Link } from "./api";
import { problemCount, rerender, store, type Screen, jobRunning, screenForJob } from "./store";
import { errorText, h, hue, icon, toast } from "./ui";
import { openLinkOr } from "./links";
import { branchControl } from "./branches";

const enterHooks: Partial<Record<Screen, () => void>> = {};

export function onEnter(screen: Screen, fn: () => void) {
  enterHooks[screen] = fn;
}

let leaveLaunch: () => void = () => {};
export function onLeaveLaunch(fn: () => void) {
  leaveLaunch = fn;
}

let enterAddon: (screen: Screen) => void = () => {};
export function onEnterAddon(fn: (screen: Screen) => void) {
  enterAddon = fn;
}

// Settings is a dialog over the page you're on, not a page of its own.
let settingsDialog = { open: () => {}, close: () => {} };
export function setSettingsDialog(open: () => void, close: () => void) {
  settingsDialog = { open, close };
}

/// Opens Settings over the screen you're on; closing it leaves you there.
export function openSettings() {
  settingsDialog.open();
}

let addonItems: () => { screen: Screen; icon: string; label: string }[] = () => [];
export function setAddonNavItems(fn: typeof addonItems) {
  addonItems = fn;
}

/// Shows the sidebar with or without its labels, and remembers it on this computer.
export function toggleSidebar() {
  store.sidebarCollapsed = !store.sidebarCollapsed;
  try {
    localStorage.setItem("hub:sidebar-collapsed", store.sidebarCollapsed ? "1" : "0");
  } catch {
    // Storage is off: it's only remembered until the hub closes.
  }
  rerender();
}

export type SidebarEntry = { screen: Screen; label: string; icon: string; hidden: boolean };

/// One row of the sidebar: a page, or a separator with an optional heading. `token` is how it's
/// stored. `missing` marks a page in the saved order that isn't there now, like a turned-off
/// addon: it isn't shown, but keeps its place for when it's back.
export type SidebarItem =
  | ({ kind: "screen"; token: string; missing?: false } & SidebarEntry)
  | { kind: "sep"; token: string; label: string; missing?: false }
  | { kind: "missing"; token: string; missing: true };

function screens(): { screen: Screen; label: string; icon: string }[] {
  return [
    { screen: "launch", label: "Launch", icon: "launch" },
    { screen: "package", label: "Package", icon: "package" },
    { screen: "builds", label: "Builds", icon: "builds" },
    { screen: "test", label: "Test a map", icon: "map" },
    { screen: "report", label: "Report a problem", icon: "bug" },
    { screen: "tools", label: "Tools", icon: "tools" },
    ...addonItems(),
  ];
}

/// Every sidebar entry that can be hidden, in sidebar order, with whether it's hidden now.
export function sidebarEntries(): SidebarEntry[] {
  return sidebarLayout().flatMap((i) => (i.kind === "screen" ? [i] : []));
}

/// The sidebar in this person's order, or the team's from ue-dev-hub.toml, separators included.
/// Pages the order doesn't know yet (a new addon) go at the end.
export function sidebarLayout(): SidebarItem[] {
  const hidden = new Set(store.prefs?.hidden ?? []);
  const all = new Map(screens().map((e) => [e.screen as string, e]));
  const order = store.prefs?.sidebar ?? store.project?.sidebarOrder ?? [...all.keys()];
  const placed = new Set<string>();
  const out: SidebarItem[] = [];
  for (const token of order) {
    if (token === "sep" || token.startsWith("sep:")) {
      out.push({ kind: "sep", token, label: token.slice(4) });
    } else if (!placed.has(token)) {
      placed.add(token);
      const e = all.get(token);
      out.push(e ? { kind: "screen", token, ...e, hidden: hidden.has(token) } : { kind: "missing", token, missing: true });
    }
  }
  for (const [token, e] of all) if (!placed.has(token)) out.push({ kind: "screen", token, ...e, hidden: hidden.has(token) });
  return out;
}

/// Saves which sidebar entries this person hides for the open project.
export async function setHidden(screens: string[]) {
  const unique = [...new Set(screens)];
  await api.setHidden(unique);
  if (store.prefs) store.prefs.hidden = unique;
  rerender();
}

/// Saves the sidebar's order and what it hides for the open project. Null order is the built-in one.
export async function saveSidebar(items: SidebarItem[] | null) {
  const order = items?.map((i) => i.token) ?? null;
  const hidden = items?.flatMap((i) => (i.kind === "screen" && i.hidden ? [i.token] : [])) ?? [];
  // Shown at once; a failed save is reported and put back from what's stored.
  if (store.prefs) {
    store.prefs.sidebar = order;
    store.prefs.hidden = hidden;
  }
  rerender();
  try {
    await Promise.all([api.setSidebarOrder(order), api.setHidden(hidden)]);
  } catch (e) {
    toast(errorText(e), "error");
    store.prefs = await api.getPrefs().catch(() => store.prefs);
    rerender();
  }
}

export function go(screen: Screen) {
  settingsDialog.close();
  if (screen !== "launch") leaveLaunch();
  store.screen = screen;
  store.swapperOpen = false;
  if (screen.startsWith("addon:")) enterAddon(screen);
  else enterHooks[screen]?.();
  rerender();
  document.querySelector(".main")?.scrollTo({ top: 0 });
}

export function linkIcon(l: Link): string {
  if (l.icon && ["docs", "tasks", "drive", "lock", "chat", "link"].includes(l.icon)) return l.icon;
  const t = `${l.label} ${l.url}`.toLowerCase();
  if (t.includes("doc") || t.includes("wiki")) return "docs";
  if (t.includes("lock")) return "lock";
  if (t.includes("drive") || t.includes("dropbox") || t.includes("sharepoint") || t.includes("onedrive")) return "drive";
  if (t.includes("task") || t.includes("issue") || t.includes("board") || t.includes("jira") || t.includes("linear")) return "tasks";
  if (t.includes("discord") || t.includes("slack") || t.includes("chat")) return "chat";
  return "link";
}

let switchProject: (root: string) => Promise<void> = async () => {};
let addProject: () => Promise<void> = async () => {};

export function setProjectHandlers(onSwitch: (root: string) => Promise<void>, onAdd: () => Promise<void>) {
  switchProject = onSwitch;
  addProject = onAdd;
}

function tileColor(color: string | null, name: string) {
  return color ?? `hsl(${hue(name)} 62% 50%)`;
}

/// The project's picture from `project.image`, or its first letter on its color. A picture sits
/// on the project's color only when the team set one, so a logo with a transparent background
/// shows as it is.
function projectTile(e: { image: string | null; color: string | null; displayName: string }, small: boolean, missing = false) {
  const cls = `project-tile${small ? " small" : ""}`;
  if (e.image && !missing) return h("span", { class: `${cls} has-image`, style: e.color ? `background: ${e.color}` : "" }, h("img", { src: e.image, alt: "" }));
  return h("span", { class: cls, style: `background: ${missing ? "#3a4252" : tileColor(e.color, e.displayName)}` }, e.displayName[0]?.toUpperCase() ?? "?");
}

function swapper() {
  const p = store.project!;
  const collapsed = store.sidebarCollapsed;
  const button = h(
    "button",
    {
      class: "swapper",
      "aria-label": "Switch project",
      title: collapsed ? `${p.displayName} · UE ${p.engineVersion}` : undefined,
      "aria-expanded": store.swapperOpen ? "true" : "false",
      onclick: async () => {
        store.swapperOpen = !store.swapperOpen;
        rerender();
        if (store.swapperOpen) {
          store.projects = await api.listProjects().catch(() => store.projects);
          rerender();
        }
      },
    },
    projectTile(p, false),
    !collapsed &&
      h(
        "span",
        { class: "col grow min0" },
        h("span", { class: "strong ellipsis" }, p.displayName),
        h("span", { class: "muted small ellipsis" }, `UE ${p.engineVersion}`),
      ),
    !collapsed && icon("updown", 16),
  );

  const menu =
    store.swapperOpen &&
    h(
      "div",
      { class: "swapper-menu", role: "menu" },
      ...store.projects.map((e) =>
        h(
          "div",
          { class: `swapper-item ${e.selected ? "on" : ""}`, role: "menuitem" },
          h(
            "button",
            {
              class: "swapper-pick",
              disabled: e.missing,
              title: e.root,
              onclick: async () => {
                store.swapperOpen = false;
                if (!e.selected) await switchProject(e.root);
                rerender();
              },
            },
            projectTile(e, true, e.missing),
            h(
              "span",
              { class: "col grow min0" },
              h("span", { class: "ellipsis" }, e.displayName),
              h("span", { class: "muted small ellipsis" }, e.missing ? "Folder not found" : `${e.branch ?? "?"} · UE ${e.engineVersion}`),
            ),
            e.selected && icon("check", 16),
          ),
          !e.selected &&
            h(
              "button",
              {
                class: "icon-btn",
                title: "Remove from this list (doesn't delete anything)",
                "aria-label": `Remove ${e.displayName} from the list`,
                onclick: async () => {
                  try {
                    await api.removeProject(e.root);
                    store.projects = await api.listProjects();
                  } catch (err) {
                    toast(errorText(err), "error");
                  }
                  rerender();
                },
              },
              icon("x", 14),
            ),
        ),
      ),
      h(
        "button",
        {
          class: "swapper-add",
          onclick: async () => {
            store.swapperOpen = false;
            rerender();
            await addProject();
          },
        },
        icon("plus", 16),
        "Add a project...",
      ),
    );

  return h("div", { class: "swapper-wrap" }, button, menu);
}

/// The pages and separators to draw: no separator first, last, or right after another (a run
/// keeps its last one, so a heading wins over a plain line placed before it).
function sidebarRows(shows: (s: Screen) => boolean) {
  type Row = Extract<SidebarItem, { kind: "screen" | "sep" }>;
  const out: Row[] = [];
  let sep: Row | null = null;
  for (const i of sidebarLayout()) {
    if (i.kind === "sep") sep = i;
    else if (i.kind === "screen" && shows(i.screen)) {
      if (sep && out.length > 0) out.push(sep);
      sep = null;
      out.push(i);
    }
  }
  return out;
}

function navItem(screen: Screen, ic: string, label: string, badge?: Node | false) {
  const on = store.screen === screen;
  return h(
    "a",
    {
      href: "#",
      class: `nav ${on ? "on" : ""}`,
      "aria-current": on ? "page" : undefined,
      "aria-label": label,
      title: store.sidebarCollapsed ? label : undefined,
      onclick: (e: Event) => {
        e.preventDefault();
        go(screen);
      },
    },
    icon(ic, 18),
    h("span", { class: "grow nav-label" }, label),
    badge,
  );
}

export function sidebar() {
  const p = store.project!;
  const running = jobRunning() ? screenForJob(store.job!.snapshot.kind) : null;
  const busy = (s: Screen) =>
    (running === s && h("span", { class: "spinner small", title: "Running" })) ||
    (s === "builds" && store.downloading && h("span", { class: "spinner small", title: "Downloading builds" }));
  const problems = problemCount();
  const setupOn = store.screen === "setup";
  const collapsed = store.sidebarCollapsed;
  const hidden = new Set(store.prefs?.hidden ?? []);
  // The open page stays in the list even when hidden, so it's clear where you are.
  const shows = (s: Screen) => !hidden.has(s) || store.screen === s;
  const setupText = store.checking ? "Checking setup..." : problems > 0 ? `${problems} setup problem${problems > 1 ? "s" : ""}` : "Setup is complete";
  return h(
    "aside",
    { class: `sidebar ${collapsed ? "collapsed" : ""}` },
    h("div", { class: "col gap-s" }, swapper(), branchControl()),
    h(
      "nav",
      { class: "col gap-2", "aria-label": "Main" },
      ...sidebarRows(shows).map((i) =>
        i.kind === "sep"
          ? h("div", { class: `nav-sep ${i.label && !collapsed ? "labeled" : ""}`, role: "separator", title: collapsed && i.label ? i.label : undefined }, !collapsed && i.label ? h("span", { class: "section-label" }, i.label) : null)
          : navItem(i.screen, i.icon, i.label, busy(i.screen)),
      ),
    ),
    p.links.length > 0 &&
      h(
        "div",
        { class: "col gap-2" },
        !collapsed && h("div", { class: "section-label" }, "Project links"),
        ...p.links.map((l) =>
          h(
            "a",
            {
              href: l.url,
              class: "nav link",
              title: collapsed ? `${l.label} (${l.url})` : l.url,
              "aria-label": l.label,
              onclick: (e: Event) => {
                e.preventDefault();
                openLinkOr(l.url);
              },
            },
            icon(linkIcon(l), 17),
            h("span", { class: "grow ellipsis nav-label" }, l.label),
            !collapsed && icon("external", 13),
          ),
        ),
      ),
    h("div", { class: "grow" }),
    h(
      "div",
      { class: "col gap-2" },
      h(
        "a",
        {
          href: "#",
          class: `nav ${setupOn ? "on" : ""}`,
          "aria-label": setupText,
          title: collapsed ? setupText : undefined,
          onclick: (e: Event) => {
            e.preventDefault();
            go("setup");
          },
        },
        h("span", { class: "dot-wrap" }, h("span", { class: `dot ${store.checking ? "" : problems > 0 ? "error" : "ok"}` })),
        h("span", { class: "grow nav-label" }, setupText),
      ),
      h(
        "a",
        {
          href: "#",
          class: "nav",
          "aria-label": "Settings",
          "aria-haspopup": "dialog",
          title: collapsed ? "Settings" : undefined,
          onclick: (e: Event) => {
            e.preventDefault();
            openSettings();
          },
        },
        icon("settings", 18),
        h("span", { class: "grow nav-label" }, "Settings"),
      ),
      h(
        "button",
        {
          class: "nav sidebar-toggle",
          title: collapsed ? "Show labels (Ctrl+B)" : "Show only icons (Ctrl+B)",
          "aria-label": collapsed ? "Expand the sidebar" : "Collapse the sidebar",
          "aria-expanded": collapsed ? "false" : "true",
          onclick: toggleSidebar,
        },
        icon(collapsed ? "sidebar-expand" : "sidebar-collapse", 18),
        h("span", { class: "grow nav-label" }, "Collapse"),
      ),
    ),
  );
}
