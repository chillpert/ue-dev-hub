// The home screen: Update & Launch with what it will do, the IDE, your branch, and what the
// team pushed. One layout for everyone, made to fill a big window evenly.
import { open } from "@tauri-apps/plugin-dialog";
import { api, type BuildResult, type HomeStatus, type Progress, type UpdateInfo } from "../api";
import { blockingCount, busy as anythingRunning, busyLabel, current, jobRunning, rerender, store } from "../store";
import { errorText, h, icon, modal, plural, toast } from "../ui";
import { contextMenu } from "../menu";
import { avatar, avatarsVersion, loadAvatars } from "../avatars";
import { runChecks } from "./setup";
import { LiveOutput } from "../output";
import { go } from "../nav";
import { prefillReport } from "./report";

type StepId = "setup" | "update" | "build" | "launch";
type StepState = "idle" | "running" | "done" | "failed" | "skipped";
/// Update & Launch, Launch without updating, or Update & compile (no editor).
type Mode = "updateLaunch" | "launch" | "update";
const MODE_NAMES: Record<Mode, string> = { updateLaunch: "Update & Launch", launch: "Launch", update: "Update & compile" };

interface Problem {
  title: string;
  message: string;
  errors?: string[];
  logPath?: string | null;
}

const ideState = { ides: [] as { id: string; name: string }[], ide: null as string | null, loaded: "" };

export function forgetIdeChoice() {
  ideState.loaded = "";
}

async function loadIdes() {
  const root = store.project?.root ?? "";
  if (ideState.loaded === root) return;
  ideState.loaded = root;
  const gen = store.gen;
  const r = await api.ideChoices().catch(() => null);
  if (!current(gen)) return;
  ideState.ides = r?.ides ?? [];
  ideState.ide = r?.ide ?? null;
  rerender();
}

const launch = {
  running: false,
  /// What the last run did, so "Try again" repeats the same thing.
  lastMode: "updateLaunch" as Mode,
  /// Cancel was pressed: the flow stops before its next step.
  stopping: false,
  /// The update itself is being applied, which can't be stopped halfway.
  applying: false,
  logOpen: false,
  steps: {} as Record<StepId, { state: StepState; note: string }>,
  progress: null as Progress | null,
  /// Cancel compile was pressed and the compiler is being stopped.
  cancelling: false,
  problem: null as Problem | null,
  status: null as HomeStatus | null,
  statusError: null as string | null,
  fetching: false,
};

function resetSteps() {
  for (const id of ["setup", "update", "build", "launch"] as StepId[]) launch.steps[id] = { state: "idle", note: "" };
  launch.progress = null;
  launch.problem = null;
}
resetSteps();

// ---------- Watching the editor ----------

/// After a launch, the Unreal Editor tile follows the real editor: "Running" once it shows up,
/// and back to normal once it's closed, instead of keeping the note from when it started.
const editorWatch = { seen: false, busy: false, last: null as boolean | null, launched: false };
const editorListeners: ((running: boolean) => void)[] = [];

/// Package and Test a map follow the editor too, so their "close Unreal Editor first" clears.
export function onEditorChange(fn: (running: boolean) => void) {
  editorListeners.push(fn);
}

async function watchEditor() {
  if (editorWatch.busy || !store.project || document.visibilityState !== "visible") return;
  editorWatch.busy = true;
  try {
    const running = await api.editorRunning();
    if (editorWatch.last !== running) {
      editorWatch.last = running;
      for (const fn of editorListeners) fn(running);
    }
    if (launch.status && launch.status.editorRunning !== running) {
      launch.status.editorRunning = running;
      rerender();
    }
    const st = launch.steps.launch;
    if (!launch.running && st.state === "done") {
      if (running && st.note !== "Running" && st.note !== "Already running") {
        editorWatch.seen = true;
        setStep("launch", "done", "Running");
        if (editorWatch.launched) {
          editorWatch.launched = false;
          api.editorStarted().catch(() => {});
        }
      } else if (!running && editorWatch.seen) {
        // The editor was closed: back to the normal state of all tiles.
        editorWatch.seen = false;
        resetSteps();
        rerender();
      }
    }
  } catch {
    // Checking is best effort.
  }
  editorWatch.busy = false;
}
window.setInterval(watchEditor, 4000);

// ---------- Starting by itself ----------

const AUTO_SECONDS = 5;
const countdown = { left: 0, timer: 0, started: 0 };

function stopCountdown() {
  if (countdown.timer) clearInterval(countdown.timer);
  countdown.timer = 0;
  countdown.left = 0;
  countdown.started = 0;
  document.removeEventListener("keydown", onCountdownKey);
}

function onCountdownKey(e: KeyboardEvent) {
  if (e.key === "Escape") cancelCountdown();
}

export function cancelCountdown() {
  if (!countdown.left) return;
  stopCountdown();
  rerender();
}

