// Builds: packaged builds on this computer and the team's on Nextcloud, ready to play or download.
import { api, type BuildSort, type BuildsInfo, type DownloadSnapshot, type RemoteBuild } from "../api";
import { go, openSettings } from "../nav";
import { busy, current, rerender, store } from "../store";
import { jobView, startJob } from "../job";
import { loadNextcloud, nextcloudConnected } from "../nextcloud";
import { errorText, formatDate, h, icon, modal, plural, showInFolderLabel, toast } from "../ui";
import type { BuildEntry } from "../api";
import { argsSummary, dropRetired, ignoredInShipping, presetPicker } from "../launchargs";
import { openLinkOr } from "../links";
import { dropdownMenu } from "../menu";

const b = {
  info: null as BuildsInfo | null,
  error: null as string | null,
  args: "",
  argsFor: "",
  /** The team's builds on Nextcloud; null until they're loaded or when not connected. */
  remote: null as RemoteBuild[] | null,
  remoteError: null as string | null,
  remoteLoading: false,
  /** When the Nextcloud list was loaded, in ms. */
  remoteAt: 0,
  filter: "all" as "all" | "local" | "cloud",
  query: "",
  /** Builds whose whole note is shown. */
  open: new Set<string>(),
  downloads: [] as DownloadSnapshot[],
  /** Builds being deleted now. */
  deleting: new Set<string>(),
  sort: "newest" as BuildSort,
  /** The build a link pointed at, highlighted for a moment. */
  focus: "",
};

/// Shows one build, for a `uedevhub://build/<name>` link: clears the filters, scrolls to it and
/// highlights it. The list may still be loading, so it keeps looking for a few seconds.
export function focusBuild(name: string) {
  b.filter = "all";
  b.query = "";
  b.focus = name;
  if (store.screen !== "builds") go("builds");
  else rerender();
  let tries = 0;
  const find = () => {
    const row = [...document.querySelectorAll<HTMLElement>(".build-row[data-build]")].find((r) => r.dataset.build === name);
    if (row) row.scrollIntoView({ block: "center", behavior: "smooth" });
    else if (++tries < 20) return setTimeout(find, 250);
    else if (b.focus === name) toast(`There's no build called ${name} here or on Nextcloud.`, "error");
    setTimeout(() => {
      if (b.focus === name) {
        b.focus = "";
        rerender();
      }
    }, 4000);
  };
  setTimeout(find, 50);
}

export async function loadBuilds() {
  const gen = store.gen;
  api
    .listDownloads()
    .then((d) => current(gen) && setDownloads(d))
    .catch(() => {});
  loadRemote();
  try {
    const info = await api.listBuilds();
    if (!current(gen)) return;
    b.info = info;
    // The parameters from last time, once per project.
    const root = store.project?.root ?? "";
    if (b.argsFor !== root) {
      b.argsFor = root;
      b.args = dropRetired(store.prefs?.buildArgs ?? "");
      b.sort = store.prefs?.buildSort ?? "newest";
    }
    b.error = null;
  } catch (e) {
    if (!current(gen)) return;
    b.error = errorText(e);
  }
  rerender();
}

/// Loads the team's builds from Nextcloud. Without `force`, a list from the last minute is kept,
/// so switching pages doesn't ask the server every time.
async function loadRemote(force = false) {
  if (!store.project?.uploadConfigured) return;
  const gen = store.gen;
  if (!store.nextcloud) await loadNextcloud();
  if (!current(gen)) return;
  if (!nextcloudConnected()) {
    b.remote = null;
    rerender();
    return;
  }
  if (!force && (b.remoteLoading || (b.remote && Date.now() - b.remoteAt < 60_000))) return;
  b.remoteLoading = true;
  rerender();
  try {
    const remote = await api.nextcloudBuilds();
    if (!current(gen)) return;
    b.remote = remote;
    b.remoteError = null;
    b.remoteAt = Date.now();
  } catch (e) {
    if (!current(gen)) return;
    b.remoteError = errorText(e);
  }
  b.remoteLoading = false;
  rerender();
}

export function resetBuilds() {
  b.info = null;
  b.argsFor = "";
  b.remote = null;
  b.remoteError = null;
  b.remoteAt = 0;
  b.open.clear();
}

