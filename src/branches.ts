// The branch and folder picker under the project name. A branch is a line of work; a folder is
// a copy of the project on disk with one branch open (Git calls it a worktree). Every folder has
// one branch, and a branch is open in at most one folder.
import { addonBranchMenu } from "./addons";
import { api, type BranchRow, type DeletedBranch, type Picker, type PickerFolder } from "./api";
import { contextMenu, type MenuEntry } from "./menu";
import { go } from "./nav";
import { launchNow } from "./screens/launch";
import { busy, busyLabel, movesWindow, renderNow, rerender, store } from "./store";
import { errorText, h, icon, modal, toast } from "./ui";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";

const P = {
  open: false,
  palette: false,
  query: "",
  hi: 0,
  /// Other branches beyond the newest few.
  showOlder: false,
  /// Deleted branches that can come back.
  showDeleted: false,
  /// Bring the highlighted row into view after the next drawing (it moved by keyboard).
  reveal: false,
  /// The arrow keys are choosing: the row under a resting mouse isn't highlighted until it moves.
  keys: false,
  data: null as Picker | null,
  loading: false,
  /// The row under the mouse. Every redraw makes the rows anew, and the browser only sees that a
  /// new row is under a resting mouse a moment later, so `:hover` alone blinks off and on.
  mouse: null as string | null,
};

/// What changed: the hub went to another folder, or this folder's branches changed.
type Change = "folder" | "branch";

/// Called after the open folder or its branch changed, to load the project again.
let changed: (change: Change) => Promise<void> = async () => {};
export function onFolderChanged(fn: (change: Change) => Promise<void>) {
  changed = fn;
}

/// What addons may use (see `hub.app.branches`, `switchBranch` and `goToFolder`).
export const pickerServices = {
  async list() {
    if (!P.data) await load(false);
    const d = P.data;
    if (!d) throw new Error("The branches couldn't be read.");
    return {
      baseBranch: d.baseBranch,
      folders: d.folders.map((f) => ({ root: f.root, name: f.name, branch: f.branch, main: f.main, here: f.here })),
      branches: d.branches.map((b) => ({ name: b.name, local: b.local, onServer: b.onServer, ahead: b.ahead, behind: b.behind, time: b.time, subject: b.subject })),
    };
  },
  async switchBranch(name: string): Promise<boolean> {
    if (!P.data) await load(false);
    return switchHere(name);
  },
  async goToFolder(root: string): Promise<boolean> {
    if (!P.data) await load(false);
    const f = P.data?.folders.find((x) => x.root === root);
    if (!f) throw new Error("That folder isn't one of this project's.");
    return goTo(f);
  },
};

export function pickerOpen(): boolean {
  return P.open || P.palette;
}

export function closePicker() {
  if (!P.open && !P.palette) return;
  P.open = P.palette = false;
  rerender();
}

async function load(fetch: boolean) {
  const gen = store.gen;
  P.loading = !P.data;
  rerender();
  try {
    const data = await api.branchPicker(fetch);
    if (gen === store.gen) P.data = data;
  } catch (e) {
    // Read in the background for the sidebar too; only someone looking at the list hears of it.
    if (!fetch && (P.open || P.palette)) toast(errorText(e), "error");
  }
  P.loading = false;
  rerender();
}

function open(palette: boolean) {
  P.open = !palette;
  P.palette = palette;
  P.query = "";
  // Start on the folder you're in, once the rows are there.
  P.hi = -1;
  P.keys = false;
  P.mouse = null;
  P.showOlder = false;
  P.showDeleted = false;
  rerender();
  focusFind();
  // What's known right away, then again after asking the server.
  load(false).then(() => load(true));
}

export function togglePicker() {
  if (P.open) closePicker();
  else open(false);
}

/// Ctrl+K anywhere, except while a dialog is open.
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "k") return;
  if (!store.project || document.querySelector(".backdrop")) return;
  e.preventDefault();
  if (P.palette) closePicker();
  else open(true);
});

// On the window and before the press goes anywhere: on the title bar's empty part Tauri takes the
// press to move the window and stops it there, so a listener on the document never hears it.
window.addEventListener(
  "mousedown",
  (e) => {
    const t = e.target as HTMLElement;
    if (!P.open || t.closest(".bp-wrap") || t.closest(".bp-drop") || t.closest(".ctx-menu")) return;
    // On the title bar's empty part the press only closes the list, as with any menu, and doesn't
    // move the window too.
    if (movesWindow(t)) e.stopPropagation();
    P.open = false;
    renderNow();
  },
  true,
);

function focusFind() {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLInputElement>(".bp-find");
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
    if (P.reveal) document.querySelector(".bp-item.hi")?.scrollIntoView({ block: "nearest" });
    P.reveal = false;
  });
}

/// Other branches shown before "Show older": the newest ones.
const RECENT = 12;

// ---------- Helpers ----------

const here = () => P.data?.folders.find((f) => f.here) ?? null;
const folderOf = (name: string) => P.data?.folders.find((f) => f.branch === name) ?? null;
const branchRow = (name: string | null) => (name ? (P.data?.branches.find((b) => b.name === name) ?? null) : null);
const folderLabel = (f: PickerFolder) => (f.main ? "main folder" : f.name);
const branchLabel = (f: PickerFolder) => f.branch ?? `detached at ${f.commit}`;

function ago(seconds: number): string {
  if (!seconds) return "";
  const m = Math.max(0, Math.round((Date.now() / 1000 - seconds) / 60));
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}

function aheadBehind(b: BranchRow | null) {
  // Level with the base branch: nothing to say.
  if (!b || (b.ahead === 0 && b.behind === 0)) return null;
  const base = P.data?.baseBranch ?? "";
  return h(
    "span",
    { class: "bp-num", title: `${b.ahead} commits not on ${base}, ${b.behind} new on ${base}` },
    h("span", { class: "bp-ahead" }, `↑${b.ahead}`),
    " ",
    h("span", { class: "bp-behind" }, `↓${b.behind}`),
  );
}

function refuseWhileBusy(): boolean {
  if (!busy()) return false;
  toast(`${busyLabel()} is running. Wait for it to finish first.`, "error");
  return true;
}

// ---------- Progress ----------

/// The open progress dialog, which `workLog` moves along with the backend's log lines.
let live: { step: HTMLElement; bar: HTMLElement; fill: HTMLElement; pct: HTMLElement } | null = null;