/// Counts down, then starts Update & Launch, unless the person turned it off, something needs
/// fixing first, or something else is running. Called when the hub opens a project.
export function startCountdown() {
  const dialogOpen = !!document.querySelector(".backdrop");
  if (!store.autoLaunch || dialogOpen || launch.running || anythingRunning() || blockingCount() > 0 || store.screen !== "launch") return;
  stopCountdown();
  countdown.left = AUTO_SECONDS;
  countdown.started = performance.now();
  document.addEventListener("keydown", onCountdownKey);
  countdown.timer = window.setInterval(() => {
    countdown.left -= 1;
    if (countdown.left <= 0) {
      stopCountdown();
      // Re-check: a task may have started, a dialog opened, or the person moved on.
      if (store.screen === "launch" && !anythingRunning() && blockingCount() === 0 && !document.querySelector(".backdrop")) run("updateLaunch");
    }
    rerender();
  }, 1000);
  rerender();
}

export async function setAutoLaunch(enabled: boolean) {
  store.autoLaunch = enabled;
  if (!enabled) cancelCountdown();
  try {
    await api.setAutoLaunch(enabled);
  } catch (e) {
    toast(errorText(e), "error");
  }
  rerender();
}

/// The project names a Git hooks folder and the person hasn't said whether to use it. Setup's
/// check is a warning only then; once answered (or set up elsewhere) it isn't.
function hooksUnanswered() {
  return store.checks.some((c) => c.id === "gitHooks" && c.status === "warning");
}

function cancelCompile() {
  launch.cancelling = true;
  rerender();
  api
    .cancelJob()
    .catch((e) => toast(errorText(e), "error"))
    .finally(() => {
      launch.cancelling = false;
      rerender();
    });
}

export function isLaunching() {
  return launch.running;
}

export function setLaunchProgress(p: Progress) {
  if (!launch.running) return;
  // Kept for later; nothing shows it, so it doesn't repaint (it comes with every compiler line).
  launch.progress = p;
}

// Output of the launch flow, kept between renders.
export const launchOutput = new LiveOutput(3000);
export function appendLaunchLine(level: string, text: string) {
  launchOutput.append(level, text);
}

/// Reloads the home status. `fetch` also asks the server for new changes; `quiet` does that
/// without showing "Checking..." (for the automatic refreshes).
export async function loadHome(fetch: boolean, quiet = false) {
  const gen = store.gen;
  if (fetch) lastFetch = Date.now();
  if (!quiet) {
    launch.fetching = fetch;
    rerender();
  }
  // A quiet refresh, like the one when the window gets focus back, only repaints when something
  // changed. A repaint replaces what's under the mouse, which makes hover looks and tooltips flicker.
  const before = JSON.stringify([launch.status, launch.statusError, store.project?.branch]);
  try {
    const status = await api.homeStatus(fetch);
    if (!current(gen)) return;
    // The same object stays when nothing changed, so lists built from it aren't rebuilt.
    if (JSON.stringify(status) !== JSON.stringify(launch.status)) launch.status = status;
    launch.statusError = null;
    void loadAvatars(status.incoming.map((c) => c.email));
    if (store.project && store.project.branch !== status.branch) store.project.branch = status.branch;
  } catch (e) {
    if (!current(gen)) return;
    launch.statusError = errorText(e);
  }
  const changed = JSON.stringify([launch.status, launch.statusError, store.project?.branch]) !== before;
  if (!quiet || launch.fetching || changed) {
    launch.fetching = false;
    rerender();
  }
}

// ---------- Staying up to date ----------

/// Fetch again when coming back to the hub after this long, and in the background this often.
const FETCH_ON_FOCUS_MS = 3 * 60_000;
const FETCH_EVERY_MS = 10 * 60_000;
let lastFetch = 0;
let refreshing = false;

async function refreshHome(fetchAfter: number) {
  if (refreshing || !store.project || launch.running || launch.fetching || jobRunning()) return;
  refreshing = true;
  try {
    await loadHome(Date.now() - lastFetch >= fetchAfter, true);
  } finally {
    refreshing = false;
  }
}

// Coming back to the window picks up commits or branch switches made elsewhere.
window.addEventListener("focus", () => refreshHome(FETCH_ON_FOCUS_MS));
// While the window is open, look for the team's new changes now and then.
window.setInterval(() => {
  if (document.visibilityState === "visible") refreshHome(FETCH_EVERY_MS);
}, 60_000);

export function resetLaunch() {
  launch.status = null;
  incomingCache = null;
  launch.statusError = null;
  launch.fetching = false;
  // The editor being watched belongs to the previous project.
  editorWatch.seen = false;
  editorWatch.launched = false;
  editorWatch.last = null;
  launchOutput.clear();
  resetSteps();
}

function setStep(id: StepId, state: StepState, note = "") {
  launch.steps[id] = { state, note };
  rerender();
}

/// Stops the flow before its next step. Compiling has its own Cancel, and updating can't be
/// stopped halfway, so this is for the checks and the question before updating.
function stopFlow() {
  launch.stopping = true;
  rerender();
}

