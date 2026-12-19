// The bar across the top of the window: the project and the branch, and on Windows, where the hub
// draws its own frame (tauri.windows.conf.json turns the system's off), the window's buttons and
// the room to drag it by. Elsewhere the system's title bar stays above it.
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { branchControl } from "./branches";
import { projectSwitcher } from "./nav";
import { rerender, store } from "./store";
import { h, isWindows } from "./ui";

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

export function titleBar() {
  const p = store.project;
  if (!framed() && !p) return null;
  // Tauri moves the window when the press lands on this bar and not on one of its buttons, and a
  // double-click maximizes it.
  const drag = framed() ? { "data-tauri-drag-region": "deep" } : {};
  return h(
    "header",
    { class: `titlebar ${framed() ? "framed" : ""}`, ...drag },
    p && h("div", { class: "tb-crumbs" }, projectSwitcher(), h("span", { class: "tb-slash", "aria-hidden": "true" }, "/"), branchControl()),
    h("div", { class: "grow" }),
    framed() && windowButtons(),
  );
}