/// Progress the tools print, like "Updating files:  45% (1215/2700)".
const PROGRESS = /^\s*(.*?):\s+(\d{1,3})%/;

/// A log line from the backend. True when a progress dialog is open and took it. The dialog
/// shows only the step in plain words and how far it is: never the tools' commands or output.
export function workLog(level: string, text: string): boolean {
  if (!live) return false;
  const l = live;
  const p = PROGRESS.exec(text);
  if (p) {
    l.bar.classList.remove("indeterminate");
    const pct = Math.min(100, Number(p[2]));
    l.fill.style.width = `${pct}%`;
    l.pct.textContent = `${pct}%`;
  } else if (level === "info" && !text.startsWith("> ")) {
    // A new step: its own progress starts over.
    l.step.textContent = text;
    l.bar.classList.add("indeterminate");
    l.fill.style.width = "";
    l.pct.textContent = "";
  }
  return true;
}

interface Work<T> {
  title: string;
  /// What it does first, until the backend says more. Left out where the title says enough.
  first?: string;
  run: () => Promise<T>;
  done: (result: T) => string;
  /// It may be stopped: the backend takes back what it did, or stops before changing anything.
  cancel?: boolean;
  /// What it changes, for addons: "branch" unless it goes to another folder.
  change?: Change;
  note?: string;
}

/// Runs a change with a dialog that shows its step and progress, and a Cancel button where it
/// can be stopped. Then loads the project again.
async function work<T>(w: Work<T>): Promise<T | null> {
  P.open = P.palette = false;
  rerender();
  let close: () => void = () => {};
  const step = h("span", { class: "muted small grow min0 ellipsis" }, w.first ?? "");
  const pct = h("span", { class: "muted small" });
  const fill = h("div");
  const bar = h("div", { class: "progress indeterminate", role: "progressbar", "aria-label": w.title }, fill);
  let cancelled = false;
  const cancel = h("button", { class: "btn" }, "Cancel") as HTMLButtonElement;
  cancel.onclick = () => {
    cancelled = true;
    cancel.disabled = true;
    cancel.textContent = "Cancelling...";
    api.cancelJob().catch((e) => toast(errorText(e), "error"));
  };
  live = { step, bar, fill, pct };
  const shown = modal<void>(
    (c) => {
      close = () => c();
      return h(
        "div",
        { class: "card bp-work", style: "width: 440px" },
        h("h2", {}, w.title),
        bar,
        h("div", { class: "row between gap-s" }, step, pct),
        w.note && h("p", { class: "muted small" }, w.note),
        w.cancel && h("div", { class: "actions end" }, cancel),
      );
    },
    undefined,
    { dismissible: false },
  );
  let result: T | null = null;
  let error: unknown = null;
  try {
    result = await w.run();
  } catch (e) {
    error = e;
  }
  live = null;
  close();
  await shown;
  if (error === null) toast(cancelled ? `${w.done(result as T)}. It was too far along to cancel.` : w.done(result as T));
  else if (cancelled && /cancel/i.test(errorText(error))) toast("Cancelled. Nothing was changed.");
  else toast(errorText(error), "error");
  P.data = null;
  await changed(w.change ?? "branch");
  return error === null ? result : null;
}

// ---------- Branch names ----------