async function run(mode: Mode) {
  stopCountdown();
  if (launch.running || !store.project) return;
  if (anythingRunning()) {
    toast(`Wait for ${busyLabel()} to finish first.`, "error");
    return;
  }
  const update = mode !== "launch";
  const openEditor = mode !== "update";
  try {
    // Nothing else may start between the steps below, like packaging on a half-updated tree.
    await api.setFlow(MODE_NAMES[mode]);
  } catch (e) {
    toast(errorText(e), "error");
    return;
  }
  launch.running = true;
  launch.stopping = false;
  launch.lastMode = mode;
  store.launching = true;
  store.flowName = MODE_NAMES[mode];
  resetSteps();
  launchOutput.clear();
  rerender();

  /// Marks the steps not reached as cancelled once Cancel was pressed. True if it was.
  const stopped = () => {
    if (!launch.stopping) return false;
    for (const id of ["setup", "update", "build", "launch"] as StepId[]) {
      const st = launch.steps[id].state;
      if (st === "idle" || st === "running") launch.steps[id] = { state: "skipped", note: "Cancelled" };
    }
    return true;
  };

  try {
    setStep("setup", "running", "Checking...");
    const checks = await runChecks();
    if (stopped()) return;
    const blocking = checks.filter((c) => c.status === "error");
    if (blocking.length > 0) {
      setStep("setup", "failed", `${plural(blocking.length, "thing")} to fix`);
      launch.problem = { title: "Your setup needs fixing first", message: blocking.map((c) => `${c.title}: ${c.detail}`).join("\n") };
      return;
    }
    setStep("setup", "done", `All ${checks.filter((c) => c.status !== "optional").length} checks pass`);

    if (update) {
      setStep("update", "running", "Downloading the latest changes...");
      try {
        await api.prepareRepo();
        const info = await api.checkUpdates();
        if (stopped()) return;
        if (info.commits.length === 0) {
          setStep("update", "done", "Up to date");
        } else {
          const choice = await askToUpdate(info, openEditor);
          if (choice === "cancel") launch.stopping = true;
          if (stopped()) return;
          if (choice === "skip") {
            setStep("update", "skipped", "Skipped");
          } else if (choice !== "cancel") {
            setStep("update", "running", choice.push ? "Updating your branch here and on the server..." : "Updating your branch...");
            launch.applying = true;
            let r;
            try {
              r = await api.applyUpdate(choice.push);
            } finally {
              launch.applying = false;
            }
            if (r.warnings.length) toast(r.warnings.join("\n"), "error");
            setStep("update", "done", `Got ${plural(r.commits, "new change")}${r.pushed ? ", pushed" : ""}`);
          }
        }
      } catch (e) {
        setStep("update", "failed", "Couldn't update");
        launch.problem = { title: "Updating didn't work", message: errorText(e) };
        return;
      }
    } else {
      setStep("update", "skipped", "Skipped");
      // A folder made outside the hub (by Claude Code, say) may not have its nested
      // repositories yet, and the code needs them. This gets them without updating anything.
      try {
        await api.prepareRepo();
      } catch (e) {
        appendLaunchLine("info", errorText(e));
      }
      if (stopped()) return;
    }
    if (stopped()) return;

    setStep("build", "running", "Can take a while the first time");
    let result: BuildResult;
    try {
      result = await api.buildProject();
    } catch (e) {
      if (errorText(e) === "Cancelled.") {
        setStep("build", "failed", "Cancelled");
        return;
      }
      setStep("build", "failed");
      launch.problem = { title: "Compiling didn't start", message: errorText(e) };
      return;
    }
    launch.progress = null;
    if (!result.ok) {
      setStep("build", "failed", "Didn't compile");
      launch.problem = {
        title: "The game code didn't compile",
        message:
          result.hint ??
          "This usually means someone pushed code that doesn't compile, or something on your computer is missing. Press Report a problem below to send these details.",
        errors: result.errors,
        logPath: result.logPath,
      };
      return;
    }
    setStep("build", result.skipped ? "skipped" : "done", result.skipped ? "No C++ code" : "Compiled, no errors");
    if (stopped()) return;

    if (!openEditor) {
      setStep("launch", "skipped", "Not opened. Ready when you are.");
      return;
    }
    // Don't open a second editor on the same project.
    if (await api.editorRunning().catch(() => false)) {
      setStep("launch", "done", "Already running");
      editorWatch.seen = true;
      return;
    }
    setStep("launch", "running", "Starting...");
    try {
      await api.launchEditor();
      setStep("launch", "done", "Starting. Its window can take a few minutes.");
      editorWatch.seen = false;
      editorWatch.launched = true;
    } catch (e) {
      setStep("launch", "failed");
      launch.problem = { title: "Unreal Editor didn't start", message: errorText(e) };
    }
  } finally {
    await api.setFlow(null).catch(() => {});
    launch.running = false;
    launch.stopping = false;
    store.launching = false;
    rerender();
    loadHome(false);
  }
}