/// What decides the shape of a download's elements; the rest is updated in place.
const shapeOf = (list: DownloadSnapshot[]) => list.map((d) => `${d.name}|${d.phase}|${progressOf(d) === null}`).join(";");

/// From the `downloads` event. Progress updates the elements that are there instead of drawing
/// the page again: a new button under a still cursor isn't :hover, so it would flicker between
/// its percent and Cancel.
export function setDownloads(d: DownloadSnapshot[]) {
  const same = shapeOf(d) === shapeOf(b.downloads);
  b.downloads = d;
  const downloading = d.some((x) => x.phase !== "failed");
  if (downloading !== store.downloading) {
    store.downloading = downloading;
    return rerender();
  }
  if (store.screen !== "builds") return;
  if (!same || !updateInPlace()) rerender();
}

function setRing(el: Element | null, fraction: number | null) {
  const bar = el?.querySelector<SVGCircleElement>(".ring .bar");
  if (!bar) return false;
  const c = 2 * Math.PI * 7;
  bar.setAttribute("stroke-dashoffset", String(c * (1 - (fraction ?? 0.2))));
  return true;
}

function setText(el: Element | null | undefined, text: string) {
  if (!el) return false;
  if (el.textContent !== text) el.textContent = text;
  return true;
}

/// Updates progress on the page. False when something it needs isn't there.
function updateInPlace(): boolean {
  const main = document.querySelector("main");
  if (!main) return false;
  const find = (attr: string, name: string) => main.querySelector(`[${attr}="${CSS.escape(name)}"]`);
  for (const d of b.downloads) {
    const p = progressOf(d);
    // The row's button only exists while the build is in the list.
    const btn = find("data-dl-btn", d.name);
    if (btn && d.phase !== "failed") {
      if (!setRing(btn, p) || !setText(btn.querySelector(".pct"), buttonLabel(d)) || !setText(find("data-dl-sub", d.name), subLabel(d))) return false;
    }
    const item = find("data-dl-item", d.name);
    if (!item) return false;
    if (d.phase === "failed") continue;
    const bar = item.querySelector<HTMLElement>(".bar-line > i");
    if (!setRing(item, p) || !bar || !setText(item.querySelector(".dl-text"), itemText(d))) return false;
    bar.style.width = `${(p ?? 0) * 100}%`;
  }
  const total = main.querySelector(".dl-total");
  if (total) setText(total, totalText());
  return true;
}

const buttonLabel = (d: DownloadSnapshot) => (d.phase === "unpack" ? "Unpacking" : `${Math.floor((progressOf(d) ?? 0) * 100)}%`);
const subLabel = (d: DownloadSnapshot) => (d.phase === "unpack" ? "Almost there" : d.size ? gbPair(d.got, d.size) : "Starting...");

function itemText(d: DownloadSnapshot): string {
  if (d.phase === "failed") return d.error ?? "Failed.";
  if (d.phase === "unpack") return "Unpacking into the Builds folder";
  return d.size ? `${size(d.got)} of ${size(d.size)}${d.speed ? ` · ${(d.speed / 1e6).toFixed(0)} MB/s` : ""}` : "Starting...";
}

function totalText(): string {
  const active = b.downloads.filter((d) => d.phase !== "failed");
  return gbPair(
    active.reduce((a, d) => a + d.got, 0),
    active.reduce((a, d) => a + d.size, 0),
  );
}

/// From the `build-downloaded` event: the new build is in the builds folder.
export function onBuildDownloaded(name: string) {
  toast(`${name} is ready to play.`);
  if (store.screen === "builds") loadBuilds();
  else b.info = null;
}

/// Uploads a build. With build info on, asks for the note first, starting from the one it has.
async function upload(x: BuildEntry) {
  if (!store.project?.buildInfo) return startJob(() => api.startUpload(x.path));
  let note = x.note ?? "";
  const go = await modal<boolean>(
    (close) =>
      h(
        "div",
        { class: "card wide col gap" },
        h("h2", {}, "Upload to Nextcloud"),
        h("p", { class: "muted small mono break" }, x.name),
        h(
          "label",
          { class: "field" },
          h("span", { class: "small" }, "Note for the team ", h("span", { class: "muted" }, "(optional)")),
          h("textarea", {
            rows: 3,
            name: "upload-note",
            maxlength: 1000,
            placeholder: "Who it's for or what changed",
            value: note,
            oninput: (e: Event) => (note = (e.target as HTMLTextAreaElement).value),
          }),
          h("span", { class: "muted small" }, "Saved with the build and uploaded with it, for the team's build announcements."),
        ),
        h("div", { class: "actions end" }, h("button", { class: "btn", onclick: () => close(false) }, "Cancel"), h("button", { class: "btn primary", onclick: () => close(true) }, icon("upload", 16), "Upload")),
      ),
    false,
  );
  if (go) await startJob(() => api.startUpload(x.path, note.trim() || null));
}