/// Why Git wouldn't take `name`, or "" when it would. The backend asks Git itself too.
function nameProblem(name: string, others: string[]): string {
  if (!name) return "";
  if (/\s/.test(name)) return "No spaces. Use dashes between words, like fix/save-menu-crash.";
  const invalid =
    name === "@" ||
    name === "HEAD" ||
    name.startsWith("-") ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{") ||
    /[\u0000-\u001f\u007f~^:?*[\\]/.test(name) ||
    name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"));
  if (invalid) return "Git doesn't take that name. Use letters, digits, dashes and slashes, like fix/save-menu-crash.";
  if (others.some((b) => b.toLowerCase() === name.toLowerCase())) return "There's already a branch with this name.";
  return "";
}

/// The name of a branch, with the team's types of branch (`branch_prefixes` in [project] of
/// ue-dev-hub.toml) to pick from, if it lists any. Rows for a `.bp-form`.
function nameField(start: string, others: string[], onChange: () => void) {
  const types = P.data?.branchPrefixes ?? [];
  const kinds = types.map((t) => t.name);
  const startKind = kinds.find((k) => start.startsWith(`${k}/`)) ?? (start ? "" : (kinds[0] ?? ""));
  let kind = startKind;
  let words = startKind ? start.slice(startKind.length + 1) : start;
  const full = () => (kind ? `${kind}/${words}` : words);
  const err = h("span", { class: "small error-text" });
  const preview = h("span", { class: "mono small muted" });
  /// With a type picked, typing a type too would give feat/feat/... or feat/fix/...
  const typedKind = () => (kind ? kinds.find((k) => words.toLowerCase().startsWith(`${k.toLowerCase()}/`)) : undefined);
  const problem = () => {
    if (!words) return "";
    const typed = typedKind();
    if (typed) return `Leave out "${typed}/": the type is already picked above.`;
    return nameProblem(full(), others);
  };
  const refresh = () => {
    preview.textContent = kinds.length ? `Branch: ${full()}` : "";
    err.textContent = problem();
    onChange();
  };
  const input = h("input", {
    class: "bp-input",
    type: "text",
    name: "branch-name",
    value: words,
    placeholder: kinds.length ? "door-sounds" : "feat/door-sounds",
    oninput: (e: Event) => {
      words = (e.target as HTMLInputElement).value.trim();
      refresh();
    },
  }) as HTMLInputElement;
  const seg =
    kinds.length > 0 &&
    h(
      "div",
      { class: "segmented wrap", role: "radiogroup", "aria-label": "Type of branch" },
      ...kinds.map((k, i) => {
        const b = h(
          "button",
          {
            class: `seg ${k === kind ? "on" : ""}`,
            role: "radio",
            "aria-checked": k === kind ? "true" : "false",
            onclick: (e: Event) => {
              kind = k;
              const me = e.currentTarget as HTMLElement;
              me.parentElement!.querySelectorAll(".seg").forEach((el) => {
                el.classList.toggle("on", el === me);
                el.setAttribute("aria-checked", el === me ? "true" : "false");
              });
              refresh();
              input.focus();
            },
          },
          k,
        );
        const about = types[i].about;
        return about ? withTip(b, about) : b;
      }),
    );
  queueMicrotask(() => {
    refresh();
    input.focus();
  });
  return {
    rows: [seg && h("span", {}, "Type"), seg, h("span", { class: "bp-label-top" }, "Name"), h("div", { class: "col gap-xs" }, input, err, preview)],
    input,
    full,
    /// The part after the kind, for the folder's name.
    words: () => words,
    ok: () => !!words && !problem(),
  };
}

/// Whether `name` is taken by a branch, here or on the server.
const branchNames = () => P.data?.branches.map((b) => b.name) ?? [];

// ---------- Actions ----------

async function goTo(f: PickerFolder, quiet = false): Promise<boolean> {
  if (f.here) {
    closePicker();
    return true;
  }
  if (refuseWhileBusy()) return false;
  P.open = P.palette = false;
  P.data = null;
  rerender();
  try {
    await api.goToFolder(f.root);
    await changed("folder");
    if (!quiet) toast(`Now in ${folderLabel(f)}: ${branchLabel(f)}`);
    return true;
  } catch (e) {
    toast(errorText(e), "error");
    return false;
  }
}

/// Goes to the folder and launches Unreal Editor from it, without updating.
async function launchFrom(f: PickerFolder) {
  if (f.editor) {
    toast("Unreal Editor is open from this folder already.", "error");
    return;
  }
  if (!(await goTo(f, true))) return;
  go("launch");
  launchNow();
}

/// Switches the open folder to `name`, asking first about uncommitted changes. Resolves with
/// whether it switched.
async function switchHere(name: string): Promise<boolean> {
  const f = here();
  if (!f || refuseWhileBusy()) return false;
  if (f.editor) {
    toast("Close Unreal Editor first: switching changes the files it has open.", "error");
    return false;
  }
  if (f.changed > 0) return askBeforeSwitch(name, f);
  return switchWork(f, name, null);
}

async function switchWork(f: PickerFolder, name: string, stash: string | null): Promise<boolean> {
  const done = await work({
    title: `Switching ${folderLabel(f)} to ${name}`,
    first: "Getting ready",
    cancel: true,
    note: "Cancel works until the files start changing.",
    run: () => api.switchBranch(name, stash),
    done: () => (stash ? `Stashed ${f.changed} changes as "${stash}" and switched to ${name}` : `Switched ${folderLabel(f)} to ${name}`),
  });
  return done !== null;
}

async function askBeforeSwitch(name: string, f: PickerFolder): Promise<boolean> {
  P.open = P.palette = false;
  rerender();
  const was = branchLabel(f);
  const choice = await modal<{ stash: string } | "folder" | null>((close) => {
    let pick: "stash" | "folder" = "stash";
    const stashName = h("input", { class: "bp-input", type: "text", value: f.branch ?? was, "aria-label": "Stash name" });
    const stashRow = h("div", { class: "bp-form" }, h("span", {}, "Stash name"), stashName);
    const cards = h("div", { class: "bp-cards" });
    const go = h("button", { class: "btn primary" });
    const card = (id: typeof pick, ic: string, title: string, text: string) =>
      h(
        "button",
        {
          class: `bp-card ${pick === id ? "on" : ""}`,
          onclick: () => {
            pick = id;
            draw();
          },
        },
        h("span", { class: "bp-card-t" }, icon(ic, 16), title),
        text && h("span", { class: "bp-card-d" }, text),
      );
    const draw = () => {
      cards.replaceChildren(card("stash", "box", "Stash them, then switch", ""), card("folder", "folder", "Open it in a new folder", ""));
      stashRow.hidden = pick !== "stash";
      go.textContent = pick === "stash" ? "Stash and switch" : "Open in a new folder...";
    };
    go.onclick = () => close(pick === "folder" ? "folder" : { stash: stashName.value.trim() || was });
    draw();
    return h(
      "div",
      { class: "card", style: "width: 560px" },
      h(
        "h2",
        { class: "row gap-xs" },
        `Switch to ${name}?`,
        helpTip(`Stash: your changes are set aside under the name below, to bring back on ${was} later. New folder: your changes stay here on ${was}, and ${name} opens in a second copy of the project, so both are open at once.`),
      ),
      h("p", { class: "muted" }, `${f.changed} uncommitted changes on ${was}.`),
      cards,
      stashRow,
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(null) }, "Cancel"), go),
    );
  }, null);
  if (choice === "folder") newFolderDialog(name);
  if (!choice || choice === "folder") return false;
  return switchWork(f, name, choice.stash);
}

/// The folder a branch gets by default: its name without the kind, in the project's
/// "-Worktrees" folder next to the main one.
function suggestFolder(name: string): string {
  const parent = P.data?.newFolderParent ?? "";
  const kind = (P.data?.branchPrefixes ?? []).map((t) => t.name).find((k) => name.startsWith(`${k}/`));
  const slug = (kind ? name.slice(kind.length + 1) : name).replace(/[\\/]+/g, "-") || "new-branch";
  return `${parent.replace(/[\\/]+$/, "")}${parent.includes("\\") ? "\\" : "/"}${slug}`;
}

/// The folder box with a Browse button. Browse picks where the new folder goes; the folder's own
/// name (the last part of the box) stays, so picking D:\Work gives D:\Work\my-branch.
function folderInput(value: string, onPick?: () => void) {
  const input = h("input", { class: "bp-input grow", type: "text", value, "aria-label": "Folder" }) as HTMLInputElement;
  const browse = async () => {
    const now = input.value.trim();
    const parts = now.split(/[\\/]+/).filter(Boolean);
    const leaf = parts.pop() ?? "new-folder";
    const picked = await pickFolder({ directory: true, title: "Pick where the new folder goes", defaultPath: parts.length ? now.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "") : undefined });
    if (typeof picked !== "string") return;
    const sep = picked.includes("\\") ? "\\" : "/";
    input.value = `${picked.replace(/[\\/]+$/, "")}${sep}${leaf}`;
    onPick?.();
    input.focus();
  };
  const row = h("div", { class: "row gap-s" }, input, h("button", { class: "btn", type: "button", title: "Pick where the new folder goes", onclick: browse }, icon("folder", 16), "Browse..."));
  return { input, row };
}