/// Asks before updating. Resolves with whether to push, "skip" to go on without updating, or
/// "cancel" to stop (Escape too). `thenLaunch`: Unreal Editor opens afterwards, so skipping the
/// update still leaves something to do.
function askToUpdate(info: UpdateInfo, thenLaunch: boolean): Promise<{ push: boolean } | "skip" | "cancel"> {
  const n = info.commits.length;
  const base = info.onDefaultBranch || info.baseFromServer ? `origin/${info.defaultBranch}` : info.defaultBranch;
  const merging = info.strategy === "merge";
  const askPush = info.canPush && info.pushPolicy === "ask";
  let push = info.canPush && info.pushPolicy !== "never";
  return modal<{ push: boolean } | "skip" | "cancel">((close) => {
    const confirm = h("button", { class: "btn primary", onclick: () => close({ push }) });
    const label = () => {
      const verb = merging ? "Merge" : "Rebase";
      confirm.textContent = push ? (merging ? "Merge and push" : "Rebase and force push") : info.myCommits > 0 || merging ? verb : "Update";
    };
    label();
    const what = merging
      ? `Merges the latest ${base} into ${info.branch}.`
      : info.myCommits > 0
        ? `Rebases your ${plural(info.myCommits, "commit")} on ${info.branch} onto the latest ${base}.`
        : `Moves ${info.branch} up to the latest ${base}. You have no commits of your own on it.`;
    const pushNote = merging
      ? `Uploads ${info.branch} to the server with the merged changes. Untick to only update this computer.`
      : `Replaces ${info.branch} on the server with the rebased version. Untick to only update this computer; the server keeps the old version until you push.`;
    return h(
      "div",
      { class: "card wide" },
      h("h2", {}, `${plural(n, "new change")} on ${info.defaultBranch}`),
      h("ul", { class: "commits" }, ...info.commits.map((c) => h("li", {}, h("span", { class: "muted" }, `${c.author}: `), c.subject))),
      info.blockedReason
        ? [
            h("div", { class: "banner error" }, h("div", {}, h("strong", {}, "Can't update right now"), h("p", { class: "pre" }, info.blockedReason))),
            h(
              "div",
              { class: "actions end" },
              thenLaunch
                ? [h("button", { class: "btn", onclick: () => close("cancel") }, "Cancel"), h("button", { class: "btn primary", onclick: () => close("skip") }, "Launch without updating")]
                : h("button", { class: "btn primary", onclick: () => close("cancel") }, "Close"),
            ),
          ]
        : [
            h(
              "ul",
              { class: "facts" },
              h("li", {}, what),
              merging && info.serverHasMore > 0 && h("li", {}, `Also brings in ${plural(info.serverHasMore, "commit")} that ${info.branch} has on the server.`),
              info.hasLocalChanges && h("li", {}, "Your uncommitted changes are set aside during the update and put back after."),
              h("li", {}, `A backup of ${info.branch} is saved first, so nothing can get lost.`),
              !askPush && push && h("li", {}, `Then ${merging ? "pushes" : "force pushes"} ${info.branch} to the server.`),
            ),
            askPush &&
              h(
                "label",
                { class: "option push-option" },
                h("input", {
                  type: "checkbox",
                  checked: push,
                  onchange: (e: Event) => {
                    push = (e.target as HTMLInputElement).checked;
                    label();
                  },
                }),
                h("span", { class: "col" }, h("span", { class: "strong" }, `${merging ? "Push" : "Force push"} ${info.branch} to the server afterwards`), h("span", { class: "muted small" }, pushNote)),
              ),
            h(
              "div",
              { class: "actions end" },
              h("button", { class: "btn", onclick: () => close("cancel") }, "Cancel"),
              thenLaunch && h("button", { class: "btn", onclick: () => close("skip") }, "Launch without updating"),
              confirm,
            ),
          ],
    );
  }, "cancel");
}

// ---------- Tiles ----------

function checkRow(title: string, state: StepState, note: string, opts: { badge?: string; tone?: "ok" | "warn" | "error"; action?: [string, () => void] } = {}) {
  const { badge, tone, action } = opts;
  const iconEl =
    state === "running"
      ? h("span", { class: "step-icon running" }, h("span", { class: "spinner" }))
      : state === "failed" || tone === "error"
        ? h("span", { class: "step-icon failed" }, "!")
        : state === "done" || tone === "ok"
          ? h("span", { class: "step-icon done" }, icon("check", 13, 'stroke-width="3"'))
          : badge
            ? h("span", { class: "step-icon warn" }, badge)
            : state === "skipped"
              ? h("span", { class: "step-icon skipped" }, "–")
              : h("span", { class: "step-icon pending" });
  return h(
    "li",
    { class: "check-row" },
    iconEl,
    h("span", { class: "strong" }, title),
    h("span", { class: "check-note" }, note),
    action ? h("button", { class: "link-btn small", onclick: action[1] }, action[0]) : h("span", {}),
  );
}

