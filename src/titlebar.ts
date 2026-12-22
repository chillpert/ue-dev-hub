// The bar across the top of the window: the project and the branch, and on Windows, where the hub
// draws its own frame (tauri.windows.conf.json turns the system's off), the window's buttons and
// the room to drag it by. Elsewhere the system's title bar stays above it.
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { lookForChangesAddons, stepScreen } from "./addons";
import { branchControl } from "./branches";
import { go, projectSwitcher } from "./nav";
import { api } from "./api";
import { lookForBuilds } from "./screens/builds";
import { editorOpen, flowStep, incomingNews, loadHome, lookingAtServer, serverError, updateNow, watchEditor } from "./screens/launch";
import { busy, busyLabel, jobRunning, rerender, screenForJob, store, type Screen } from "./store";
import { h, icon, isWindows, plural } from "./ui";

let maximized = false;

/// Whether the hub draws the window's frame.
function framed() {
  return isWindows();
}

/// Follows the window being maximized (for the button's picture) and in front (for the bar's dimming).
export function initTitleBar() {
  if (!framed()) return;
  const win = getCurrentWindow();
  const sync = async () => {
    const now = (await win.isMaximized().catch(() => maximized)) === true;
    if (now === maximized) return;
    maximized = now;
    rerender();
  };
  void sync();
  win.onResized(sync).catch(() => {});
  win.onFocusChanged(({ payload }) => document.documentElement.classList.toggle("window-inactive", !payload)).catch(() => {});
}

// The window buttons' pictures, drawn like Windows 11's at 10px.
const GLYPHS: Record<string, string> = {
  minimize: '<path d="M0 5.5h10"/>',
  maximize: '<rect x="0.5" y="0.5" width="9" height="9" rx="1.5"/>',
  restore: '<rect x="0.5" y="2.5" width="7" height="7" rx="1.2"/><path d="M2.5 2.5v-.7c0-.7.6-1.3 1.3-1.3h4.4c.7 0 1.3.6 1.3 1.3v4.4c0 .7-.6 1.3-1.3 1.3h-.7"/>',
  close: '<path d="M0.5 0.5l9 9M9.5 0.5l-9 9"/>',
};

function glyph(name: string): SVGSVGElement {
  const wrap = document.createElement("span");
  wrap.innerHTML = `<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1" aria-hidden="true">${GLYPHS[name]}</svg>`;
  return wrap.firstElementChild as SVGSVGElement;
}

// Windows shows its snap layouts when the pointer rests on a maximize button it draws. This one is
// the hub's, so the hub asks for them itself after the same pause. The bar is drawn again with
// every repaint, so whether the pointer is still there is asked of the page, not of the button.
let snapTimer = 0;
function restOnMaximize() {
  window.clearTimeout(snapTimer);
  snapTimer = window.setTimeout(() => {
    if (document.querySelector(".tb-max:hover") && document.hasFocus()) invoke("show_snap_layouts").catch(() => {});
  }, 600);
}

function windowButtons() {
  const win = getCurrentWindow();
  return h(
    "div",
    { class: "tb-buttons" },
    h("button", { class: "tb-button", title: "Minimize", "aria-label": "Minimize", onclick: () => win.minimize() }, glyph("minimize")),
    h(
      "button",
      {
        class: "tb-button tb-max",
        "aria-label": maximized ? "Restore Down" : "Maximize",
        onmouseenter: restOnMaximize,
        onmouseleave: () => window.clearTimeout(snapTimer),
        onclick: () => {
          window.clearTimeout(snapTimer);
          void win.toggleMaximize();
        },
      },
      glyph(maximized ? "restore" : "maximize"),
    ),
    h("button", { class: "tb-button tb-close", title: "Close", "aria-label": "Close", onclick: () => win.close() }, glyph("close")),
  );
}

// ---------- Refresh: look for new changes on the server ----------

/// The Refresh was pressed and the hub (with its Builds page), then its addons, are still looking.
let looking = false;

async function lookNow() {
  if (looking || lookingAtServer()) return;
  looking = true;
  rerender();
  try {
    await Promise.all([loadHome(true).then(lookForChangesAddons), lookForBuilds()]);
  } finally {
    looking = false;
    rerender();
  }
}