/// A "?" that explains on hover or focus, instead of text in the dialog.
function helpTip(text: string) {
  return withTip(h("span", { class: "bp-help", tabindex: "0", role: "button", "aria-label": text }, icon("help", 15)), text);
}

/// Explains `el` in the system's own tooltip, which shows after a moment of hovering.
function withTip<T extends HTMLElement>(el: T, text: string): T {
  el.title = text;
  return el;
}

/// What a new folder is, for the "?" in the dialogs that make one.
const FOLDER_HELP = "A new folder is a second copy of the project on disk with this branch open in it (Git calls it a worktree). It shares history and downloaded files with your other folders, but has its own Binaries and Saved. Only the files are fetched: the first Launch from it compiles everything, like a fresh copy.";

function folderWork(name: string, folder: string, run: () => Promise<unknown>) {
  const short = folder.split(/[\\/]/).pop() ?? folder;
  work({
    change: "folder",
    title: `Setting up ${short} for ${name}`,
    first: "Getting ready",
    cancel: true,
    note: `${folder}. Cancel takes back the half-made folder.`,
    run,
    done: () => `${name} is ready in ${short}. Launch compiles it the first time.`,
  });
}

function newFolderDialog(name: string) {
  if (refuseWhileBusy()) return;
  P.open = P.palette = false;
  rerender();
  modal<void>((close) => {
    const { input: path, row } = folderInput(suggestFolder(name));
    return h(
      "div",
      { class: "card", style: "width: 600px" },
      h("h2", { class: "row gap-xs" }, `Open ${name} in a new folder`, helpTip(FOLDER_HELP)),
      h("div", { class: "bp-form" }, h("span", {}, "Folder"), row),
      h(
        "div",
        { class: "actions end" },
        h("button", { class: "btn", onclick: () => close() }, "Cancel"),
        h(
          "button",
          {
            class: "btn primary",
            onclick: () => {
              const folder = path.value.trim();
              if (!folder) return toast("Pick a folder.", "error");
              close();
              folderWork(name, folder, () => api.openInNewFolder(name, folder));
            },
          },
          "Make folder",
        ),
      ),
    );
  }, undefined);
}

function newBranchDialog(from?: string) {
  if (refuseWhileBusy()) return;
  const f = here();
  P.open = P.palette = false;
  rerender();
  const base = P.data?.baseBranch ?? store.project?.baseBranch ?? "main";
  modal<void>((close) => {
    let where: "here" | "new" = "here";
    const make = h("button", { class: "btn primary" }, "Make branch") as HTMLButtonElement;
    let pathTouched = false;
    const { input: path, row: pathBox } = folderInput("", () => (pathTouched = true));
    path.addEventListener("input", () => (pathTouched = true));
    const field = nameField("", branchNames(), () => {
      if (!pathTouched) path.value = suggestFolder(field?.full() ?? "");
      make.disabled = !field?.ok();
    });
    const starts = [...new Set([from, base, f?.branch].filter((b): b is string => !!b))];
    const fromSel = h("select", { class: "bp-input", "aria-label": "Branches off" }, ...starts.map((b) => h("option", { value: b }, b))) as HTMLSelectElement;
    const pathRow = h("div", { class: "bp-form" }, h("span", {}, "Folder"), pathBox);
    const cards = h("div", { class: "bp-cards" });
    const draw = () => {
      const card = (id: typeof where, ic: string, title: string) =>
        h(
          "button",
          {
            class: `bp-card ${where === id ? "on" : ""}`,
            onclick: () => {
              where = id;
              draw();
            },
          },
          h("span", { class: "bp-card-t" }, icon(ic, 16), title),
        );
      const fl = f ? folderLabel(f) : "this folder";
      cards.replaceChildren(
        withTip(card("here", "branch", "In this folder"), `${fl[0].toUpperCase()}${fl.slice(1)} switches to the new branch${f && f.changed > 0 ? `, and its ${f.changed} uncommitted changes come along` : ""}.`),
        withTip(card("new", "folder", "In a new folder"), `${fl[0].toUpperCase()}${fl.slice(1)} stays on ${f ? branchLabel(f) : "its branch"}, so you can work on both at once. ${FOLDER_HELP}`),
      );
      pathRow.hidden = where !== "new";
    };
    const submit = () => {
      if (!field.ok()) return;
      const n = field.full();
      const from = fromSel.value;
      close();
      if (where === "new") {
        const folder = path.value.trim();
        if (!folder) return toast("Pick a folder.", "error");
        folderWork(n, folder, () => api.createBranch(n, from, folder));
      } else {
        work({ title: `Making ${n}`, run: () => api.createBranch(n, from, null), done: () => `Made ${n} and switched to it` });
      }
    };
    make.onclick = submit;
    field.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
    draw();
    return h(
      "div",
      { class: "card", style: "width: 600px" },
      h("h2", {}, "New branch"),
      h("div", { class: "bp-form" }, ...field.rows, h("span", {}, "Branches off"), fromSel),
      cards,
      pathRow,
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close() }, "Cancel"), make),
    );
  }, undefined);
}

function renameBranchDialog(old: string) {
  if (refuseWhileBusy()) return;
  P.open = P.palette = false;
  rerender();
  const row = branchRow(old);
  modal<void>((close) => {
    const ok = h("button", { class: "btn primary" }, "Rename") as HTMLButtonElement;
    const field = nameField(old, branchNames().filter((b) => b !== old), () => {
      ok.disabled = !field?.ok() || field.full() === old;
    });
    const submit = () => {
      if (ok.disabled) return;
      const name = field.full();
      close();
      work({
        title: `Renaming ${old}`,
        first: "Renaming the branch",
        run: () => api.renameBranch(old, name),
        done: (oldOnServer) => (oldOnServer ? `Renamed to ${name}. The server still has ${old} until someone deletes it; your next push puts it there as ${name}.` : `Renamed to ${name}`),
      });
    };
    ok.onclick = submit;
    field.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
    return h(
      "div",
      { class: "card", style: "width: 560px" },
      h("h2", {}, `Rename ${old}`),
      h("div", { class: "bp-form" }, ...field.rows),
      row?.onServer && h("p", { class: "muted small" }, "Only the copy on this computer is renamed. The old name stays on the server (it may have a pull request) until someone deletes it."),
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close() }, "Cancel"), ok),
    );
  }, undefined);
}