/// What Update & Launch does, step by step: what's ready before, and how far it is while it runs.
function checklist() {
  const s = launch.status;
  const st = launch.steps;
  const active = launch.running || Object.values(st).some((x) => x.state !== "idle");
  const problems = blockingCount();

  const setupNote = store.checking ? "Checking..." : problems > 0 ? `${plural(problems, "thing")} to fix` : `All ${store.checks.filter((c) => c.status !== "optional").length} checks pass`;
  const incoming = s?.incoming.length ?? 0;
  const total = Math.max(s?.incomingTotal ?? 0, incoming);
  const updNote = launch.fetching ? "Checking..." : !s ? "" : s.fetchError ? `Couldn't check: ${s.fetchError}` : incoming > 0 ? `${plural(total, "new commit")} on ${s.baseBranch}` : `Up to date with ${s.baseBranch}`;
  const codeNote = !s ? "" : s.lastCompileFailed ? "Last compile failed" : s.lastCompile ? `Compiled ${s.lastCompile.replace(/^Today, /, "today ")}` : "Not compiled by the hub yet";
  const editorNote = s?.editorRunning ? "Running" : "Not running";

  const pick = (id: StepId, idleNote: string) => (active && st[id].state !== "idle" ? st[id].note : idleNote);
  return h(
    "ol",
    { class: "checks" },
    checkRow("Setup", active ? st.setup.state : "idle", pick("setup", setupNote), { tone: !active ? (problems > 0 ? "error" : store.checks.length ? "ok" : undefined) : undefined, action: !active && problems > 0 ? ["Open Setup", () => go("setup")] : undefined }),
    checkRow("Updates", active ? st.update.state : "idle", pick("update", updNote), { badge: !active && incoming > 0 ? String(Math.min(total, 99)) : undefined, tone: !active && s && incoming === 0 && !s.fetchError ? "ok" : undefined }),
    checkRow("Code", active ? st.build.state : "idle", pick("build", codeNote), { tone: !active && s ? (s.lastCompileFailed ? "error" : s.lastCompile ? "ok" : undefined) : undefined }),
    checkRow("Unreal Editor", active ? st.launch.state : "idle", pick("launch", editorNote), { tone: !active && s?.editorRunning ? "ok" : undefined }),
  );
}

function problemCard(p: Problem) {
  const report = () =>
    [
      `Project: ${store.project?.displayName} (${store.project?.branch ?? "?"})`,
      `Engine: ${store.project?.engineVersion}`,
      "",
      p.title,
      p.message,
      ...(p.errors?.length ? ["", "Errors:", ...p.errors] : []),
      ...(p.logPath ? ["", `Full log: ${p.logPath}`] : []),
    ].join("\n");
  return h(
    "section",
    { class: "card problem", role: "alert" },
    h("h2", {}, p.title),
    h("p", { class: "pre" }, p.message),
    p.errors && p.errors.length > 0 && h("div", { class: "errors" }, p.errors.join("\n")),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        {
          class: "btn",
          onclick: () =>
            navigator.clipboard.writeText(report()).then(
              () => toast("Details copied"),
              (e) => toast(errorText(e), "error"),
            ),
        },
        "Copy details",
      ),
      p.logPath && h("button", { class: "btn", onclick: () => api.openPath(p.logPath!).catch((e) => toast(errorText(e), "error")) }, "Open log file"),
      h(
        "button",
        {
          class: "btn",
          onclick: () => {
            prefillReport(p.title, [p.message, ...(p.errors ?? [])].join("\n"), !!p.logPath);
            go("report");
          },
        },
        "Report a problem",
      ),
      blockingCount() > 0 && h("button", { class: "btn", onclick: () => go("setup") }, "Open Setup"),
      h("button", { class: "btn primary", onclick: () => run(launch.lastMode), disabled: launch.running }, "Try again"),
    ),
  );
}

// ---------- The IDE ----------

/// "Open in Rider", next to Update & Launch: the other way to start working. With several IDEs
/// installed, the arrow picks another; the choice is remembered for this project.
function ideButton(busy: boolean) {
  loadIdes();
  if (ideState.ides.length === 0) return null;
  const current = ideState.ides.find((i) => i.id === ideState.ide) ?? ideState.ides[0];
  const choose = async (id: string) => {
    ideState.ide = id;
    if (store.prefs) store.prefs.ide = id;
    rerender();
    await api.setAppChoice("ide", id).catch((err) => toast(errorText(err), "error"));
  };
  return h(
    "div",
    { class: "ide-split" },
    h(
      "button",
      { class: "btn hero-2 action-low ide-open", title: `Open the project in ${current.name}`, disabled: busy && false, onclick: () => api.openIde(current.id).catch((e) => toast(errorText(e), "error")) },
      icon("code", 18),
      `Open in ${current.name}`,
    ),
    ideState.ides.length > 1 &&
      h(
        "button",
        {
          class: "btn hero-2 action-low ide-pick",
          title: "Pick another IDE",
          "aria-label": "Pick another IDE",
          onclick: (e: MouseEvent) => {
            contextMenu(e, ideState.ides.map((i) => ({ label: i.id === current.id ? `${i.name} ✓` : i.name, onClick: () => choose(i.id) })));
          },
        },
        icon("chevronDown", 16),
      ),
  );
}

