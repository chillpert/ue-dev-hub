// Settings: personal choices and the project list.
import { api, type AfterLaunch } from "../api";
import { keepHolding, rerender, store } from "../store";
import { errorText, h, icon, modal, toast } from "../ui";
import { setAutoLaunch } from "./launch";
import { checkForHubUpdate, installHub } from "../updater";
import { loadNextcloud, nextcloudCard } from "../nextcloud";
import { addonsCard, loadAddonsCard } from "./addons-card";
import { addonSettingsCards } from "../addons";
import { saveSidebar, sidebarLayout, type SidebarItem } from "../nav";

/// The sidebar editor: drag rows by their handle (or Alt+Up/Down on it) to reorder, switch
/// pages on or off, and add separators with an optional heading. Every change saves at once.
function sidebarEditor() {
  const items = sidebarLayout();
  const rows = items.map((it, index) => ({ it, index })).filter((r) => !r.it.missing);
  const list = h("ul", { class: "sb-edit", "aria-label": "Sidebar order" });

  const save = (next: SidebarItem[], focus?: number) => {
    saveSidebar(next);
    if (focus !== undefined)
      requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLElement>(`.sb-edit [data-handle="${focus}"]`)?.focus()));
  };
  // Pages that aren't there now keep their place after whatever they followed before.
  const withMissing = (shown: SidebarItem[]) => {
    const out = [...shown];
    items.forEach((it, n) => {
      if (!it.missing) return;
      const before = n > 0 ? items[n - 1] : null;
      const at = before ? out.indexOf(before) : -1;
      out.splice(at + 1, 0, it);
    });
    return out;
  };
  const shownNow = () => rows.map((r) => r.it);
  const move = (from: number, to: number) => {
    const next = shownNow();
    const [x] = next.splice(from, 1);
    next.splice(to, 0, x);
    save(withMissing(next), to);
  };
  const replace = (pos: number, it: SidebarItem | null) => {
    const next = shownNow();
    if (it) next[pos] = it;
    else next.splice(pos, 1);
    save(withMissing(next));
  };

  const startDrag = (ev: PointerEvent, li: HTMLElement, from: number) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const id = ev.pointerId;
    // Captured by the list, not the handle: moving the row detaches the handle for a moment,
    // which would drop its capture and with it every later move and the release.
    list.setPointerCapture(id);
    li.classList.add("dragging");
    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== id) return;
      keepHolding();
      li.style.transform = "";
      const others = [...list.children].filter((c) => c !== li) as HTMLElement[];
      const after = others.find((c) => {
        const r = c.getBoundingClientRect();
        return e.clientY < r.top + r.height / 2;
      });
      if (after) {
        if (li.nextElementSibling !== after) list.insertBefore(li, after);
      } else if (list.lastElementChild !== li) list.append(li);
      const r = li.getBoundingClientRect();
      li.style.transform = `translateY(${Math.max(-r.height, Math.min(r.height, e.clientY - (r.top + r.height / 2))) * 0.3}px)`;
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== id) return;
      if (list.hasPointerCapture(id)) list.releasePointerCapture(id);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      li.classList.remove("dragging");
      li.style.transform = "";
      const to = [...list.children].indexOf(li);
      if (to !== from && to >= 0) move(from, to);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  rows.forEach(({ it }, pos) => {
    const handle = h(
      "button",
      {
        class: "icon-btn sb-handle",
        "data-handle": pos,
        title: "Drag to move (or Alt+Up/Down)",
        "aria-label": `Move ${it.kind === "screen" ? it.label : "separator"}`,
        onkeydown: (e: KeyboardEvent) => {
          if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
          e.preventDefault();
          const to = pos + (e.key === "ArrowUp" ? -1 : 1);
          if (to >= 0 && to < rows.length) move(pos, to);
        },
      },
      icon("grip", 16),
    );
    const li =
      it.kind === "screen"
        ? h(
            "li",
            { class: `sb-row ${it.hidden ? "off" : ""}` },
            handle,
            icon(it.icon, 16),
            h("span", { class: "grow" }, it.label),
            h("input", {
              type: "checkbox",
              class: "switch",
              title: it.hidden ? "Hidden" : "Shown",
              "aria-label": `Show ${it.label}`,
              checked: !it.hidden,
              onchange: (e: Event) => replace(pos, { ...it, hidden: !(e.target as HTMLInputElement).checked }),
            }),
          )
        : h(
            "li",
            { class: "sb-row sep" },
            handle,
            h("span", { class: "sb-line" }),
            h("input", {
              type: "text",
              class: "sb-label grow",
              value: it.kind === "sep" ? it.label : "",
              maxlength: 40,
              placeholder: "Separator (heading optional)",
              "aria-label": "Separator heading",
              onkeydown: (e: KeyboardEvent) => e.key === "Enter" && (e.target as HTMLInputElement).blur(),
              onchange: (e: Event) => {
                const label = (e.target as HTMLInputElement).value.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40);
                replace(pos, { kind: "sep", token: label ? `sep:${label}` : "sep", label });
              },
            }),
            h("button", { class: "icon-btn", title: "Remove separator", "aria-label": "Remove separator", onclick: () => replace(pos, null) }, icon("x", 14)),
          );
    handle.addEventListener("pointerdown", (e) => startDrag(e, li, pos));
    list.append(li);
  });

  const custom = store.prefs?.sidebar != null || (store.prefs?.hidden.length ?? 0) > 0;
  return h(
    "div",
    { class: "col gap" },
    list,
    h(
      "div",
      { class: "actions" },
      h("button", { class: "btn small", onclick: () => save(withMissing([...shownNow(), { kind: "sep", token: "sep", label: "" }])) }, icon("plus", 14), "Add separator"),
      custom && h("button", { class: "btn small", onclick: () => saveSidebar(null) }, "Reset"),
    ),
  );
}