function renameFolderDialog(f: PickerFolder) {
  if (refuseWhileBusy()) return;
  P.open = P.palette = false;
  rerender();
  const block = f.main ? "The main folder can't be renamed from here." : f.editor ? "Unreal Editor is open from this folder. Close it first." : null;
  const parent = f.top.slice(0, f.top.length - f.name.length);
  modal<void>((close) => {
    const where = h("span", { class: "mono small muted" });
    const name = h("input", { class: "bp-input", type: "text", value: f.name, "aria-label": "Folder name" }) as HTMLInputElement;
    const ok = h("button", { class: "btn primary", disabled: !!block }, "Rename") as HTMLButtonElement;
    const sync = () => {
      const n = name.value.trim();
      where.textContent = parent + n;
      ok.disabled = !!block || !n || n === f.name || /[\\/:*?"<>|]/.test(n);
    };
    name.addEventListener("input", sync);
    const submit = () => {
      if (ok.disabled) return;
      const n = name.value.trim();
      close();
      work({ change: "folder", title: `Renaming ${f.name}`, first: "Moving the folder", run: () => api.renameFolder(f.root, n), done: () => `Renamed the folder to ${n}` });
    };
    ok.onclick = submit;
    name.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
    queueMicrotask(() => {
      sync();
      name.focus();
      name.select();
    });
    return h(
      "div",
      { class: "card", style: "width: 560px" },
      h("h2", {}, `Rename the folder ${f.name}`),
      h("div", { class: "bp-form" }, h("span", {}, "Name"), h("div", { class: "col gap-xs" }, name, where)),
      h("p", { class: "muted small" }, `Its branch ${f.branch ?? "(none)"} and its files stay as they are. Close programs that have files open in it first (Rider, Visual Studio, Explorer, a terminal).`),
      block && h("div", { class: "banner error" }, icon("alert", 16), block),
      f.claude && h("div", { class: "banner warn" }, icon("alert", 16), "Claude Code made this folder. A session still working in it would lose track of its files."),
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close() }, "Cancel"), ok),
    );
  }, undefined);
}

function restoreBranch(d: DeletedBranch) {
  if (refuseWhileBusy()) return;
  work({ title: `Bringing back ${d.name}`, first: "Making the branch again", run: () => api.restoreBranch(d.id), done: (name) => (name === d.name ? `${name} is back` : `Brought it back as ${name}`) });
}

function removeFolderDialog(f: PickerFolder) {
  if (refuseWhileBusy()) return;
  P.open = P.palette = false;
  rerender();
  const block = f.main ? "The main folder can't be removed." : f.editor ? "Unreal Editor is open from this folder. Close it first." : null;
  modal<void>(
    (close) =>
      h(
        "div",
        { class: "card", style: "width: 560px" },
        h("h2", {}, `Remove the folder ${f.name}?`),
        h("p", { class: "muted" }, f.branch ? `Deletes ${f.top} from disk. The branch ${f.branch} and its commits stay: you can open it again any time.` : `Deletes ${f.top} from disk. It isn't on a branch, so its commit ${f.commit} is kept as a restore point.`),
        block && h("div", { class: "banner error" }, icon("alert", 16), block),
        f.changed > 0 && h("div", { class: "banner warn" }, icon("alert", 16), `${f.changed} uncommitted changes in it will be lost.`),
        f.claude && h("div", { class: "banner warn" }, icon("alert", 16), "Claude Code made this folder. If a session is still working in it, it loses its files."),
        h(
          "div",
          { class: "actions end" },
          h("button", { class: "btn", onclick: () => close() }, "Cancel"),
          h(
            "button",
            {
              class: "btn danger",
              disabled: !!block,
              onclick: () => {
                close();
                work({ change: "folder", title: `Removing ${f.name}`, first: "Deleting the folder", run: () => api.removeFolder(f.root, f.changed > 0), done: () => `Removed the folder ${f.name}` });
              },
            },
            "Remove folder",
          ),
        ),
      ),
    undefined,
  );
}

async function deleteBranchDialog(name: string) {
  if (refuseWhileBusy()) return;
  P.open = P.palette = false;
  rerender();
  let check;
  try {
    check = await api.deleteCheck(name);
  } catch (e) {
    toast(errorText(e), "error");
    return;
  }
  const f = folderOf(name);
  const base = P.data?.baseBranch ?? "";
  const block = name === base ? `${name} is the team's base branch.` : f?.here ? "It's open in this folder. Switch this folder to another branch first." : f?.editor ? `Unreal Editor is open from its folder ${f.name}. Close it first.` : null;
  const lossHere = check.local && check.unpushed > 0;
  modal<void>((close) => {
    const server = h("input", { type: "checkbox" }) as HTMLInputElement;
    const loss = h("input", { type: "checkbox" }) as HTMLInputElement;
    const del = h("button", { class: "btn danger", disabled: !!block }, f ? "Delete branch and folder" : "Delete branch");
    const sync = () => {
      const needs = lossHere || (server.checked && check.serverOnly > 0);
      del.disabled = !!block || (needs && !loss.checked) || (server.checked && check.others > 0);
    };
    server.onchange = sync;
    loss.onchange = sync;
    sync();
    del.onclick = () => {
      close();
      work({ title: `Deleting ${name}`, first: "Keeping a copy, then deleting", run: () => api.deleteBranch(name, server.checked, loss.checked, check.serverSha, !!f), done: () => (f ? `Deleted ${name} and its folder` : `Deleted ${name}`) });
    };
    return h(
      "div",
      { class: "card", style: "width: 560px" },
      h("h2", {}, f ? `Delete ${name} and its folder?` : `Delete ${name}?`),
      h("p", { class: "muted" }, "A copy is kept, so it can come back: open the list and choose Show recently deleted."),
      block && h("div", { class: "banner error" }, icon("alert", 16), block),
      f && h("div", { class: "banner warn" }, icon("alert", 16), `It's open in the folder ${f.name}, which is removed too${f.changed ? `, with ${f.changed} uncommitted changes` : ""}.`),
      check.onServer && h("label", { class: "row gap-xs small" }, server, "Also delete it on the server"),
      check.others > 0 && h("div", { class: "muted small" }, `On the server it has ${check.others} commit(s) by someone else, so it can only be deleted here.`),
      (lossHere || check.serverOnly > 0) &&
        h(
          "label",
          { class: "row gap-xs small" },
          loss,
          lossHere ? `Its ${check.unpushed} commit(s) that are only on this computer may go` : `Its ${check.serverOnly} commit(s) that are only on the server may go`,
        ),
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close() }, "Cancel"), del),
    );
  }, undefined);
}

