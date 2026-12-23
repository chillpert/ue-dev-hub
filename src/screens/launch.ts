// The home screen: Update & Launch with what it will do, the IDE, your branch, and what the
// team pushed. One layout for everyone, made to fill a big window evenly.
import { open } from "@tauri-apps/plugin-dialog";
import { api, type BuildResult, type Commit, type HomeStatus, type OtherVersion, type Progress, type UpdateInfo } from "../api";
import { blockingCount, busy as anythingRunning, busyLabel, current, jobRunning, rerender, store } from "../store";
import { errorBody, errorText, h, icon, modal, plural, toast } from "../ui";
import { contextMenu } from "../menu";
import { avatar, avatarsVersion, loadAvatars } from "../avatars";
import { runChecks } from "./setup";
import { LiveOutput } from "../output";
import { go } from "../nav";
import { prefillReport } from "./report";

type StepId = "setup" | "update" | "build" | "launch";
type StepState = "idle" | "running" | "done" | "failed" | "skipped";
/// What a run does: the Updates and Unreal Editor switches pick one. Compiling always happens
/// (only when needed), since develop always compiles.
type Mode = "updateLaunch" | "launch" | "update" | "compile";
const MODE_NAMES: Record<Mode, string> = { updateLaunch: "Update & Launch", launch: "Launch", update: "Update & compile", compile: "Compile" };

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
  /// Technical details stays as the person left it: nothing opens it for them.
  logOpen: false,
  steps: {} as Record<StepId, { state: StepState; note: string }>,
  progress: null as Progress | null,
  /// Cancel compile was pressed and the compiler is being stopped.
  cancelling: false,
  problem: null as Problem | null,
  status: null as HomeStatus | null,
  statusError: null as string | null,
  fetching: false,
  /// The two switches on the step list. Both start on whenever the hub opens a project, so a
  /// switch turned off once is never left off by accident.
  doUpdate: true,
  doLaunch: true,
};

/// What the run button does now, from the switches.
function chosenMode(): Mode {
  if (launch.doUpdate) return launch.doLaunch ? "updateLaunch" : "update";
  return launch.doLaunch ? "launch" : "compile";
}

/// Unreal Editor has this folder's project open (an editor on another folder doesn't count).
/// Then nothing on this page may run: an update would change files under it, and a second
/// editor can't open the same project.
export function editorOpen(): boolean {
  return !!launch.status?.editorRunning;
}

const EDITOR_OPEN = "Close Unreal Editor to update, compile or launch again.";

/// The run button's name: what the switches pick, said for what is actually there to get. With
/// nothing new on the server it's just Launch (or Compile); the update still checks first.
function runLabel() {
  const s = launch.status;
  const behind = !s || s.fetchError != null || s.incoming.length > 0 || s.newer === "server";
  const update = launch.doUpdate && behind;
  if (launch.doLaunch) return update ? "Update & Launch" : "Launch";
  return update ? "Update & compile" : "Compile";
}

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

