// The branch and folder picker under the project name. A branch is a line of work; a folder is
// a copy of the project on disk with one branch open (Git calls it a worktree). Every folder has
// one branch, and a branch is open in at most one folder.
import { api, type BranchRow, type Picker, type PickerFolder } from "./api";
import { contextMenu, type MenuEntry } from "./menu";
import { busy, busyLabel, rerender, store } from "./store";
import { errorText, h, icon, modal, toast } from "./ui";

const P = {
  open: false,
  palette: false,
  query: "",
  hi: 0,
  showServer: false,
  /// Other branches beyond the newest few.
  showOlder: false,
  /// Bring the highlighted row into view after the next drawing (it moved by keyboard).
  reveal: false,
  data: null as Picker | null,
  loading: false,
};

/// Called after the open folder or its branch changed, to load the project again.
let changed: () => Promise<void> = async () => {};
export function onFolderChanged(fn: () => Promise<void>) {
  changed = fn;
}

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
  P.hi = 0;
  P.showServer = false;
  P.showOlder = false;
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

document.addEventListener("mousedown", (e) => {
  const t = e.target as HTMLElement;
  if (P.open && !t.closest(".bp-wrap") && !t.closest(".bp-drop") && !t.closest(".ctx-menu")) closePicker();
});

function focusFind() {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLInputElement>(".bp-find");
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
    if (P.reveal) document.querySelector(".bp-row.hi")?.scrollIntoView({ block: "nearest" });
    P.reveal = false;
  });
}

/// Other branches shown before "Show older": the newest ones.
const RECENT = 8;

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
  if (!b) return null;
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

/// Runs a change with a dialog that says what's happening, then loads the project again.
async function work(title: string, run: () => Promise<unknown>, done: string) {
  P.open = P.palette = false;
  rerender();
  let close: (v: void) => void = () => {};
  const shown = modal<void>(
    (c) => {
      close = c;
      return h("div", { class: "card", style: "width: 420px" }, h("div", { class: "row gap-s" }, h("span", { class: "spinner" }), h("span", {}, title)), h("p", { class: "muted small" }, "Downloading files can take a while for a big project."));
    },
    undefined,
    { dismissible: false },
  );
  try {
    await run();
    close();
    await shown;
    toast(done);
  } catch (e) {
    close();
    await shown;
    toast(errorText(e), "error");
  }
  P.data = null;
  await changed();
}

// ---------- Actions ----------

async function goTo(f: PickerFolder) {
  if (f.here) return closePicker();
  if (refuseWhileBusy()) return;
  P.open = P.palette = false;
  P.data = null;
  rerender();
  try {
    await api.goToFolder(f.root);
    await changed();
    toast(`Now in ${folderLabel(f)}: ${branchLabel(f)}`);
  } catch (e) {
    toast(errorText(e), "error");
  }
}

function switchHere(name: string) {
  const f = here();
  if (!f || refuseWhileBusy()) return;
  if (f.editor) {
    toast("Close Unreal Editor first: switching changes the files it has open.", "error");
    return;
  }
  if (f.changed > 0) return askBeforeSwitch(name, f);
  work(`Switching ${folderLabel(f)} to ${name}...`, () => api.switchBranch(name, null), `Switched ${folderLabel(f)} to ${name}`);
}

function askBeforeSwitch(name: string, f: PickerFolder) {
  P.open = P.palette = false;
  rerender();
  const was = branchLabel(f);
  modal<void>((close) => {
    let pick: "stash" | "folder" = "stash";
    const stashName = h("input", { class: "bp-input", type: "text", value: f.branch ?? was, "aria-label": "Stash name" });
    const stashRow = h("div", { class: "bp-form" }, h("span", {}, "Stash name"), h("div", { class: "col gap-xs" }, stashName, h("span", { class: "muted small" }, "So you can find them again.")));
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
        h("span", { class: "bp-card-d" }, text),
      );
    const draw = () => {
      cards.replaceChildren(
        card("stash", "box", "Stash them, then switch", `Set aside, to bring back on ${was} later.`),
        card("folder", "folder", "Open it in a new folder", `Your changes stay here on ${was}. Both are open at once.`),
      );
      stashRow.hidden = pick !== "stash";
      go.textContent = pick === "stash" ? "Stash and switch" : "Open in a new folder...";
    };
    go.onclick = () => {
      close();
      if (pick === "folder") return newFolderDialog(name);
      const label = stashName.value.trim() || was;
      work(`Stashing your changes and switching to ${name}...`, () => api.switchBranch(name, label), `Stashed ${f.changed} changes as "${label}" and switched to ${name}`);
    };
    draw();
    return h(
      "div",
      { class: "card", style: "width: 560px" },
      h("h2", {}, `Switch to ${name}?`),
      h("p", { class: "muted" }, `This folder has ${f.changed} uncommitted changes on ${was}. Switching here would carry them over to ${name}.`),
      cards,
      stashRow,
      h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close() }, "Cancel"), go),
    );
  }, undefined);
}