async function setAfterLaunch(action: AfterLaunch) {
  store.afterLaunch = action;
  try {
    await api.setAfterLaunch(action);
  } catch (e) {
    toast(errorText(e), "error");
  }
  rerender();
}

async function loadSettings() {
  store.projects = await api.listProjects().catch(() => store.projects);
  rerender();
  loadNextcloud(true);
  loadAddonsCard();
}

/// Every settings section, top to bottom.
function sections(): (Node | null)[] {
  const p = store.project!;
  return [
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Starting"),
      h(
        "label",
        { class: "tool-row" },
        h("span", { class: "accent-icon" }, icon("launch", 20)),
        h(
          "div",
          { class: "col grow" },
          h("span", { class: "strong" }, "Update & Launch when the hub opens"),
          h("span", { class: "muted small" }, "Starts by itself after a 5-second countdown you can cancel. Off: open the hub, then press Update & Launch."),
        ),
        h("input", { type: "checkbox", class: "switch", checked: store.autoLaunch, onchange: (e: Event) => setAutoLaunch((e.target as HTMLInputElement).checked) }),
      ),
      h(
        "label",
        { class: "tool-row" },
        h("span", { class: "accent-icon" }, icon("launch", 20)),
        h(
          "div",
          { class: "col grow" },
          h("span", { class: "strong" }, "After the editor starts"),
          h("span", { class: "muted small" }, "Only after a launch from here, and never while something else is still running."),
        ),
        h(
          "select",
          { class: "select", onchange: (e: Event) => setAfterLaunch((e.target as HTMLSelectElement).value as AfterLaunch) },
          ...(
            [
              ["keep", "Keep the hub open"],
              ["minimize", "Minimize the hub"],
              ["close", "Close the hub"],
            ] as const
          ).map(([value, text]) => h("option", { value, selected: store.afterLaunch === value }, text)),
        ),
      ),
    ),
    ...addonSettingsCards(),
    addonsCard(),
    nextcloudCard(),
    h(
      "section",
      { class: "card col gap" },
      h("div", { class: "col gap-xs" }, h("h2", {}, "Sidebar"), h("p", { class: "muted small" }, `Your order for ${p.displayName}. Drag to move, switch off what you don't use. Setup and Settings always show.`)),
      sidebarEditor(),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, `Project settings for ${p.displayName}`),
      h(
        "div",
        { class: "tool-row" },
        h("span", { class: "accent-icon" }, icon("file", 20)),
        h("div", { class: "col grow" }, h("span", { class: "strong" }, "ue-dev-hub.toml"), h("span", { class: "muted small" }, p.hasConfig ? "Links, packaging defaults and tools for everyone. Changes go through a commit." : "Not created yet. Setup can create one.")),
        p.hasConfig && h("button", { class: "btn", onclick: () => api.openConfig().catch((e) => toast(errorText(e), "error")) }, "Open"),
      ),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Projects"),
      h(
        "ul",
        { class: "list" },
        ...store.projects.map((e) =>
          h(
            "li",
            { class: "list-row" },
            h("span", { class: "col grow min0" }, h("span", { class: "strong" }, e.displayName), h("span", { class: "muted small mono ellipsis" }, e.root)),
            e.selected
              ? h("span", { class: "pill on" }, "Open")
              : h(
                  "button",
                  {
                    class: "btn small",
                    onclick: async () => {
                      await api.removeProject(e.root).catch((err) => toast(errorText(err), "error"));
                      loadSettings();
                    },
                  },
                  "Remove from list",
                ),
          ),
        ),
      ),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "About"),
      h(
        "div",
        { class: "tool-row" },
        h("span", { class: "accent-icon" }, icon("download", 20)),
        h(
          "div",
          { class: "col grow" },
          h("span", { class: "strong" }, `UE Dev Hub ${store.version}`),
          h("span", { class: "muted small" }, store.packageManaged ? "Installed as a package. Update it with your package manager." : store.installed ? "Installed. Updates itself when it starts." : "Running from this project's folder, not installed. Updates itself when it starts."),
        ),
        h("button", { class: "btn", onclick: () => checkForHubUpdate(true) }, "Check for updates"),
      ),
      !store.installed &&
        h(
          "div",
          { class: "tool-row" },
          h("span", { class: "accent-icon" }, icon("download", 20)),
          h(
            "div",
            { class: "col grow" },
            h("span", { class: "strong" }, "Install UE Dev Hub"),
            h("span", { class: "muted small" }, "Adds it to the Start menu, and all your projects share one hub. It closes and reopens installed."),
          ),
          h("button", { class: "btn primary", onclick: installHub }, "Install"),
        ),
    ),
  ];
}