export async function watchEditor() {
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
  if (!store.autoLaunch || dialogOpen || launch.running || anythingRunning() || editorOpen() || blockingCount() > 0 || store.screen !== "launch") return;
  stopCountdown();
  countdown.left = AUTO_SECONDS;
  countdown.started = performance.now();
  document.addEventListener("keydown", onCountdownKey);
  countdown.timer = window.setInterval(() => {
    countdown.left -= 1;
    if (countdown.left <= 0) {
      stopCountdown();
      // Re-check: a task may have started, a dialog opened, or the person moved on.
      if (store.screen === "launch" && !anythingRunning() && blockingCount() === 0 && !document.querySelector(".backdrop")) run(chosenMode());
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

const STEP_WORDS: Record<StepId, string> = { setup: "Checking the setup", update: "Updating", build: "Compiling", launch: "Opening Unreal Editor" };

/// The step Update & Launch is at and, while it compiles, how far along that is. For the title bar.
export function flowStep(): Progress | null {
  if (!launch.running) return null;
  const id = (Object.keys(launch.steps) as StepId[]).find((k) => launch.steps[k].state === "running");
  if (!id) return { label: "", percent: null };
  return { label: STEP_WORDS[id], percent: id === "build" ? (launch.progress?.percent ?? null) : null };
}

/// New commits on the base branch that this folder doesn't have yet, and that branch's name.
export function incomingNews(): { count: number; base: string } | null {
  const s = launch.status;
  return s && s.incomingTotal > 0 ? { count: s.incomingTotal, base: s.baseBranch } : null;
}

/// Update without opening Unreal, as if Launch's button was pressed with only Updates on: it
/// shows what's coming and asks first.
export function updateNow() {
  return run("update");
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
  if (fetch) store.lookedAt = Date.now();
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

/// For the title bar's Refresh: the hub is asking the server now, and what went wrong last time.
export function lookingAtServer(): boolean {
  return launch.fetching;
}
export function serverError(): string | null {
  return launch.status?.fetchError ?? null;
}

/// Fetch again when coming back to the hub after this long, and in the background this often.
const FETCH_ON_FOCUS_MS = 3 * 60_000;
const FETCH_EVERY_MS = 10 * 60_000;
let refreshing = false;

async function refreshHome(fetchAfter: number) {
  if (refreshing || !store.project || launch.running || launch.fetching || jobRunning()) return;
  refreshing = true;
  try {
    await loadHome(Date.now() - store.lookedAt >= fetchAfter, true);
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
  // The time was the previous project's server.
  store.lookedAt = 0;
  // The editor being watched belongs to the previous project.
  editorWatch.seen = false;
  editorWatch.launched = false;
  editorWatch.last = null;
  launchOutput.clear();
  resetSteps();
  launch.doUpdate = true;
  launch.doLaunch = true;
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
  // Asked now, not taken from the last check: it may have opened since.
  if (await api.editorRunning().catch(() => false)) {
    if (launch.status && !launch.status.editorRunning) launch.status.editorRunning = true;
    toast(`Unreal Editor is open. ${EDITOR_OPEN}`, "error");
    rerender();
    return;
  }
  if (launch.running) return;
  const update = mode === "updateLaunch" || mode === "update";
  const openEditor = mode === "updateLaunch" || mode === "launch";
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
        let info = await api.checkUpdates();
        if (stopped()) return;
        // The branch was rebased on the server: first to that version, then what's new on the base
        // branch since, if anything.
        let moved = 0;
        let skipped = false;
        if (info.otherVersion?.newer === "server" && info.serverSha) {
          const choice = await askToTakeVersion(info, info.otherVersion, openEditor);
          if (choice === "cancel") launch.stopping = true;
          if (stopped()) return;
          skipped = choice === "skip";
          if (choice === "update") {
            setStep("update", "running", "Getting the new version of your branch...");
            launch.applying = true;
            try {
              const r = await api.takeServerVersion(info.serverSha);
              if (r.warnings.length) toast(r.warnings.join("\n"), "error");
              moved = r.commits;
            } finally {
              launch.applying = false;
            }
            info = await api.checkUpdates();
            if (stopped()) return;
          }
        }
        if (skipped) {
          setStep("update", "skipped", "Skipped");
        } else if (info.commits.length === 0) {
          setStep("update", "done", moved ? "Got the new version of your branch" : "Up to date");
        } else {
          const choice = await askToUpdate(info, openEditor);
          if (choice === "cancel") launch.stopping = true;
          if (stopped()) return;
          if (choice === "skip") {
            setStep("update", moved ? "done" : "skipped", moved ? "Got the new version of your branch" : "Skipped");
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
      // Locked right away, not at the next check a few seconds later.
      if (launch.status) launch.status.editorRunning = true;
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

/// Your branch was rebased on the server, and this computer has the version from before: says what
/// the new one brings and asks. Never offers to push, which would bring the old version back.
function askToTakeVersion(info: UpdateInfo, v: OtherVersion, thenLaunch: boolean): Promise<"update" | "skip" | "cancel"> {
  const lines = (commits: Commit[]) => h("ul", { class: "commit-lines" }, ...commits.map((c) => h("li", {}, h("span", { class: "grow ellipsis", title: c.subject }, c.subject), h("span", { class: "muted small" }, c.author))));
  const who = v.byYou ? "You rebased this branch on another computer." : v.by ? `${v.by} rebased this branch.` : "This branch was rebased on the server.";
  const more = v.serverOnly.length;
  const facts = [
    v.hereOnly.length > 0 && `Your ${plural(v.hereOnly.length, "commit")} that ${v.hereOnly.length === 1 ? "isn't" : "aren't"} on the server yet ${v.hereOnly.length === 1 ? "goes" : "go"} on top of it.`,
    info.hasLocalChanges && "Your uncommitted changes are set aside and put back afterwards.",
    "Your old version stays on this computer as a backup.",
  ].filter((f): f is string => !!f);
  return modal<"update" | "skip" | "cancel">(
    (close) =>
      h(
        "div",
        { class: "card wide" },
        h("h2", {}, `New version of ${info.branch}`),
        h("p", {}, `${who} You have the version from before. The new one has the same ${plural(v.shared.length, "commit")}${more ? ` and ${more} new:` : "."}`),
        more > 0 && lines(v.serverOnly),
        v.hereOnly.length > 0 && [h("p", { class: "muted small" }, "Yours, not on the server yet:"), lines(v.hereOnly)],
        v.leftOut.length > 0 && [h("p", { class: "muted small" }, "Taken out of the new version, or combined with another commit:"), lines(v.leftOut)],
        v.blockedReason
          ? h("div", { class: "banner error" }, h("div", {}, h("strong", {}, "Can't update right now"), errorBody(v.blockedReason)))
          : h("ul", { class: "facts small" }, ...facts.map((f) => h("li", {}, f))),
        h(
          "div",
          { class: "actions end" },
          (thenLaunch || !v.blockedReason) && h("button", { class: "btn", onclick: () => close("cancel") }, "Cancel"),
          thenLaunch && h("button", { class: `btn ${v.blockedReason ? "primary" : ""}`, onclick: () => close("skip") }, "Launch without updating"),
          v.blockedReason
            ? !thenLaunch && h("button", { class: "btn primary", onclick: () => close("cancel") }, "Close")
            : h("button", { class: "btn primary", onclick: () => close("update") }, thenLaunch ? "Update & Launch" : "Update"),
        ),
      ),
    "cancel",
  );
}

/// Asks before updating. Resolves with whether to push, "skip" to go on without updating, or
/// "cancel" to stop (Escape too). `thenLaunch`: Unreal Editor opens afterwards, so skipping the
/// update still leaves something to do.
function askToUpdate(info: UpdateInfo, thenLaunch: boolean): Promise<{ push: boolean } | "skip" | "cancel"> {
  const n = info.commits.length;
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
    const facts = [
      merging && info.serverHasMore > 0 && `Also brings in ${plural(info.serverHasMore, "commit")} that ${info.branch} has on the server.`,
      !askPush && push && `Then ${merging ? "pushes" : "force pushes"} ${info.branch} to the server.`,
    ].filter((f): f is string => !!f);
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
            h("div", { class: "banner error" }, h("div", {}, h("strong", {}, "Can't update right now"), errorBody(info.blockedReason))),
            h(
              "div",
              { class: "actions end" },
              thenLaunch
                ? [h("button", { class: "btn", onclick: () => close("cancel") }, "Cancel"), h("button", { class: "btn primary", onclick: () => close("skip") }, "Launch without updating")]
                : h("button", { class: "btn primary", onclick: () => close("cancel") }, "Close"),
            ),
          ]
        : [
            facts.length > 0 && h("ul", { class: "facts" }, ...facts.map((f) => h("li", {}, f))),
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

function checkRow(
  title: string,
  state: StepState,
  note: string,
  opts: { badge?: string; tone?: "ok" | "warn" | "error"; action?: [string, () => void]; toggle?: HTMLElement; noteTone?: "warn" } = {},
) {
  const { badge, tone, action, toggle, noteTone } = opts;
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
    // One line only: a longer note is cut, so a changed note never moves the rows below.
    h("span", { class: `check-note ${noteTone ?? ""}`, title: note }, note),
    toggle ?? (action ? h("button", { class: "link-btn small", onclick: action[1] }, action[0]) : h("span", {})),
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
  const newVersion = s?.newer === "server";
  const updNote = launch.fetching ? "Checking..." : !s ? "" : s.fetchError ? `Couldn't check: ${s.fetchError}` : newVersion ? "Your branch was rebased on the server" : incoming > 0 ? `${plural(total, "new commit")} on ${s.baseBranch}` : `Up to date with ${s.baseBranch}`;
  const codeNote = !s ? "" : s.lastCompileFailed ? "Last compile failed" : s.lastCompile ? `Compiled ${s.lastCompile.replace(/^Today, /, "today ")}` : "Not compiled by the hub yet";
  const editorNote = s?.editorRunning ? "Running" : "Not running";
  const base = s?.baseBranch ?? store.project?.baseBranch ?? "";
  // A switched-off row says so in its own line, in place of its usual note.
  const updOff = !launch.doUpdate && !active;
  const edOff = !launch.doLaunch && !active;

  const pick = (id: StepId, idleNote: string) => (active && st[id].state !== "idle" ? st[id].note : idleNote);
  const toggle = (title: string, on: boolean, set: (v: boolean) => void) =>
    h("input", {
      type: "checkbox",
      class: "switch",
      checked: on,
      disabled: launch.running,
      title: on ? `${title}: runs` : `${title}: skipped`,
      "aria-label": `Run ${title}`,
      onchange: (e: Event) => {
        set((e.target as HTMLInputElement).checked);
        // The last run's results describe what it did; the rows go back to what the next run will do.
        if (!launch.running) for (const id of ["setup", "update", "build", "launch"] as StepId[]) launch.steps[id] = { state: "idle", note: "" };
        rerender();
      },
    });
  return h(
    "ol",
    { class: "checks one-line" },
    checkRow("Setup", active ? st.setup.state : "idle", pick("setup", setupNote), { tone: !active ? (problems > 0 ? "error" : store.checks.length ? "ok" : undefined) : undefined, action: !active && problems > 0 ? ["Open Setup", () => go("setup")] : undefined }),
    checkRow(
      "Updates",
      updOff ? "skipped" : active ? st.update.state : "idle",
      updOff ? (newVersion ? "Skipped · you keep the old version of your branch" : incoming > 0 ? `Skipped · you stay ${plural(total, "commit")} behind ${base}` : "Skipped") : pick("update", updNote),
      {
        badge: active || updOff ? undefined : newVersion ? "!" : incoming > 0 ? String(Math.min(total, 99)) : undefined,
        tone: !active && !updOff && s && incoming === 0 && !newVersion && !s.fetchError ? "ok" : undefined,
        noteTone: updOff && (incoming > 0 || newVersion) ? "warn" : undefined,
        toggle: toggle("Updates", launch.doUpdate, (v) => (launch.doUpdate = v)),
      },
    ),
    checkRow("Code", active ? st.build.state : "idle", pick("build", codeNote), { tone: !active && s ? (s.lastCompileFailed ? "error" : s.lastCompile ? "ok" : undefined) : undefined }),
    checkRow("Unreal Editor", edOff ? "skipped" : active ? st.launch.state : "idle", edOff ? (s?.editorRunning ? "Skipped · stays open as it is" : "Skipped · stays closed") : pick("launch", editorNote), {
      tone: !active && !edOff && s?.editorRunning ? "ok" : undefined,
      toggle: toggle("Unreal Editor", launch.doLaunch, (v) => (launch.doLaunch = v)),
    }),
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
    errorBody(p.message),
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
      { class: "btn hero-2 ide-open", title: `Open the project in ${current.name}`, disabled: busy && false, onclick: () => api.openIde(current.id).catch((e) => toast(errorText(e), "error")) },
      icon("code", 18),
      `Open in ${current.name}`,
    ),
    ideState.ides.length > 1 &&
      h(
        "button",
        {
          class: "btn hero-2 ide-pick",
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
        ahead: s.unpushedTotal ? [`${s.unpushedTotal} not pushed`, "only on this computer"] : ["Not pushed yet", `new commits from ${s.baseBranch}`],
        behind: [`${s.serverOnly} new on the server`, "that you don't have yet"],
        diverged:
          s.newer === "server"
            ? ["New version", "rebased on the server"]
            : s.newer === "here"
              ? ["Rebased here", "the server has the old version"]
              : [`${s.unpushedTotal} not pushed`, `and ${s.serverOnly} new on the server`],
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
    // The branch's name is in the title bar.
    h("div", { class: "home-card-head" }, h("h2", {}, "Your branch")),
    !s
      ? h("p", { class: "muted" }, launch.statusError ?? "Loading...")
      : [
          h(
            "div",
            { class: "branch-stats" },
            s.onBaseBranch
              ? stat("branch", `On ${s.baseBranch}`, "the team's shared branch")
              : stat("branch", `${plural(s.ahead, "commit")} ahead`, behind ? `${behind} behind ${s.baseBranch}` : `nothing new on ${s.baseBranch}`, behind ? "warn" : ""),
            stat(s.server === "behind" || s.newer === "server" ? "download" : "cloud", ...(server[s.server] ?? [s.server, ""]), s.server === "upToDate" ? "ok" : s.server === "notOnServer" ? "" : "warn"),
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
  const busy = launch.running || anythingRunning();

  const showLog = launch.running || !launchOutput.empty;
  // Only the open log takes the column's free height; closed, your branch card has it.
  const logOpen = showLog && launch.logOpen;
  return h(
    "main",
    { class: "main home-main" },
    // Just the page's name: the title bar has the branch and the Refresh, and the cards below say
    // what's new.
    h("header", { class: "page-head" }, h("h1", {}, "Launch")),
    h(
      "div",
      { class: "home-grid" },
      h(
        "div",
        { class: "home-col" },
    h(
      "section",
      { class: `card launch ${logOpen ? "home-fill" : ""}`, "aria-label": "Launch" },
      countdown.left > 0
        ? [
            h(
              "div",
              { class: "run-row" },
              h(
                "button",
                {
                  class: "btn hero counting",
                  // The fill animates over the whole countdown; re-renders pick up where it is.
                  style: `--total: ${AUTO_SECONDS}s; --elapsed: -${((performance.now() - countdown.started) / 1000).toFixed(2)}s`,
                  title: "Start now",
                  onclick: () => run(chosenMode()),
                },
                icon("launch", 20, 'fill="currentColor" stroke="none"'),
                `${runLabel()} in ${countdown.left}...`,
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
            { class: "run-row" },
            // While it runs, the way to stop it takes the run button's place.
            launch.running
              ? stopButton()
              : editorOpen()
                ? h("button", { class: "btn hero", disabled: true, title: EDITOR_OPEN }, icon("lock", 18), "Unreal Editor is open")
                : h(
                    "button",
                    { class: "btn hero", onclick: () => run(chosenMode()), disabled: busy },
                    icon("launch", 20, 'fill="currentColor" stroke="none"'),
                    runLabel(),
                  ),
            ideButton(busy),
          ),
      !launch.running && !editorOpen() && anythingRunning() && h("p", { class: "muted small" }, `${busyLabel()} is running. Launch is available when it's done.`),
      checklist(),
      // A plain toggle rather than <details>: the open log fills the card's free height and
      // scrolls inside it, which a <details> element's content can't be laid out to do.
      showLog &&
        h(
          "div",
          { class: `log-details home-log ${launch.logOpen ? "open" : ""}` },
          h(
            "button",
            {
              class: "log-toggle",
              "aria-expanded": launch.logOpen ? "true" : "false",
              onclick: () => {
                launch.logOpen = !launch.logOpen;
                rerender();
              },
            },
            icon(launch.logOpen ? "chevronDown" : "chevronRight", 13),
            "Technical details",
          ),
          launch.logOpen && launchOutput.el,
        ),
    ),
    launch.problem && problemCard(launch.problem),
    branchCard(logOpen || !!launch.problem),
      ),
      h("div", { class: "home-col" }, incomingCard()),
    ),
  );
}

/// In the run button's place while it runs: the way to stop it, or why it can't be stopped now.
function stopButton() {
  const btn = (text: string, props: Record<string, unknown>) => h("button", { class: "btn hero run-stop", ...props }, h("span", { class: "spinner" }), text);
  if (launch.steps.build.state === "running") return btn(launch.cancelling ? "Cancelling..." : "Cancel compile", { onclick: cancelCompile, disabled: launch.cancelling });
  if (launch.applying) return btn("Updating...", { disabled: true, title: "Updating can't be stopped halfway. It's quick." });
  if (launch.steps.launch.state === "running") return btn("Starting...", { disabled: true });
  return btn(launch.stopping ? "Cancelling..." : "Cancel", { onclick: stopFlow, disabled: launch.stopping });
}

export async function chooseProjectFolder() {
  const dir = await open({ directory: true, title: "Pick your project folder (the one with the .uproject file)" });
  if (typeof dir !== "string") return null;
  return dir;
}