// ---------- Your branch and what's new ----------

/// The list of new commits, kept between repaints: it can have hundreds of rows with pictures,
/// and only changes with the status or when pictures arrive.
let incomingCache: { status: HomeStatus; avatars: number; el: HTMLElement } | null = null;

function incomingList(s: HomeStatus) {
  if (incomingCache?.status === s && incomingCache.avatars === avatarsVersion()) return incomingCache.el;
  const list = s.incoming;
  const total = Math.max(s.incomingTotal, list.length);
  const el = h(
    "ul",
    { class: "home-list", "data-keep-scroll": "incoming" },
    ...list.map((c) =>
      h(
        "li",
        { class: "commit-row", title: `${c.hash}  ${c.subject}` },
        avatar(c.author, c.email),
        h("span", { class: "col min0 grow" }, h("span", { class: "ellipsis" }, c.subject), h("span", { class: "muted small ellipsis" }, c.author)),
        h("span", { class: "muted small nowrap" }, c.when),
      ),
    ),
    total > list.length && h("li", { class: "commit-row muted small" }, `and ${total - list.length} older ones`),
  );
  incomingCache = { status: s, avatars: avatarsVersion(), el };
  return el;
}

function incomingCard() {
  const s = launch.status;
  const base = s?.baseBranch ?? store.project?.baseBranch ?? "";
  const list = s?.incoming ?? [];
  const total = Math.max(s?.incomingTotal ?? 0, list.length);
  return h(
    "section",
    { class: "card home-card home-fill", "aria-label": `New on ${base}` },
    h("div", { class: "home-card-head" }, h("h2", {}, launch.running && launch.lastMode !== "launch" && list.length ? "Coming in with this update" : `New on ${base}`), list.length > 0 && h("span", { class: "muted small" }, `${plural(total, "commit")} you don't have yet`)),
    !s
      ? h("p", { class: "muted" }, launch.statusError ?? "Loading...")
      : list.length === 0
        ? h("div", { class: "home-empty" }, icon("check", 22), h("span", {}, s.fetchError ? `Couldn't check for changes: ${s.fetchError}` : `You have everything on ${base}.`))
        : incomingList(s),
  );
}

const KIND: Record<string, string> = { M: "changed", A: "added", D: "deleted", R: "renamed", U: "new" };

/// An icon for what a file is: a map, code, an asset, settings, a picture, a sound, or a folder.
function fileIcon(path: string) {
  if (path.endsWith("/")) return "folder";
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "umap") return "map";
  if (["cpp", "h", "hpp", "cs", "c", "inl", "usf", "ush", "py", "rs", "ts"].includes(ext)) return "code";
  if (["ini", "toml", "json", "yaml", "yml", "uproject", "uplugin", "xml"].includes(ext)) return "settings";
  if (["png", "jpg", "jpeg", "tga", "psd", "exr", "hdr"].includes(ext)) return "image";
  if (["wav", "ogg", "mp3", "bnk", "wem"].includes(ext)) return "sound";
  if (ext === "uasset") return "box";
  return "file";
}

function changedRow(f: { kind: string; path: string }) {
  const folder = f.path.endsWith("/");
  const clean = folder ? f.path.slice(0, -1) : f.path;
  const name = clean.split("/").pop() ?? clean;
  const dir = clean.split("/").slice(0, -1).join("/");
  return h(
    "li",
    { class: "change-row", title: `${folder ? "New folder" : KIND[f.kind] ?? f.kind}: ${clean}` },
    h("span", { class: `change-ico ${f.kind}` }, icon(fileIcon(f.path), 15)),
    h("span", { class: "col min0 grow" }, h("span", { class: "ellipsis" }, name, folder && h("span", { class: "muted" }, "/")), h("span", { class: "muted small ellipsis" }, dir || "Project folder")),
    h("span", { class: `change-kind ${f.kind}` }, folder ? "new folder" : KIND[f.kind] ?? f.kind),
  );
}

/// Which heading a commit goes under, from its "20 hours ago" style time.
function commitDay(when: string) {
  if (/second|minute|hour/.test(when)) return "Today";
  if (/^1 day/.test(when)) return "Yesterday";
  if (/days/.test(when)) return "This week";
  return "Earlier";
}

/// Your own commits, newest first, under Today / Yesterday / This week / Earlier headings. The
/// ones the server doesn't have yet say so.
function mineRows(mine: HomeStatus["mine"], unpushed: string[]) {
  const rows: Node[] = [];
  const notPushed = new Set(unpushed);
  let last = "";
  for (const c of mine) {
    const day = commitDay(c.when);
    if (day !== last) rows.push(h("li", { class: "branch-day" }, day));
    last = day;
    const local = notPushed.has(c.hash);
    rows.push(
      h(
        "li",
        { class: `change-row ${local ? "unpushed" : ""}`, title: `${c.hash}  ${c.subject}${local ? " (not pushed: only on this computer)" : ""}` },
        h("span", { class: "branch-hash" }, c.hash),
        h("span", { class: "ellipsis grow" }, c.subject),
        local && h("span", { class: "branch-unpushed", title: "Not pushed: only on this computer" }, "not pushed"),
        h("span", { class: "branch-when" }, c.when.replace(/ ago$/, "")),
      ),
    );
  }
  return rows;
}