function suggestFolder(name: string): string {
  const parent = P.data?.newFolderParent ?? "";
  const slug = name.split("/").pop() || name;
  return `${parent.replace(/[\\/]+$/, "")}${parent.includes("\\") ? "\\" : "/"}${slug}`;
}

function newFolderDialog(name: string) {
  if (refuseWhileBusy()) return;
  P.open = P.palette = false;
  rerender();
  modal<void>((close) => {
    const path = h("input", { class: "bp-input", type: "text", value: suggestFolder(name) });
    return h(
      "div",
      { class: "card", style: "width: 600px" },
      h("h2", {}, `Open ${name} in a new folder`),
      h(
        "div",
        { class: "bp-explain" },
        icon("folder", 16),
        h("span", {}, `A second copy of ${store.project?.displayName ?? "the project"} on disk, with ${name} open in it. It shares history and downloaded files with your other folders, but has its own Binaries and Saved: expect a full compile. Git calls this a worktree.`),
      ),
      h("div", { class: "bp-form" }, h("span", {}, "Folder"), path),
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
              work(`Making the folder for ${name}...`, () => api.openInNewFolder(name, folder), `Opened ${name} in a new folder`);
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
  const prefixes = ["feat/", "fix/", "wip/"];
  modal<void>((close) => {
    let where: "here" | "new" = f && f.changed > 0 ? "new" : "here";
    const name = h("input", { class: "bp-input", type: "text", value: prefixes[0], placeholder: "feat/my-change" });
    const starts = [...new Set([from, base, f?.branch].filter((b): b is string => !!b))];
    const fromSel = h("select", { class: "bp-input" }, ...starts.map((b) => h("option", { value: b }, b)));
    const path = h("input", { class: "bp-input", type: "text" });
    const pathRow = h("div", { class: "bp-form" }, h("span", {}, "Folder"), path);
    const cards = h("div", { class: "bp-cards" });
    const syncPath = () => {
      path.value = suggestFolder(name.value.trim() || "new-branch");
    };
    const draw = () => {
      const card = (id: typeof where, ic: string, title: string, text: string) =>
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
          h("span", { class: "bp-card-d" }, text),
        );
      const fl = f ? folderLabel(f) : "This folder";
      cards.replaceChildren(
        card("here", "branch", "In this folder", f && f.changed > 0 ? `${fl} switches to it. Your ${f.changed} uncommitted changes come along.` : `${fl} switches to it.`),
        card("new", "folder", "In a new folder", `${fl} stays on ${f ? branchLabel(f) : "its branch"}. Work on both at once; needs a full compile.`),
      );
      pathRow.hidden = where !== "new";
    };
    name.addEventListener("input", syncPath);
    syncPath();
    draw();
    return h(
      "div",
      { class: "card", style: "width: 600px" },
      h("h2", {}, "New branch"),
      h(
        "div",
        { class: "bp-form" },
        h("span", {}, "Name"),
        h(
          "div",
          { class: "col gap-xs" },
          name,
          h(
            "div",
            { class: "row gap-xs" },
            ...prefixes.map((pre) =>
              h(
                "button",
                {
                  class: "bp-chip",
                  onclick: () => {
                    name.value = pre + name.value.replace(/^[a-z]+\//, "");
                    syncPath();
                    name.focus();
                  },
                },
                pre,
              ),
            ),
          ),
        ),
        h("span", {}, "Starts from"),
        fromSel,
      ),
      h("div", { class: "col gap-s" }, h("span", { class: "small muted" }, "Where do you want to work on it?"), cards),
      pathRow,
      h(
        "div",
        { class: "actions end" },
        h("button", { class: "btn", onclick: () => close() }, "Cancel"),
        h(
          "button",
          {
            class: "btn primary",
            onclick: () => {
              const n = name.value.trim();
              if (!n || prefixes.includes(n)) return toast("Give the branch a name, like feat/door-sounds.", "error");
              if (P.data?.branches.some((b) => b.name === n)) return toast(`There's already a branch called ${n}.`, "error");
              close();
              const folder = where === "new" ? path.value.trim() : null;
              work(where === "new" ? `Making ${n} in a new folder...` : `Making ${n}...`, () => api.createBranch(n, fromSel.value, folder), where === "new" ? `Made ${n} in a new folder` : `Made ${n} and switched to it`);
            },
          },
          "Make branch",
        ),
      ),
    );
  }, undefined);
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
                work(`Removing ${f.name}...`, () => api.removeFolder(f.root, f.changed > 0), `Removed the folder ${f.name}`);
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
      work(`Deleting ${name}...`, () => api.deleteBranch(name, server.checked, loss.checked, check.serverSha, !!f), f ? `Deleted ${name} and its folder` : `Deleted ${name}`);
    };
    return h(
      "div",
      { class: "card", style: "width: 560px" },
      h("h2", {}, f ? `Delete ${name} and its folder?` : `Delete ${name}?`),
      h("p", { class: "muted" }, "A copy is kept as a restore point, so it can come back."),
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

function model() {
  const d = P.data;
  if (!d) return { folders: [] as PickerFolder[], local: [] as BranchRow[], server: [] as BranchRow[] };
  const folders = d.folders
    .filter((f) => matches(branchLabel(f)) || matches(f.name))
    .sort((a, b) => Number(b.here) - Number(a.here) || Number(b.main) - Number(a.main) || (branchRow(b.branch)?.time ?? 0) - (branchRow(a.branch)?.time ?? 0));
  const open = new Set(d.folders.map((f) => f.branch));
  const rest = d.branches.filter((b) => !open.has(b.name) && matches(b.name));
  const base = (b: BranchRow) => Number(b.name === d.baseBranch);
  const local = rest.filter((b) => b.local).sort((a, b) => base(b) - base(a) || b.time - a.time);
  const server = rest.filter((b) => !b.local).sort((a, b) => b.time - a.time);
  return { folders, local, server };
}

function folderMenu(e: MouseEvent, f: PickerFolder) {
  const entries: MenuEntry[] = [{ heading: folderLabel(f) }];
  if (!f.here) entries.push({ label: "Go to this folder", onClick: () => goTo(f) });
  entries.push({ label: "Open in file explorer", onClick: () => api.openPath(f.root).catch((err) => toast(errorText(err), "error")) });
  entries.push("separator");
  if (!f.main) entries.push({ label: "Remove folder...", danger: true, onClick: () => removeFolderDialog(f) });
  if (f.branch && f.branch !== P.data?.baseBranch && !f.here) entries.push({ label: "Delete branch and folder...", danger: true, onClick: () => deleteBranchDialog(f.branch!) });
  contextMenu(e, entries);
}

function branchMenu(e: MouseEvent, b: BranchRow) {
  const f = here();
  const entries: MenuEntry[] = [
    { heading: b.name },
    { label: `Switch ${f ? folderLabel(f) : "this folder"} to it`, onClick: () => switchHere(b.name) },
    { label: "Open in a new folder...", onClick: () => newFolderDialog(b.name) },
    { label: "New branch from it...", onClick: () => newBranchDialog(b.name) },
  ];
  if (b.name !== P.data?.baseBranch) entries.push("separator", { label: b.local ? "Delete branch..." : "Delete on the server...", danger: true, onClick: () => deleteBranchDialog(b.name) });
  contextMenu(e, entries);
}

function folderItem(f: PickerFolder, n: number) {
  const b = branchRow(f.branch);
  return h(
    "div",
    {
      class: `bp-row ${f.here ? "cur" : ""} ${n === P.hi ? "hi" : ""}`,
      title: f.top,
      onclick: () => goTo(f),
      oncontextmenu: (e: MouseEvent) => folderMenu(e, f),
    },
    f.here ? icon("check", 15) : h("span", { class: "bp-folder-ico" }, icon("folder", 15)),
    h(
      "div",
      { class: "col min0" },
      h(
        "span",
        { class: "bp-t" },
        h("span", { class: "ellipsis strong" }, branchLabel(f)),
        f.branch === P.data?.baseBranch && h("span", { class: "bp-tag base" }, "base"),
        !f.branch && h("span", { class: "bp-tag warn" }, "detached"),
        f.claude && h("span", { class: "bp-tag claude" }, "Claude"),
        f.editor && h("span", { class: "bp-dot", title: "Unreal Editor is open from this folder" }),
      ),
      h(
        "span",
        { class: "bp-s" },
        h("span", { class: "ellipsis" }, f.here ? `${folderLabel(f)} · you're here` : folderLabel(f)),
        f.changed > 0 && h("span", {}, `${f.changed} uncommitted`),
        !f.compiled && h("span", { class: "warn-text" }, "not compiled"),
      ),
    ),
    h(
      "div",
      { class: "bp-r" },
      h("span", { class: "bp-meta col" }, aheadBehind(b), b && h("span", {}, ago(b.time))),
      h(
        "span",
        { class: "bp-acts" },
        !f.here &&
          h(
            "button",
            {
              class: "btn small primary",
              onclick: (e: Event) => {
                e.stopPropagation();
                goTo(f);
              },
            },
            "Go there",
          ),
        h(
          "button",
          {
            class: "icon-btn",
            title: "More",
            "aria-label": `More for ${folderLabel(f)}`,
            onclick: (e: MouseEvent) => {
              e.stopPropagation();
              folderMenu(e, f);
            },
          },
          icon("settings", 15),
        ),
      ),
    ),
  );
}

function branchItem(b: BranchRow, n: number) {
  const f = here();
  const where = f ? folderLabel(f) : "this folder";
  return h(
    "div",
    {
      class: `bp-row ${n === P.hi ? "hi" : ""}`,
      title: `Click: switch ${where} to ${b.name}`,
      onclick: () => switchHere(b.name),
      oncontextmenu: (e: MouseEvent) => branchMenu(e, b),
    },
    h("span", { class: "bp-faint" }, icon("branch", 15)),
    h(
      "div",
      { class: "col min0" },
      h("span", { class: "bp-t" }, h("span", { class: "ellipsis" }, b.name), b.name === P.data?.baseBranch && h("span", { class: "bp-tag base" }, "base")),
      h("span", { class: "bp-s" }, b.local ? (b.onServer ? "not open in a folder" : "not open · only on this computer") : `on the server · ${b.subject}`),
    ),
    h(
      "div",
      { class: "bp-r" },
      h("span", { class: "bp-meta col" }, aheadBehind(b), h("span", {}, ago(b.time))),
      h(
        "span",
        { class: "bp-acts" },
        h(
          "button",
          {
            class: "btn small",
            title: `Switch ${where} to ${b.name}`,
            onclick: (e: Event) => {
              e.stopPropagation();
              switchHere(b.name);
            },
          },
          "Switch here",
        ),
        h(
          "button",
          {
            class: "btn small",
            title: "Keep this folder as it is and open the branch in a second one",
            onclick: (e: Event) => {
              e.stopPropagation();
              newFolderDialog(b.name);
            },
          },
          icon("plus", 13),
          "New folder",
        ),
      ),
    ),
  );
}

/// The rows in the order they show, for the keyboard.
function rows(): (["f", PickerFolder] | ["b", BranchRow])[] {
  const v = visible();
  return [
    ...v.folders.map((f) => ["f", f] as ["f", PickerFolder]),
    ...v.local.map((b) => ["b", b] as ["b", BranchRow]),
    ...v.server.map((b) => ["b", b] as ["b", BranchRow]),
  ];
}

/// What the list shows: searching shows everything; otherwise the newest other branches, and
/// the older ones and the server's only when asked.
function visible() {
  const { folders, local, server } = model();
  const all = !!P.query;
  const shownLocal = all || P.showOlder ? local : local.slice(0, RECENT);
  return {
    folders,
    local: shownLocal,
    older: local.length - shownLocal.length,
    server: all || P.showServer ? server : [],
    serverHidden: all || P.showServer ? 0 : server.length,
  };
}

function list() {
  const v = visible();
  P.hi = Math.min(P.hi, Math.max(0, rows().length - 1));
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
        rerender();
        focusFind();
      } else if (e.key === "Enter" && flat[P.hi]) {
        // Otherwise the same key press also answers the dialog it opens.
        e.preventDefault();
        const [kind, x] = flat[P.hi];
        if (kind === "f") goTo(x);
        else if (e.altKey) newFolderDialog(x.name);
        else switchHere(x.name);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePicker();
      }
    },
  });
  const f = here();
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
  const nothing = P.query && !v.folders.length && !v.local.length && !v.server.length;
  return h(
    "div",
    { class: `bp-list ${P.palette ? "palette" : ""}`, role: "dialog", "aria-label": "Branches and folders" },
    // Always in view: finding and making a branch.
    h("div", { class: "bp-head" }, find, h("button", { class: "btn primary bp-new", title: "Make a branch, here or in a new folder", onclick: () => newBranchDialog() }, icon("plus", 15), "New branch")),
    h(
      "div",
      { class: "bp-body", "data-keep-scroll": "branch-picker" },
      P.loading && h("div", { class: "bp-empty" }, h("span", { class: "spinner small" }), "Reading branches..."),
      nothing && h("div", { class: "bp-empty" }, `No branch or folder matches "${P.query}".`),
      v.folders.length > 0 && h("div", { class: "bp-sec" }, "Open in a folder", h("span", { class: "bp-why" }, "click to go there")),
      ...v.folders.map((x) => folderItem(x, n++)),
      v.local.length > 0 && h("div", { class: "bp-sec" }, "Other branches", h("span", { class: "bp-why" }, `click to switch ${f ? folderLabel(f) : "this folder"} to it`)),
      ...v.local.map((b) => branchItem(b, n++)),
      v.older > 0 && more(`Show ${v.older} older branches`, () => (P.showOlder = true)),
      v.server.length > 0 && h("div", { class: "bp-sec" }, "On the server", h("span", { class: "bp-why" }, "teammates' branches")),
      ...v.server.map((b) => branchItem(b, n++)),
      v.serverHidden > 0 && more(`Show ${v.serverHidden} branches that are only on the server`, () => (P.showServer = true)),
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

/// The control under the project name, with its drop-down.
export function branchControl() {
  const p = store.project!;
  const collapsed = store.sidebarCollapsed;
  const f = here();
  const folder = f ? folderLabel(f) : p.folder && !p.folder.main ? p.folder.name : "main folder";
  const branch = p.branch && p.branch !== "HEAD" ? p.branch : "detached";
  return h(
    "div",
    { class: "bp-wrap" },
    h(
      "button",
      {
        class: `bp-where ${P.open ? "open" : ""} ${collapsed ? "collapsed" : ""}`,
        title: `${branch} · ${folder} (Ctrl+K)`,
        "aria-label": `Branches and folders: ${branch}, ${folder}`,
        "aria-expanded": P.open ? "true" : "false",
        onclick: (e: Event) => {
          e.stopPropagation();
          togglePicker();
        },
      },
      icon("branch", 15),
      !collapsed &&
        h(
          "span",
          { class: "col grow min0" },
          h("span", { class: "ellipsis strong bp-where-b" }, branch),
          h("span", { class: "bp-where-f" }, icon("folder", 11), h("span", { class: "ellipsis" }, folder)),
        ),
      !collapsed && f && f.changed > 0 && h("span", { class: "bp-tag warn", title: `${f.changed} uncommitted changes` }, String(f.changed)),
      !collapsed && icon("chevronDown", 14),
    ),
  );
}

/// Where the drop-down goes: under the control. The sidebar scrolls and would cut it off, so it's
/// drawn over the page instead, at the control's place.
function dropPlace(): string {
  const a = document.querySelector(".bp-where")?.getBoundingClientRect();
  if (!a) {
    requestAnimationFrame(() => rerender());
    return "visibility: hidden";
  }
  return `left: ${Math.round(a.left)}px; top: ${Math.round(a.bottom + 6)}px`;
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