async function play(path: string, buildType: string | null) {
  try {
    const args = b.args.trim();
    const ignored = buildType === "Shipping" ? ignoredInShipping(args) : [];
    if (ignored.length) toast(`This is a Shipping build, so it ignores ${ignored.join(", ")}.`, "error");
    await api.runBuild(path, args);
    if (store.prefs) store.prefs.buildArgs = args;
    const l = b.info?.builds.find((x) => x.path === path);
    if (l) {
      l.playedAt = Math.floor(Date.now() / 1000);
      if (b.sort === "played") rerender();
    }
    toast(args ? `Starting the game with ${args}` : "Starting the game...");
  } catch (e) {
    toast(errorText(e), "error");
  }
}

async function download(r: RemoteBuild) {
  try {
    await api.startDownload(r.name, r.remotePath);
  } catch (e) {
    toast(errorText(e), "error");
  }
}

const cancelDownload = (name: string) => api.cancelDownload(name).catch((e) => toast(errorText(e), "error"));

/// Downloading, unpacking, uploading or being deleted: no deleting it then.
function busyBuild(name: string): boolean {
  if (b.deleting.has(name)) return true;
  if (b.downloads.some((d) => d.name === name && d.phase !== "failed")) return true;
  const j = store.job?.snapshot;
  return !!j && !j.finished && j.kind === "upload" && j.subtitle === name;
}

/// Deletes the local copy of a build, after asking. Nextcloud is never touched.
async function deleteBuild(x: Row) {
  const l = x.local;
  if (!l || busyBuild(l.name)) return;
  const known = !!b.remote && !b.remoteError;
  const canUpload = !!store.project?.uploadConfigured && nextcloudConnected() && !!l.exe;
  const choice = await modal<"cancel" | "delete" | "upload">(
    (close) =>
      h(
        "div",
        { class: "card col gap" },
        h("h2", {}, "Delete from this computer?"),
        h("p", { class: "muted small mono break" }, l.name),
        x.remote
          ? h("p", { class: "muted" }, "It stays on Nextcloud, so you can download it again.")
          : h(
              "p",
              { class: "warn-text" },
              known
                ? "This build was never uploaded to Nextcloud. Deleting it loses it for good."
                : "Nextcloud can't be checked right now, so it may not be uploaded. Deleting it may lose it for good.",
            ),
        h(
          "div",
          { class: "actions end" },
          h("button", { class: "btn", onclick: () => close("cancel") }, "Cancel"),
          !x.remote && canUpload && h("button", { class: "btn", onclick: () => close("upload") }, icon("upload", 15), "Upload first"),
          h("button", { class: x.remote ? "btn primary" : "btn danger", onclick: () => close("delete") }, icon("trash", 15), "Delete"),
        ),
      ),
    "cancel",
  );
  if (choice === "upload") return upload(l);
  if (choice !== "delete") return;
  b.deleting.add(l.name);
  rerender();
  try {
    const name = await api.deleteBuild(l.path);
    toast(`Deleted ${name} from this computer.`);
  } catch (e) {
    toast(errorText(e), "error");
  }
  b.deleting.delete(l.name);
  await loadBuilds();
}

// ---------- One list from both places ----------

interface Row {
  name: string;
  /** Seconds since the epoch: when it was packaged, if known. */
  date: number;
  /** When it came onto this computer: downloaded, or packaged here. */
  arrived: number | null;
  /** True when `arrived` is a download, not packaging. */
  downloaded: boolean;
  played: number | null;
  local?: BuildEntry;
  remote?: RemoteBuild;
  forPlayers: boolean;
  buildType: string | null;
  branch: string | null;
  commit: string | null;
  note: string | null;
}