function branchCard(compact: boolean) {
  const s = launch.status;
  const server: Record<string, [string, string]> = s
    ? {
        upToDate: ["All pushed", "the server has your commits"],
        ahead: [`${s.unpushedTotal} not pushed`, "only on this computer"],
        behind: [`${s.serverOnly} new on the server`, "that you don't have yet"],
        diverged: [`${s.unpushedTotal} not pushed`, `and ${s.serverOnly} new on the server`],
        notOnServer: ["Not on the server", "only on this computer"],
      }
    : {};
  const stat = (ic: string, big: string, small: string, tone = "") =>
    h("div", { class: `branch-stat ${tone}` }, h("span", { class: "branch-stat-ico" }, icon(ic, 17)), h("span", { class: "col min0" }, h("span", { class: "strong ellipsis" }, big), h("span", { class: "muted small ellipsis" }, small)));
  const panel = (title: string, count: number, tone: string, body: Node, empty: string, items: number, note?: Node | false) =>
    h(
      "div",
      { class: "branch-panel" },
      h("div", { class: "branch-panel-head" }, h("h3", {}, title), h("span", { class: `branch-count ${count ? tone : ""}` }, String(count)), note),
      items ? body : h("div", { class: "branch-empty" }, h("span", { class: "branch-empty-ico" }, icon("check", 18)), h("span", {}, empty)),
    );
  const behind = s ? s.incomingTotal || s.incoming.length : 0;
  return h(
    "section",
    { class: `card home-card branch-card ${compact ? "" : "home-fill"}`, "aria-label": "Your branch" },
    h("div", { class: "home-card-head" }, h("h2", {}, "Your branch"), s && h("span", { class: "branch-chip", title: s.branch }, icon("branch", 13), h("span", { class: "ellipsis" }, s.branch))),
    !s
      ? h("p", { class: "muted" }, launch.statusError ?? "Loading...")
      : [
          h(
            "div",
            { class: "branch-stats" },
            s.onBaseBranch
              ? stat("branch", `On ${s.baseBranch}`, "the team's shared branch")
              : stat("branch", `${plural(s.ahead, "commit")} ahead`, behind ? `${behind} behind ${s.baseBranch}` : `nothing new on ${s.baseBranch}`, behind ? "warn" : ""),
            stat(s.server === "behind" ? "download" : "cloud", ...(server[s.server] ?? [s.server, ""]), s.server === "upToDate" ? "ok" : s.server === "notOnServer" ? "" : "warn"),
            stat(s.lastCompileFailed ? "alert" : "code", s.lastCompileFailed ? "Compile failed" : s.lastCompile ? "Compiled" : "Not compiled", s.lastCompile ?? "by the hub yet", s.lastCompileFailed ? "bad" : ""),
          ),
          ...(compact
            ? []
            : [
                h(
                  "div",
                  { class: "branch-lists" },
                  panel(
                    "Uncommitted",
                    s.unsavedFiles,
                    "warn",
                    h("ul", { class: "branch-scroll", "data-keep-scroll": "changed" }, ...s.changed.map(changedRow), s.unsavedFiles > s.changed.length && h("li", { class: "branch-more" }, `and ${s.unsavedFiles - s.changed.length} more`)),
                    "Nothing uncommitted.",
                    s.changed.length,
                  ),
                  !s.onBaseBranch &&
                    panel(
                      "Your commits",
                      s.ahead,
                      "",
                      h("ul", { class: "branch-scroll", "data-keep-scroll": "mine" }, ...mineRows(s.mine, s.unpushed), s.ahead > s.mine.length && h("li", { class: "branch-more" }, `and ${s.ahead - s.mine.length} older ones`)),
                      "No commits of your own yet.",
                      s.mine.length,
                      s.unpushedTotal > 0 && h("span", { class: "branch-unpushed" }, s.server === "notOnServer" ? "none pushed" : `${s.unpushedTotal} not pushed`),
                    ),
                ),
              ]),
        ],
  );
}

/// Launch without updating, as if the button was pressed: compiles first when needed.
export function launchNow() {
  return run("launch");
}