// The open Settings dialog: how to draw it again after a change, and how to close it.
let open: { redraw: () => void; close: () => void } | null = null;

/// Draws the open Settings dialog again with what's in the store. Closes it when no project is open.
export function redrawSettings() {
  open?.redraw();
}

export function closeSettings() {
  open?.close();
}

/// Shows Settings in a big dialog over the screen you're on, every section in one scrolling column.
export function openSettingsDialog() {
  if (open || !store.project) return;
  void modal<void>((close) => {
    const body = h("div", { class: "settings-body col", "data-keep-scroll": "settings" });
    const done = () => {
      open = null;
      close();
    };
    const redraw = () => {
      if (!store.project) return done();
      try {
        body.replaceChildren(...sections().filter((n): n is Node => n !== null));
      } catch (e) {
        console.error(e);
        body.replaceChildren(h("section", { class: "card" }, h("p", { class: "pre" }, `Settings hit an error while drawing.

${errorText(e)}`)));
      }
    };
    open = { redraw, close: done };
    redraw();
    return h(
      "div",
      { class: "settings-dialog", "aria-labelledby": "settings-title" },
      h(
        "header",
        { class: "settings-head" },
        h("div", { class: "col gap-xs grow" }, h("h1", { id: "settings-title" }, "Settings"), h("p", { class: "muted" }, "Your own choices. Team settings live in the project's ue-dev-hub.toml.")),
        h("button", { class: "icon-btn", title: "Close (Esc)", "aria-label": "Close Settings", onclick: done }, icon("x", 18)),
      ),
      body,
    );
  }, undefined).then(() => {
    open = null;
  });
  void loadSettings();
}