// ---------- The list ----------

const matches = (s: string) => !P.query || s.toLowerCase().includes(P.query.toLowerCase());

/// One row of the list: a branch, and the folder it's open in if it is. A folder on no branch
/// (a single commit) has no branch row.
interface Item {
  name: string;
  b: BranchRow | null;
  f: PickerFolder | null;
}

/// Local branches are one group, newest first, open in a folder or not; the main folder's branch
/// stays on top, and a folder on no branch (a single commit) sits with them. Branches only on the
/// server follow.
function model() {
  const d = P.data;
  if (!d) return { local: [] as Item[], server: [] as Item[] };
  const hit = (x: Item) => matches(x.name) || (!!x.f && matches(x.f.name));
  const time = (x: Item) => x.b?.time ?? 0;
  const folderOf = (name: string) => d.folders.find((f) => f.branch === name) ?? null;
  const local: Item[] = [
    ...d.branches.filter((b) => b.local).map((b) => ({ name: b.name, b, f: folderOf(b.name) })),
    ...d.folders.filter((f) => !f.branch).map((f) => ({ name: `commit ${f.commit}`, b: null, f })),
  ]
    .filter(hit)
    .sort((a, b) => Number(!!b.f?.main) - Number(!!a.f?.main) || time(b) - time(a));
  const server = d.branches
    .filter((b) => !b.local)
    .map((b) => ({ name: b.name, b, f: null }))
    .filter(hit)
    .sort((a, b) => time(b) - time(a));
  return { local, server };
}

function folderMenu(e: MouseEvent, f: PickerFolder) {
  const entries: MenuEntry[] = [{ heading: folderLabel(f) }];
  entries.push({ label: f.editor ? "Unreal Editor is open from it" : "Launch (no update)", disabled: f.editor, onClick: () => launchFrom(f) });
  entries.push({ label: "Open in file explorer", onClick: () => api.openPath(f.root).catch((err) => toast(errorText(err), "error")) });
  entries.push("separator");
  if (!f.main) entries.push({ label: "Rename folder...", onClick: () => renameFolderDialog(f) });
  if (f.branch && f.branch !== P.data?.baseBranch) entries.push({ label: "Rename branch...", onClick: () => renameBranchDialog(f.branch!) });
  entries.push("separator");
  if (!f.main) entries.push({ label: "Remove folder...", danger: true, onClick: () => removeFolderDialog(f) });
  if (f.branch && f.branch !== P.data?.baseBranch && !f.here) entries.push({ label: "Delete branch and folder...", danger: true, onClick: () => deleteBranchDialog(f.branch!) });
  const row = f.branch ? branchRow(f.branch) : null;
  entries.push(...addonBranchMenu({ kind: "folder", branch: f.branch, folder: f.root, local: !!f.branch, onServer: !!row?.onServer }));
  contextMenu(e, tidy(entries));
}

/// Without separators that would sit next to each other or at the end.
function tidy(entries: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const x of entries) {
    const last = out[out.length - 1];
    if (x === "separator" && (last === undefined || last === "separator" || "heading" in last)) continue;
    out.push(x);
  }
  while (out[out.length - 1] === "separator") out.pop();
  return out;
}

function branchMenu(e: MouseEvent, b: BranchRow) {
  const f = here();
  const entries: MenuEntry[] = [
    { heading: b.name },
    { label: `Switch ${f ? folderLabel(f) : "this folder"} to it`, onClick: () => switchHere(b.name) },
    { label: "Open in a new folder...", onClick: () => newFolderDialog(b.name) },
    { label: "New branch from it...", onClick: () => newBranchDialog(b.name) },
  ];
  if (b.local && b.name !== P.data?.baseBranch) entries.push({ label: "Rename...", onClick: () => renameBranchDialog(b.name) });
  if (b.name !== P.data?.baseBranch) entries.push("separator", { label: b.local ? "Delete branch..." : "Delete on the server...", danger: true, onClick: () => deleteBranchDialog(b.name) });
  entries.push(...addonBranchMenu({ kind: "branch", branch: b.name, folder: null, local: b.local, onServer: b.onServer }));
  contextMenu(e, tidy(entries));
}

/// Where a branch is open: the folder's name (a house for the main folder), with a green play
/// mark while Unreal Editor runs from it, and a dashed outline when it was never compiled.
function folderChip(f: PickerFolder) {
  return h(
    "span",
    {
      class: `bp-fchip ${f.compiled ? "" : "nc"}`,
      title: [f.main ? `The main folder: ${f.top}` : f.top, f.editor ? "Unreal Editor is open from this folder" : "", f.compiled ? "" : "Dashed outline: this folder isn't compiled yet"].filter(Boolean).join("\n"),
    },
    icon(f.main ? "home" : "folder", 13),
    h("span", { class: "bp-fname" }, f.main ? "main folder" : f.name),
    f.editor && h("span", { class: "bp-play" }, icon("play", 10)),
  );
}

/// The engine version a row's branch asks for, gray when that engine isn't on this computer.
/// `folder`: read from its folder's files, uncommitted changes included.
function engineLabel(version: string | null, folder: boolean) {
  const e = version ? P.data?.engines[version] : undefined;
  if (!version || !e) return h("span");
  const name = version.startsWith("{") ? `a source build of Unreal Engine (${version})` : `Unreal Engine ${version}`;
  const tip = [`${e.installed ? "Uses" : "Needs"} ${name}${folder ? ", going by its folder's files" : ""}`, e.installed ? "" : "It isn't installed on this computer"].filter(Boolean).join("\n");
  return h("span", { class: `bp-eng ${e.installed ? "" : "missing"}`, title: tip }, e.label);
}