/// When a build was made, from its name: [InternalOnly-]<Project>-YY.MM.DD-HH.MM-<Platform>, local time.
function nameDate(name: string): number | null {
  const m = /-(\d{2})\.(\d{2})\.(\d{2})-(\d{2})\.(\d{2})-[^-]+$/.exec(name);
  if (!m) return null;
  const [y, mo, d, hh, mi] = m.slice(1).map(Number);
  const t = new Date(2000 + y, mo - 1, d, hh, mi).getTime();
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

/// "5 min ago", "3 h ago", "2 days ago".
function ago(sec: number): string {
  const s = Math.max(0, Date.now() / 1000 - sec);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${plural(Math.floor(s / 86400), "day")} ago`;
}

const seconds = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
};

function rows(): Row[] {
  const byName = new Map<string, Row>();
  for (const l of b.info?.builds ?? []) {
    byName.set(l.name, {
      name: l.name,
      // When it was made, not when the folder changed: a downloaded build keeps its place. A
      // build without build info or a standard name goes by its game's file time, which
      // unzipping keeps, before the folder's, which is when it was unpacked.
      date: seconds(l.createdAt) ?? nameDate(l.name) ?? l.exeModified ?? l.modified,
      arrived: l.downloadedAt ?? seconds(l.createdAt) ?? l.folderCreated,
      downloaded: l.downloadedAt !== null,
      played: l.playedAt,
      local: l,
      forPlayers: l.forPlayers,
      buildType: l.buildType,
      branch: l.branch,
      commit: l.commit,
      note: l.note,
    });
  }
  for (const r of b.remote ?? []) {
    const i = r.info;
    const row = byName.get(r.name);
    if (row) {
      row.remote = r;
      row.date = seconds(row.local?.createdAt) ?? seconds(i?.createdAt) ?? nameDate(r.name) ?? row.date;
      row.buildType ??= i?.configuration ?? null;
      row.branch ??= i?.branch ?? null;
      row.commit ??= i?.commit ?? null;
      row.note ??= i?.note ?? null;
    } else {
      byName.set(r.name, {
        name: r.name,
        date: seconds(i?.createdAt) ?? nameDate(r.name) ?? r.modified,
        arrived: null,
        downloaded: false,
        played: null,
        remote: r,
        forPlayers: i?.forPlayers ?? !r.name.startsWith("InternalOnly-"),
        buildType: i?.configuration ?? null,
        branch: i?.branch ?? null,
        commit: i?.commit ?? null,
        note: i?.note ?? null,
      });
    }
  }
  const list = [...byName.values()];
  if (b.sort === "oldest") return list.sort((x, y) => x.date - y.date);
  if (b.sort === "newest") return list.sort((x, y) => y.date - x.date);
  // By when it arrived or was played; the rest after, newest build first.
  return list.sort((x, y) => {
    const a = sortDate(x);
    const c = sortDate(y);
    if (a !== null && c !== null) return c - a;
    if (a !== null) return -1;
    if (c !== null) return 1;
    return y.date - x.date;
  });
}

const SORTS: Record<BuildSort, string> = {
  newest: "Newest build first",
  oldest: "Oldest build first",
  downloaded: "Recently downloaded",
  played: "Recently played",
};
/** The sort button's short label. */
const SORT_SHORT: Record<BuildSort, string> = {
  newest: "Newest build",
  oldest: "Oldest build",
  downloaded: "Recently downloaded",
  played: "Recently played",
};

/// The date the sort goes by; null when the build hasn't got one (never played, not here).
function sortDate(x: Row): number | null {
  if (b.sort === "downloaded") return x.arrived;
  if (b.sort === "played") return x.played;
  return x.date;
}

function groupOf(x: Row): string {
  const date = sortDate(x);
  if (date === null) return b.sort === "played" ? "Never played" : "Not on this computer";
  const at = new Date(date * 1000);
  if (b.sort === "oldest") {
    return at.getFullYear() === new Date().getFullYear() ? at.toLocaleDateString(undefined, { month: "long" }) : String(at.getFullYear());
  }
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(new Date()) - day(at)) / 864e5);
  return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days < 7 ? "This week" : "Earlier";
}

function setSort(sort: BuildSort) {
  if (b.sort === sort) return;
  b.sort = sort;
  if (store.prefs) store.prefs.buildSort = sort;
  api.setBuildSort(sort).catch((e) => toast(errorText(e), "error"));
  rerender();
}

function sortButton() {
  const entry = (sort: BuildSort) => ({ label: SORTS[sort], checked: b.sort === sort, onClick: () => setSort(sort) });
  return h(
    "button",
    {
      type: "button",
      class: "btn small sort-btn",
      title: `Sorted by: ${SORTS[b.sort]}`,
      "aria-label": `Sort: ${SORTS[b.sort]}`,
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      onclick: (e: MouseEvent) =>
        dropdownMenu(e.currentTarget as HTMLElement, [
          { heading: "Build date" },
          entry("newest"),
          entry("oldest"),
          "separator",
          { heading: "On this computer" },
          entry("downloaded"),
          entry("played"),
        ]),
    },
    icon("sort", 14),
    SORT_SHORT[b.sort],
    icon("chevron", 12),
  );
}

/// "Downloaded 2 h ago" or "Played 3 days ago", for the sorts that go by those.
function sortTag(x: Row) {
  const at = b.sort === "downloaded" ? x.arrived : b.sort === "played" ? x.played : null;
  if (at === null) return null;
  const what = b.sort === "played" ? "Played" : x.downloaded ? "Downloaded" : "Packaged here";
  return h("span", { class: "when-tag", title: new Date(at * 1000).toLocaleString() }, icon(b.sort === "played" ? "launch" : "clock", 12), `${what} ${ago(at)}`);
}

const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
const gbPair = (got: number, total: number) => `${(got / 1e9).toFixed(1)} / ${(total / 1e9).toFixed(1)} GB`;

/// A small progress ring. `fraction` null: still going, but nobody says how far.
function ring(fraction: number | null): HTMLElement {
  const c = 2 * Math.PI * 7;
  const wrap = document.createElement("span");
  wrap.innerHTML = `<svg class="ring${fraction === null ? " spin" : ""}" viewBox="0 0 18 18" aria-hidden="true"><circle class="track" cx="9" cy="9" r="7" fill="none" stroke-width="2.4"/><circle class="bar" cx="9" cy="9" r="7" fill="none" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - (fraction ?? 0.2))}"/></svg>`;
  return wrap.firstElementChild as HTMLElement;
}