export function launchScreen() {
  const s = launch.status;
  const p = store.project!;
  const sub = s
    ? s.onBaseBranch
      ? `${s.branch}`
      : `${s.branch} · ${s.ahead === 0 ? `even with ${s.baseBranch}` : `${plural(s.ahead, "commit")} ahead of ${s.baseBranch}`}`
    : p.branch ?? "";
  const title = launch.running ? (launch.lastMode === "update" ? "Updating..." : "Getting ready...") : blockingCount() > 0 ? "Setup needs attention" : "Ready to launch";
  const busy = launch.running || anythingRunning();

  const showLog = launch.running || !launchOutput.empty;
  return h(
    "main",
    { class: "main home-main" },
    h(
      "header",
      { class: "page-head" },
      h("div", { class: "col gap-xs" }, h("div", { class: "muted small" }, sub), h("h1", {}, title)),
      h(
        "div",
        { class: "row gap-s" },
        h("button", { class: "btn", onclick: () => loadHome(true), disabled: launch.fetching }, icon("refresh", 16), launch.fetching ? "Checking..." : "Check for changes"),
      ),
    ),
    h(
      "div",
      { class: "home-grid" },
      h(
        "div",
        { class: "home-col" },
    h(
      "section",
      { class: `card launch ${showLog ? "home-fill" : ""}`, "aria-label": "Launch" },
      countdown.left > 0
        ? [
            h(
              "div",
              { class: "launch-buttons" },
              h(
                "button",
                {
                  class: "btn hero counting",
                  // The fill animates over the whole countdown; re-renders pick up where it is.
                  style: `--total: ${AUTO_SECONDS}s; --elapsed: -${((performance.now() - countdown.started) / 1000).toFixed(2)}s`,
                  title: "Start now",
                  onclick: () => run("updateLaunch"),
                },
                icon("launch", 20, 'fill="currentColor" stroke="none"'),
                `Update & Launch in ${countdown.left}...`,
              ),
              h("button", { class: "btn hero-2", onclick: cancelCountdown }, "Cancel"),
            ),
            h(
              "label",
              { class: "row gap-s muted small" },
              h("input", { type: "checkbox", checked: true, onchange: () => setAutoLaunch(false) }),
              "Start Update & Launch when the hub opens (Esc cancels this time)",
            ),
          ]
        : h(
            "div",
            { class: "home-actions" },
            h(
              "button",
              { class: "btn hero", onclick: () => run("updateLaunch"), disabled: busy },
              icon("launch", 20, 'fill="currentColor" stroke="none"'),
              launch.running ? "Working..." : "Update & Launch",
            ),
            // While it runs, the way to stop it takes this place.
            launch.running
              ? stopButton()
              : h(
                  "button",
                  { class: "btn hero-2", onclick: () => run("launch"), disabled: busy, title: "Compiles if needed and opens Unreal Editor, without getting the team's changes" },
                  icon("launch", 17, 'fill="currentColor" stroke="none"'),
                  "Launch without updating",
                ),
            h("button", { class: "btn hero-2 action-low", onclick: () => run("update"), disabled: busy, title: "Gets the team's changes and compiles, without opening Unreal Editor" }, icon("download", 17), "Update & compile"),
            ideButton(busy),
          ),
      !launch.running && anythingRunning() && h("p", { class: "muted small" }, `${busyLabel()} is running. Launch is available when it's done.`),
      hooksUnanswered() &&
        h(
          "div",
          { class: "banner warn small" },
          h("span", { class: "grow" }, "This project wants to use its Git hooks. Update & Launch leaves them off until you choose on Setup."),
          h("button", { class: "btn small", onclick: () => go("setup") }, "Open Setup"),
        ),
      checklist(),
      // A plain toggle rather than <details>: the open log fills the card's free height and
      // scrolls inside it, which a <details> element's content can't be laid out to do.
      showLog &&
        h(
          "div",
          { class: `log-details home-log ${launch.running || launch.logOpen ? "open" : ""}` },
          h(
            "button",
            {
              class: "log-toggle",
              "aria-expanded": launch.running || launch.logOpen ? "true" : "false",
              onclick: () => {
                launch.logOpen = !(launch.running || launch.logOpen);
                rerender();
              },
            },
            icon(launch.running || launch.logOpen ? "chevronDown" : "chevronRight", 13),
            "Technical details",
          ),
          (launch.running || launch.logOpen) && launchOutput.el,
        ),
    ),
    launch.problem && problemCard(launch.problem),
    branchCard(showLog || !!launch.problem),
      ),
      h("div", { class: "home-col" }, incomingCard()),
    ),
  );
}

/// Next to Update & Launch while it runs: the way to stop it, or why it can't be stopped now.
function stopButton() {
  if (launch.steps.build.state === "running")
    return h("button", { class: "btn hero-2", onclick: cancelCompile, disabled: launch.cancelling }, launch.cancelling ? "Cancelling..." : "Cancel compile");
  if (launch.applying) return h("button", { class: "btn hero-2", disabled: true, title: "Updating can't be stopped halfway. It's quick." }, "Updating...");
  if (launch.steps.launch.state === "running") return h("button", { class: "btn hero-2", disabled: true }, "Starting...");
  return h("button", { class: "btn hero-2", onclick: stopFlow, disabled: launch.stopping }, launch.stopping ? "Cancelling..." : "Cancel");
}

export async function chooseProjectFolder() {
  const dir = await open({ directory: true, title: "Pick your project folder (the one with the .uproject file)" });
  if (typeof dir !== "string") return null;
  return dir;
}