/// What the Refresh says: only how long ago, since its picture says what it's about. Its tooltip
/// says the rest.
function lookedLabel(): { text: string; title: string; offline: boolean } {
  if (looking || lookingAtServer()) return { text: "Checking...", title: "Looking for new changes on the server", offline: false };
  const error = serverError();
  if (error) return { text: "Offline", title: `Couldn't reach the server: ${error}. Click to try again.`, offline: true };
  if (!store.lookedAt) return { text: "Refresh", title: "Look for new changes on the server", offline: false };
  const min = Math.floor((Date.now() - store.lookedAt) / 60_000);
  const text = min < 1 ? "Just now" : min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ago`;
  return { text, title: `Last looked for new changes on the server ${text.toLowerCase()}. Click to look again.`, offline: false };
}

function refreshButton() {
  const l = lookedLabel();
  const busy = looking || lookingAtServer();
  return h(
    "button",
    { class: `tb-sync ${l.offline ? "offline" : ""} ${busy ? "busy" : ""}`, title: l.title, "aria-label": l.title, onclick: lookNow },
    icon("refresh", 14),
    h("span", { class: "tb-sync-ago" }, l.text),
  );
}

// "Just now" turns into "1 min ago" without a repaint: one would replace what's under the mouse.
window.setInterval(() => {
  const b = document.querySelector<HTMLElement>(".tb-sync");
  const ago = b?.querySelector(".tb-sync-ago");
  if (!b || !ago) return;
  const l = lookedLabel();
  if (ago.textContent !== l.text) {
    ago.textContent = l.text;
    b.title = l.title;
    b.setAttribute("aria-label", l.title);
  }
}, 20_000);

// ---------- Unreal Editor: open or not ----------

/// Shown while Unreal Editor has this project open, since the hub won't change files under it
/// then. A click only brings the editor to the front.
function editorChip() {
  if (!editorOpen()) return null;
  const title = "Unreal Editor has this project open, so some operations are disabled.";
  return h(
    "button",
    {
      class: "tb-editor",
      title,
      "aria-label": title,
      onclick: async () => {
        // Not there anymore: the next check takes the chip away.
        if (!(await api.focusEditor().catch(() => false))) void watchEditor();
      },
    },
    h("span", { class: "tb-editor-dot", "aria-hidden": "true" }),
    h("span", { class: "tb-editor-name" }, "Unreal Editor"),
  );
}

// ---------- What's running ----------

/// How long a finished job stays in the bar. One that failed stays until it's dismissed on its page.
const DONE_MS = 6000;

interface Running {
  state: "running" | "done" | "failed";
  word: string;
  /// What it's doing right now, for the tooltip.
  step: string;
  percent: number | null;
  screen: Screen | null;
}

/// What the hub is running, or what just finished: a job, Update & Launch or an addon's step.
function running(): Running | null {
  const j = store.job?.snapshot;
  if (j && !j.finished) return { state: "running", word: j.title, step: j.progress?.label ?? "", percent: j.progress?.percent ?? null, screen: screenForJob(j.kind) };
  const flow = flowStep();
  if (flow) return { state: "running", word: store.flowName, step: flow.label, percent: flow.percent, screen: "launch" };
  const step = store.steps[0];
  if (step) return { state: "running", word: step, step: "", percent: null, screen: stepScreen(step) };
  if (j && !j.cancelled) {
    if (!j.ok) return { state: "failed", word: `${j.title} failed`, step: "", percent: null, screen: screenForJob(j.kind) };
    if (j.endedMs && Date.now() - j.endedMs < DONE_MS) return { state: "done", word: `${j.title}: done`, step: "", percent: null, screen: screenForJob(j.kind) };
  }
  return null;
}

/// The part of the chip that moves: how far along it is, and the bar under the words.
function jobProgress(r: Running): HTMLElement {
  const pct = r.percent == null ? null : Math.max(0, Math.min(100, Math.round(r.percent)));
  return h(
    "span",
    { class: "tb-job-live", "data-live": "" },
    pct != null && h("span", { class: "tb-job-num" }, `${pct}%`),
    h("span", { class: `tb-job-bar ${pct == null ? "wander" : ""}` }, h("i", { style: pct == null ? "" : `width: ${pct}%` })),
  );
}

function jobChip() {
  const r = running();
  if (!r) return null;
  const title =
    r.state === "running"
      ? `${r.word}${r.step ? `: ${r.step}` : ""}.${r.screen ? " Click to see it." : ""}`
      : r.state === "failed"
        ? `${r.word}. Click to see what went wrong.`
        : `${r.word}. Click to see it.`;
  return h(
    "button",
    { class: `tb-job ${r.state}`, title, "aria-label": title, onclick: () => r.screen && go(r.screen) },
    r.state === "running" ? h("span", { class: "spinner small", "aria-hidden": "true" }) : icon(r.state === "done" ? "check" : "alert", 14),
    h("span", { class: "tb-job-word" }, r.word),
    r.state === "running" && jobProgress(r),
  );
}

// Compiling reports with every line and doesn't repaint for it, and a finished job leaves the bar
// by itself: both are followed here, and only the chip's moving part is filled in again.
window.setInterval(() => {
  const chip = document.querySelector<HTMLElement>(".tb-job");
  if (!chip) return;
  const r = running();
  const live = chip.querySelector<HTMLElement>("[data-live]");
  if (!r || !chip.classList.contains(r.state)) return rerender();
  if (!live || r.state !== "running") return;
  const fresh = jobProgress(r);
  if (fresh.innerHTML !== live.innerHTML) live.replaceChildren(...fresh.childNodes);
}, 500);

// ---------- What's new on the base branch ----------

/// By the branch while its base has commits this folder doesn't: the one thing here to act on.
/// A click is Launch's update, which shows what's coming and asks first.
function newsChip() {
  const news = incomingNews();
  if (!news) return null;
  const what = `${plural(news.count, "new commit")} on ${news.base}`;
  const waits = editorOpen() ? "Close Unreal Editor to update." : busy() ? `${busyLabel()} is running. Update when it's done.` : null;
  const title = `${what}. ${waits ?? "Click to update."}`;
  return h(
    "button",
    {
      class: `tb-news ${waits ? "waits" : ""}`,
      title,
      "aria-label": title,
      onclick: () => {
        go("launch");
        if (!waits && !jobRunning()) void updateNow();
      },
    },
    icon("download", 12),
    h("span", {}, String(news.count)),
    h("span", { class: "tb-news-word" }, "new"),
  );
}

export function titleBar() {
  const p = store.project;
  if (!framed() && !p) return null;
  // Tauri moves the window when the press lands on this bar and not on one of its buttons, and a
  // double-click maximizes it.
  const drag = framed() ? { "data-tauri-drag-region": "deep" } : {};
  return h(
    "header",
    { class: `titlebar ${framed() ? "framed" : ""}`, ...drag },
    p && h("div", { class: "tb-crumbs" }, projectSwitcher(), h("span", { class: "tb-slash", "aria-hidden": "true" }, "/"), branchControl(), newsChip()),
    h("div", { class: "grow" }),
    p && jobChip(),
    p && editorChip(),
    p && refreshButton(),
    framed() && windowButtons(),
  );
}