function progressOf(d: DownloadSnapshot): number | null {
  if (d.phase === "unpack") return d.unpacked === null ? null : d.unpacked / 100;
  return d.size ? d.got / d.size : 0;
}

function actionCell(x: Row, primary: boolean) {
  const d = b.downloads.find((d) => d.name === x.name);
  if (d && d.phase !== "failed") {
    return h(
      "div",
      { class: "act" },
      h(
        "button",
        { class: "btn play-btn dl-busy", "data-dl-btn": x.name, title: "Cancel the download", "aria-label": `Cancel downloading ${x.name}`, onclick: () => cancelDownload(x.name) },
        ring(progressOf(d)),
        h("span", { class: "pct" }, buttonLabel(d)),
        h("span", { class: "cancel" }, "Cancel"),
      ),
      h("div", { class: "dl-sub", "data-dl-sub": x.name }, subLabel(d)),
    );
  }
  if (!x.local && x.remote) {
    const r = x.remote;
    return h(
      "div",
      { class: "act" },
      h(
        "button",
        { class: "btn play-btn", title: d ? `Try again: ${d.error ?? ""}` : `Download ${x.name} (${size(r.size)}) into the Builds folder`, onclick: () => download(r) },
        icon(d ? "refresh" : "download", 15),
        d ? "Retry" : "Get",
      ),
      h("div", { class: d ? "dl-sub error-text" : "dl-sub" }, d ? "Failed" : size(r.size)),
    );
  }
  const l = x.local!;
  return h(
    "div",
    { class: "act" },
    h(
      "button",
      {
        class: primary ? "btn primary play-btn" : "btn play-btn",
        disabled: !l.exe,
        title: l.exe ? `Play ${l.name}` : "This build has no game to start",
        "aria-label": `Play ${l.name}`,
        onclick: () => play(l.path, l.buildType),
      },
      icon("launch", 15, 'fill="currentColor" stroke="none"'),
      "Play",
    ),
  );
}