/// What a row's icon means, for its tooltip.
function iconTip(x: Item, kind: string, merged: boolean, empty: boolean): string {
  const base = P.data?.baseBranch ?? "the base branch";
  const f = x.f;
  return [
    kind === "home"
      ? `The main folder's branch${f?.here ? ". You're here" : ""}`
      : kind === "trunk"
        ? "The team's base branch"
        : kind === "commit"
          ? "No branch here: a single commit is checked out (Git calls it detached)"
          : f?.here
            ? "Open in the folder you're in"
            : f
              ? `Open in ${folderLabel(f)}`
              : "",
    empty
      ? `No commits of its own: it points at a commit on ${base}, so there's nothing to merge and deleting it here loses nothing`
      : merged
        ? `Merged: everything in it is on ${base}, so deleting it here loses nothing`
        : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/// Marks the row under the mouse with `.mouse`, so it stays highlighted through redraws (see
/// `P.mouse`).
function mouseOn(key: string) {
  return {
    onmouseenter: (e: MouseEvent) => {
      P.mouse = key;
      for (const el of document.querySelectorAll(".bp-list .mouse")) el.classList.remove("mouse");
      (e.currentTarget as HTMLElement).classList.add("mouse");
    },
    onmouseleave: (e: MouseEvent) => {
      if (P.mouse === key) P.mouse = null;
      (e.currentTarget as HTMLElement).classList.remove("mouse");
    },
  };
}

const mouseClass = (key: string) => (P.mouse === key ? "mouse" : "");

function item(x: Item, n: number) {
  const f = x.f;
  const b = x.b;
  const base = x.name === P.data?.baseBranch;
  const where = here();
  const kind = f?.main ? "home" : base ? "trunk" : f && !f.branch ? "commit" : "branch";
  const merged = !!b?.merged && !base && !f?.main;
  const empty = merged && !!b?.empty;
  const key = f ? `folder:${f.root}` : `branch:${x.name}`;
  return h(
    "div",
    {
      class: `bp-item ${f?.here ? "cur" : ""} ${f?.main ? "home" : ""} ${n === P.hi ? "hi" : ""} ${mouseClass(key)}`,
      ...mouseOn(key),
      onclick: () => (f ? goTo(f) : switchHere(x.name)),
      oncontextmenu: (e: MouseEvent) => (f ? folderMenu(e, f) : b && branchMenu(e, b)),
    },
    h(
      "span",
      { class: `bp-ic ${kind}`, title: iconTip(x, kind, merged, empty) || null },
      icon(kind, 15),
      empty ? h("span", { class: "bp-nothing" }) : merged && h("span", { class: "bp-merged" }, icon("check", 8)),
    ),
    h(
      "span",
      { class: "bp-t" },
      h("span", { class: `ellipsis ${f ? "strong" : ""}`, title: b?.subject ? `${x.name}\nNewest commit: ${b.subject}` : x.name }, x.name),
      f && f.changed > 0 && h("span", { class: "bp-cnt", title: `${f.changed} uncommitted ${f.changed === 1 ? "change" : "changes"} in its folder` }, String(f.changed)),
      b && !base && !b.local && h("span", { class: "bp-loc", title: "Only on the server" }, icon("cloud", 13)),
      b && !base && b.local && !b.onServer && h("span", { class: "bp-loc", title: "Only on this computer" }, icon("monitor", 13)),
      base && h("span", { class: "bp-tag base", title: "The team's base branch: new branches start from it" }, "base"),
      f?.claude && h("span", { class: "bp-tag claude", title: "A folder Claude Code made for its own work (under .claude/worktrees)" }, "Claude"),
    ),
    engineLabel(f ? f.engine : (P.data?.branchEngines[x.name] ?? null), !!f),
    f ? folderChip(f) : h("span"),
    h("span", { class: "bp-meta2" }, aheadBehind(b), b && h("span", { class: "bp-ago", title: b.time ? `Newest commit: ${new Date(b.time * 1000).toLocaleString()}` : null }, ago(b.time))),
    !f &&
      h(
        "span",
        { class: "bp-acts2" },
        h(
          "button",
          {
            class: "btn small",
            title: `Switch ${where ? folderLabel(where) : "this folder"} to ${x.name}`,
            onclick: (e: Event) => {
              e.stopPropagation();
              switchHere(x.name);
            },
          },
          "Switch here",
        ),
        h(
          "button",
          {
            class: "btn small",
            title: "Keep this folder as it is and open the branch in a new one",
            onclick: (e: Event) => {
              e.stopPropagation();
              newFolderDialog(x.name);
            },
          },
          icon("plus", 13),
          "New folder",
        ),
      ),
  );
}

function deletedItem(d: DeletedBranch) {
  return h(
    "div",
    { class: `bp-row ${mouseClass(`deleted:${d.name}`)}`, ...mouseOn(`deleted:${d.name}`) },
    h("span", { class: "bp-faint", title: "A deleted branch: a copy was kept, so it can come back" }, icon("trash", 15)),
    h(
      "div",
      { class: "col min0" },
      h("span", { class: "bp-t" }, h("span", { class: "ellipsis", title: d.name }, d.name)),
      h("span", { class: "bp-s" }, h("span", { class: "ellipsis", title: `Deleted ${ago(d.time)}. Its last commit: ${d.commit} ${d.subject}` }, `deleted ${ago(d.time)} · ${d.subject}`)),
    ),
    h(
      "div",
      { class: "bp-r" },
      withTip(
        h(
          "button",
          {
            class: "btn small",
            onclick: (e: Event) => {
              e.stopPropagation();
              restoreBranch(d);
            },
          },
          "Bring back",
        ),
        `Makes ${d.name} again on this computer, with all its commits, from the copy kept when it was deleted. Its folder isn't made again, and the server isn't touched: open it in a new folder or push it if you want.`,
      ),
    ),
  );
}

/// The rows in the order they show, for the keyboard.
function rows(): Item[] {
  const v = visible();
  return [...v.local, ...v.server];
}

/// What the list shows: searching shows everything; otherwise the newest local branches and
/// every one open in a folder, the older ones only when asked. Server branches always show.
function visible() {
  const { local, server } = model();
  const all = !!P.query;
  const shownLocal = all || P.showOlder ? local : local.filter((x, i) => i < RECENT || x.f);
  return {
    local: shownLocal,
    older: local.length - shownLocal.length,
    server,
    deleted: P.showDeleted || all ? (P.data?.deleted ?? []).filter((d) => matches(d.name)) : [],
    deletedHidden: P.showDeleted || all ? 0 : (P.data?.deleted.length ?? 0),
  };
}

function list() {
  const v = visible();
  const all = rows();
  if (P.hi < 0 && all.length) P.hi = Math.max(0, all.findIndex((x) => x.f?.here));
  P.hi = Math.min(P.hi, Math.max(0, all.length - 1));
  let n = 0;
  const find = h("input", {
    class: "bp-find",
    placeholder: "Find a branch or folder",
    value: P.query,
    "aria-label": "Find a branch or folder",
    oninput: (e: Event) => {
      P.query = (e.target as HTMLInputElement).value;
      P.hi = 0;
      rerender();
      focusFind();
    },
    onkeydown: (e: KeyboardEvent) => {
      // Read now, not when the list was drawn: typing may not have redrawn it yet.
      P.query = (e.target as HTMLInputElement).value;
      const flat = rows();
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        P.hi = Math.max(0, Math.min(flat.length - 1, P.hi + (e.key === "ArrowDown" ? 1 : -1)));
        P.reveal = true;
        P.keys = true;
        rerender();
        focusFind();
      } else if (e.key === "Enter" && flat[P.hi]) {
        // Otherwise the same key press also answers the dialog it opens.
        e.preventDefault();
        const x = flat[P.hi];
        if (x.f) goTo(x.f);
        else if (e.altKey) newFolderDialog(x.name);
        else switchHere(x.name);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePicker();
      }
    },
  });
  const more = (text: string, onclick: () => void) =>
    h(
      "button",
      {
        class: "bp-more",
        onclick: () => {
          onclick();
          rerender();
          focusFind();
        },
      },
      text,
    );
  const nothing = P.query && !v.local.length && !v.server.length && !v.deleted.length;
  return h(
    "div",
    {
      class: `bp-list wide ${P.palette ? "palette" : ""} ${P.keys ? "keys" : ""}`,
      role: "dialog",
      "aria-label": "Branches and folders",
      // Only a real move: redrawing or scrolling under a resting mouse reports one without distance.
      onmousemove: (e: MouseEvent) => {
        if (!P.keys || (!e.movementX && !e.movementY)) return;
        P.keys = false;
        (e.currentTarget as HTMLElement).classList.remove("keys");
      },
    },
    // Always in view: finding and making a branch.
    h("div", { class: "bp-head" }, find, h("button", { class: "btn primary bp-new", title: "Make a branch, here or in a new folder", onclick: () => newBranchDialog() }, icon("plus", 15), "New branch")),
    h(
      "div",
      { class: "bp-body", "data-keep-scroll": "branch-picker" },
      P.loading && h("div", { class: "bp-empty" }, h("span", { class: "spinner small" }), "Reading branches..."),
      nothing && h("div", { class: "bp-empty" }, `No branch or folder matches "${P.query}".`),
      ...v.local.map((x) => item(x, n++)),
      v.older > 0 && more(`Show ${v.older} older branches`, () => (P.showOlder = true)),
      v.server.length > 0 && h("div", { class: "bp-grp" }, "On the server", h("span", { class: "bp-grp-line" })),
      ...v.server.map((x) => item(x, n++)),
      v.deleted.length > 0 && h("div", { class: "bp-sec" }, "Recently deleted", h("span", { class: "bp-why" }, "kept so they can come back")),
      ...v.deleted.map((d) => deletedItem(d)),
      v.deletedHidden > 0 && more(`Show ${v.deletedHidden} recently deleted`, () => (P.showDeleted = true)),
    ),
    h(
      "div",
      { class: "bp-foot" },
      h("span", {}, h("span", { class: "bp-kbd" }, "↑↓"), " choose"),
      h("span", {}, h("span", { class: "bp-kbd" }, "Enter"), " go there or switch here"),
      h("span", {}, h("span", { class: "bp-kbd" }, "Alt Enter"), " new folder"),
      h("span", {}, h("span", { class: "bp-kbd" }, "Esc"), " close"),
    ),
  );
}

/// The branch and folder in the title bar, after the project, with its drop-down.
export function branchControl() {
  const p = store.project!;
  const f = here();
  const folder = f ? folderLabel(f) : p.folder && !p.folder.main ? p.folder.name : "main folder";
  const branch = p.branch && p.branch !== "HEAD" ? p.branch : "detached";
  return h(
    "div",
    { class: "bp-wrap" },
    h(
      "button",
      {
        class: `bp-where ${P.open ? "open" : ""}`,
        title: `${branch} · ${folder} (Ctrl+K)`,
        "aria-label": `Branches and folders: ${branch}, ${folder}`,
        "aria-expanded": P.open ? "true" : "false",
        onclick: (e: Event) => {
          e.stopPropagation();
          togglePicker();
        },
      },
      icon("branch", 15),
      h("span", { class: "ellipsis strong bp-where-b" }, branch),
      h("span", { class: "bp-where-f" }, icon("folder", 11), h("span", { class: "ellipsis" }, folder)),
      f && f.changed > 0 && h("span", { class: "bp-cnt", title: `${f.changed} uncommitted changes` }, String(f.changed)),
      icon("chevronDown", 14),
    ),
  );
}

/// Where the drop-down goes: under the control, drawn over the page.
function dropPlace(): string {
  const a = document.querySelector(".bp-where")?.getBoundingClientRect();
  if (!a) {
    requestAnimationFrame(() => rerender());
    return "visibility: hidden";
  }
  const top = Math.round(a.bottom + 6);
  // The list grows with its rows up to a point, and never past the bottom of the window.
  return `left: ${Math.round(a.left)}px; top: ${top}px; --bp-room: ${Math.max(240, window.innerHeight - top - 16)}px`;
}

/// The Ctrl+K list, over the page.
export function branchPalette() {
  if (!store.project) return null;
  if (P.open) return h("div", { class: "bp-drop", style: dropPlace() }, list());
  if (!P.palette) return null;
  return h(
    "div",
    {
      class: "bp-palette-wrap",
      onmousedown: (e: MouseEvent) => {
        if (e.target === e.currentTarget) closePicker();
      },
    },
    list(),
  );
}

/// Forgets what was read for the previous project or folder.
export function resetPicker() {
  P.data = null;
  // For the uncommitted-changes badge, and so the list opens with something in it.
  if (store.project) load(false);
}