function whereTag(x: Row) {
  if (!b.remote) return null;
  if (x.local && x.remote) return h("span", { class: "where both", title: "On this computer and on Nextcloud" }, icon("check", 13), "Local and on Nextcloud");
  if (x.remote) return h("span", { class: "where cloud", title: "Only on Nextcloud" }, icon("cloud", 13), "Nextcloud only");
  return h("span", { class: "where", title: "Only on this computer" }, icon("monitor", 13), "Only on this computer");
}

function buildRow(x: Row, primary: boolean, canUpload: boolean) {
  const open = b.open.has(x.name);
  const long = !!x.note && (x.note.length > 150 || x.note.includes("\n"));
  const l = x.local;
  return h(
    "li",
    { class: `build-row${x.local ? "" : " remote"}${b.focus === x.name ? " focused" : ""}`, "data-build": x.name },
    actionCell(x, primary),
    h(
      "div",
      { class: "col min0 build-text" },
      h("span", { class: "name", title: x.name }, x.name),
      h(
        "span",
        { class: "meta" },
        formatDate(x.date),
        sortTag(x),
        h("span", { class: `pill ${x.forPlayers ? "on" : "changed"}` }, x.forPlayers ? "Public build" : "Internal testing"),
        x.buildType && h("span", { class: "pill" }, x.buildType),
        x.branch && h("span", { class: "branch-tag", title: "Branch" }, icon("branch", 12), x.branch),
        x.commit && h("span", { class: "mono-tag", title: "Commit" }, x.commit),
        l && !l.exe && h("span", {}, "No game inside"),
        b.sort !== "downloaded" &&
          b.sort !== "played" &&
          l?.downloadedAt &&
          Date.now() / 1000 - l.downloadedAt < 7 * 86400 &&
          h("span", { class: "muted", title: new Date(l.downloadedAt * 1000).toLocaleString() }, `Downloaded ${ago(l.downloadedAt)}`),
        whereTag(x),
      ),
      x.note &&
        h(
          "button",
          {
            type: "button",
            class: open ? "note open" : "note",
            title: long ? (open ? "Show less" : "Show the whole note") : null,
            "aria-expanded": long ? String(open) : null,
            onclick: () => {
              if (!long) return;
              if (open) b.open.delete(x.name);
              else b.open.add(x.name);
              rerender();
            },
          },
          h("span", { class: "txt" }, x.note),
          long && h("span", { class: "more" }, open ? "Less" : "More"),
        ),
    ),
    h(
      "div",
      { class: "tools" },
      l &&
        canUpload &&
        !x.remote &&
        h(
          "button",
          {
            class: "btn small",
            disabled: !l.exe || busy(),
            title: nextcloudConnected() ? "Upload this build to Nextcloud" : "Connect to Nextcloud in Settings first",
            onclick: () => (nextcloudConnected() ? upload(l) : openSettings()),
          },
          icon("upload", 14),
          "Upload",
        ),
      l?.zip && h("button", { class: "btn small", title: l.zip, onclick: () => api.revealPath(l.zip!).catch((e) => toast(errorText(e), "error")) }, icon("file", 14), "Zip"),
      l && h("button", { class: "icon-btn", title: showInFolderLabel(), "aria-label": `${showInFolderLabel()}: ${l.name}`, onclick: () => api.revealPath(l.exe ?? l.path).catch((e) => toast(errorText(e), "error")) }, icon("folder", 16)),
      l &&
        h(
          "button",
          {
            class: "icon-btn",
            disabled: busyBuild(l.name),
            title: busyBuild(l.name) ? "Busy with this build" : "Delete from this computer",
            "aria-label": `Delete ${l.name} from this computer`,
            onclick: () => deleteBuild(x),
          },
          b.deleting.has(l.name) ? h("span", { class: "spinner small" }) : icon("trash", 16),
        ),
      !l &&
        x.remote &&
        h("button", { class: "icon-btn", title: "Open on Nextcloud", "aria-label": `Open ${x.name} on Nextcloud`, onclick: () => openLinkOr(x.remote!.webUrl) }, icon("external", 16)),
    ),
  );
}

function downloadsCard() {
  if (!b.downloads.length) return null;
  const total = b.downloads.reduce((a, d) => a + (d.phase === "failed" ? 0 : d.size), 0);
  const running = b.downloads.filter((d) => d.phase !== "failed").length;
  return h(
    "section",
    { class: "card col gap-s dl-card", "aria-labelledby": "downloads" },
    h(
      "div",
      { class: "row space-between" },
      h("h2", { id: "downloads" }, running ? `Downloading ${running}` : "Downloads"),
      running > 0 && total > 0 && h("span", { class: "muted small tabular dl-total" }, totalText()),
    ),
    ...b.downloads.map((d) => {
      const p = progressOf(d);
      return h(
        "div",
        { class: "dl-item", "data-dl-item": d.name },
        d.phase === "failed" ? h("span", { class: "error-text" }, icon("alert", 18)) : ring(p),
        h(
          "div",
          { class: "min0" },
          h("div", { class: "ellipsis small strong", title: d.name }, d.name),
          d.phase !== "failed" && h("div", { class: p === null ? "bar-line indet" : "bar-line" }, h("i", { style: `width:${(p ?? 0) * 100}%` })),
          h(
            "div",
            { class: d.phase === "failed" ? "small error-text break dl-text" : "muted small tabular dl-text" },
            itemText(d),
          ),
        ),
        h("button", { class: "icon-btn", title: d.phase === "failed" ? "Dismiss" : "Cancel", "aria-label": `${d.phase === "failed" ? "Dismiss" : "Cancel"} ${d.name}`, onclick: () => cancelDownload(d.name) }, icon("x", 15)),
      );
    }),
    h("span", { class: "muted small" }, "Closing the hub stops them; Get continues where it stopped."),
  );
}

function cloudLine() {
  if (!store.project?.uploadConfigured) return null;
  const nc = store.nextcloud;
  if (nc && !nc.loginName)
    return h(
      "div",
      { class: "inline-hint" },
      icon("cloud", 18),
      h("span", { class: "grow" }, "Connect to Nextcloud in Settings to also see the team's builds and download them."),
      h("button", { class: "btn small", onclick: () => openSettings() }, "Open Settings"),
    );
  if (b.remoteError)
    return h(
      "div",
      { class: "banner warn row gap-s" },
      h("span", { class: "grow" }, `Couldn't load the builds on Nextcloud, so only the ones on this computer are shown. ${b.remoteError}`),
      h("button", { class: "btn small", disabled: b.remoteLoading, onclick: () => loadRemote(true) }, icon("refresh", 14), "Try again"),
    );
  if (!b.remote) return h("div", { class: "cloud-line" }, h("span", { class: "dot" }), h("span", {}, "Checking Nextcloud for the team's builds..."));
  const at = new Date(b.remoteAt);
  return h(
    "div",
    { class: "cloud-line" },
    h("span", { class: "dot ok" }),
    h(
      "span",
      {},
      `${b.remote.length} ${b.remote.length === 1 ? "build" : "builds"} on Nextcloud · ${b.remoteLoading ? "checking..." : `checked at ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`}`,
    ),
  );
}

export function buildsScreen() {
  if (store.job?.snapshot.kind === "upload") return jobView([], loadBuilds);
  const info = b.info;
  const canUpload = !!store.project?.uploadConfigured;
  const all = rows();
  const counts = { all: all.length, local: all.filter((x) => x.local).length, cloud: all.filter((x) => !x.local).length };
  const q = b.query.trim().toLowerCase();
  const shown = all
    .filter((x) => b.filter === "all" || (b.filter === "local" ? !!x.local : !x.local))
    .filter((x) => !q || [x.name, x.note, x.branch, x.commit].some((s) => s?.toLowerCase().includes(q)));
  const firstPlayable = all.find((x) => x.local?.exe)?.name;
  const hasLocal = !!info && info.builds.length > 0;

  const list: HTMLElement[] = [];
  let group = "";
  for (const x of shown) {
    const g = groupOf(x);
    if (g !== group) {
      list.push(h("li", { class: "group-label", "aria-hidden": "true" }, g));
      group = g;
    }
    list.push(buildRow(x, x.name === firstPlayable, canUpload));
  }

  return h(
    "main",
    { class: "main narrow builds-page" },
    h(
      "header",
      { class: "page-head" },
      h(
        "div",
        { class: "col gap-xs" },
        h("h1", {}, "Builds"),
        h("p", { class: "muted" }, canUpload ? "Builds on this computer and the team's on Nextcloud." : "Packaged builds on this computer."),
      ),
      h(
        "div",
        { class: "row gap-s" },
        // Where the Launch page keeps its Refresh: the builds here and the team's on Nextcloud.
        canUpload &&
          nextcloudConnected() &&
          h(
            "button",
            { class: "btn", title: "Look for new builds here and on Nextcloud", disabled: b.remoteLoading, onclick: () => (loadRemote(true), loadBuilds()) },
            b.remoteLoading ? h("span", { class: "spinner small" }) : icon("refresh", 16),
            "Refresh",
          ),
        info && h("button", { class: "btn", onclick: () => api.openPath(info.buildsDir).catch((e) => toast(errorText(e), "error")) }, icon("folder", 16), "Open the Builds folder"),
        canUpload &&
          nextcloudConnected() &&
          store.nextcloud?.webFolderUrl &&
          h("button", { class: "btn", onclick: () => openLinkOr(store.nextcloud!.webFolderUrl!) }, icon("cloud", 16), "Open on Nextcloud"),
        h("button", { class: "btn primary", onclick: () => go("package") }, icon("package", 16), "Package a new build"),
      ),
    ),
    b.error && h("div", { class: "banner error" }, b.error),
    cloudLine(),
    // On a wide window the side column sits beside the list and stays in view while it
    // scrolls; on a narrower one, above it.
    h(
      "div",
      { class: "builds-layout" },
      (hasLocal || b.downloads.length > 0) &&
        h(
          "div",
          { class: "builds-side" },
          downloadsCard(),
          hasLocal &&
            h(
              "section",
              { class: "card col gap-s", "aria-labelledby": "args" },
              h("h2", { id: "args" }, "Launch parameters"),
              h("input", {
                type: "text",
                name: "build-args",
                class: "mono",
                "aria-label": "Launch parameters",
                value: b.args,
                spellcheck: "false",
                oninput: (e: Event) => (b.args = (e.target as HTMLInputElement).value),
                onchange: rerender,
              }),
              presetPicker({ value: b.args, set: (v) => (b.args = v), team: store.project?.launchPresets ?? [], rerender }),
              argsSummary(b.args, "Play starts the game", info!.builds.some((x) => x.buildType === "Shipping") ? undefined : false),
              h("span", { class: "muted small" }, "Used for every Play below and remembered for this project. Hover a preset to see its flags."),
            ),
        ),
      !info
        ? h("p", { class: "muted" }, "Loading...")
        : all.length === 0
          ? h(
              "section",
              { class: "card" },
              h("p", { class: "muted" }, b.remoteLoading ? "Looking for builds..." : "No builds yet. Package the game and it shows up here."),
            )
          : h(
              "section",
              { class: "card builds-main", "aria-label": "Builds" },
              h(
                "div",
                { class: "builds-toolbar" },
                b.remote &&
                  h(
                    "div",
                    { class: "segmented builds-filter", role: "group", "aria-label": "Show" },
                    ...(
                      [
                        ["all", null, "All", counts.all],
                        ["local", "monitor", "On this computer", counts.local],
                        ["cloud", "cloud", "Only on Nextcloud", counts.cloud],
                      ] as const
                    ).map(([key, ic, label, n]) =>
                      h(
                        "button",
                        {
                          type: "button",
                          class: b.filter === key ? "seg on" : "seg",
                          "aria-pressed": String(b.filter === key),
                          onclick: () => {
                            b.filter = key;
                            rerender();
                          },
                        },
                        ic && icon(ic, 13),
                        label,
                        h("span", { class: "seg-n" }, String(n)),
                      ),
                    ),
                  ),
                sortButton(),
                h(
                  "label",
                  { class: "search grow" },
                  icon("search", 15),
                  h("input", {
                    type: "search",
                    placeholder: "Search names, notes, branches",
                    "aria-label": "Search builds",
                    value: b.query,
                    oninput: (e: Event) => {
                      b.query = (e.target as HTMLInputElement).value;
                      rerender();
                    },
                  }),
                ),
              ),
              shown.length ? h("ul", { class: "list builds" }, ...list) : h("p", { class: "muted builds-none" }, "No builds match."),
            ),
    ),
  );
}
