// Package the game: a form with a live plan, then the running view.
import { open } from "@tauri-apps/plugin-dialog";
import { api, type PackageInfo } from "../api";
import { jobView, startJob } from "../job";
import { busy, busyLabel, current, rerender, store } from "../store";
import { onEditorChange } from "./launch";
import { errorText, h, icon, plural, toast } from "../ui";
import { go, openSettings } from "../nav";
import { nextcloudConnected } from "../nextcloud";
import { bakeMapPicker, changedMaps } from "./bake-maps";
import { openLinkOr } from "../links";

const form = {
  info: null as PackageInfo | null,
  error: null as string | null,
  forPlayers: false,
  /// The configuration of an internal build. Builds for players are always Shipping.
  buildType: "Shipping",
  selected: new Set<string>(),
  quality: "Medium",
  soundbanks: true,
  zip: true,
  upload: false,
  /// A note for the team, kept with the build and sent with the upload (build info only).
  note: "",
  /// The `package.commandlets` to run, by name.
  commandlets: new Set<string>(),
  initialized: "",
};

onEditorChange((running) => {
  if (form.info && form.info.editorRunning !== running) {
    form.info.editorRunning = running;
    rerender();
  }
});

export async function loadPackage() {
  const gen = store.gen;
  try {
    const info = await api.packageInfo();
    if (!current(gen)) return;
    form.info = info;
    form.error = null;
    const p = store.project!;
    // Pick defaults once per project: changed maps, the team's quality.
    if (form.initialized !== p.root) {
      form.initialized = p.root;
      form.selected = changedMaps(form.info.maps);
      const last = info.lastBuildType ?? "Shipping";
      form.buildType = info.buildTypes.includes(last) && (last !== "Test" || info.sourceBuild) ? last : "Shipping";
      form.quality = p.lightingQuality;
      form.soundbanks = p.soundbanks;
      form.zip = p.zip;
      form.upload = p.uploadAfterPackaging;
      form.commandlets = new Set(info.commandlets.filter((c) => c.on).map((c) => c.run));
    }
  } catch (e) {
    if (!current(gen)) return;
    form.error = errorText(e);
  }
  rerender();
}

export function resetPackage() {
  form.info = null;
  form.initialized = "";
}

function plan() {
  const p = store.project!;
  const n = form.selected.size;
  const steps: { title: string; note: string }[] = [{ title: "Compile the editor", note: "So the cook matches your C++" }];
  if (form.soundbanks && p.wwiseVersion && form.info?.wwiseFound) steps.push({ title: "Generate Wwise soundbanks", note: "For Windows" });
  steps.push(n > 0 ? { title: "Bake lighting", note: `${plural(n, "map")} at ${form.quality} quality` } : { title: "Skip lighting", note: "Uses the lighting already in the maps" });
  for (const c of form.info?.commandlets ?? []) {
    if (form.commandlets.has(c.run)) steps.push({ title: c.label, note: `-run=${c.run}${c.maps ? ", on the maps in the build" : ""}` });
  }
  steps.push({ title: "Cook and package", note: form.forPlayers ? "Shipping, ready to share" : `${form.buildType}, with debug info` });
  if (form.zip) steps.push({ title: "Zip it", note: "" });
  if (uploading()) steps.push({ title: "Upload to Nextcloud", note: store.nextcloud?.folder ?? "" });
  return steps;
}

function uploading(): boolean {
  return !!store.project?.uploadConfigured && form.upload && form.zip && nextcloudConnected();
}

function folderName() {
  const p = store.project!;
  const d = new Date();
  const two = (x: number) => String(x).padStart(2, "0");
  const date = `${two(d.getFullYear() % 100)}.${two(d.getMonth() + 1)}.${two(d.getDate())}-${two(d.getHours())}.${two(d.getMinutes())}`;
  return `${form.forPlayers ? "" : "InternalOnly-"}${p.name}-${date}-${form.info?.buildPlatform ?? "Win64"}`;
}

function kindCard(players: boolean, title: string, text: string) {
  const on = form.forPlayers === players;
  return h(
    "label",
    { class: `choice ${on ? "on" : ""}` },
    h(
      "span",
      { class: "row gap-s" },
      h("input", {
        type: "radio",
        name: "kind",
        checked: on,
        onchange: () => {
          form.forPlayers = players;
          rerender();
        },
      }),
      h("span", { class: "strong" }, title),
    ),
    h("span", { class: "muted small" }, text),
  );
}

const BUILD_TYPE_NOTES: Record<string, string> = {
  Development: "Console, logging and tracing work. Slower than what players get. Use it to profile or track down a bug.",
  Test: "As fast as Shipping, with the console, stats and tracing still there. Best for measuring performance.",
  Shipping: "What players get: fastest, without console or tracing.",
};

/// The build's configuration. Only internal builds get the choice.
function buildTypeSection() {
  const info = form.info!;
  const current = form.forPlayers ? "Shipping" : form.buildType;
  return h(
    "section",
    { class: "card", "aria-labelledby": "config" },
    h(
      "div",
      { class: "row between wrap gap-s" },
      h("div", { class: "col gap-xs" }, h("h2", { id: "config" }, "Build configuration"), h("span", { class: "muted small" }, form.forPlayers ? "Public builds are always Shipping." : BUILD_TYPE_NOTES[current])),
      h(
        "div",
        { class: "segmented", role: "radiogroup", "aria-labelledby": "config" },
        ...info.buildTypes.map((t) => {
          const needsSource = t === "Test" && !info.sourceBuild;
          return h(
            "button",
            {
              class: `seg ${t === current ? "on" : ""}`,
              role: "radio",
              "aria-checked": t === current ? "true" : "false",
              disabled: needsSource || (form.forPlayers && t !== "Shipping"),
              title: needsSource ? "Test builds need an engine built from source" : undefined,
              onclick: () => {
                form.buildType = t;
                rerender();
              },
            },
            t,
          );
        }),
      ),
    ),
  );
}

function mapsSection() {
  const info = form.info!;
  const select = (pred: (kind: string) => boolean) => {
    form.selected = new Set(info.maps.filter((m) => pred(m.kind)).map((m) => m.package));
    rerender();
  };
  return h(
    "section",
    { class: "card", "aria-labelledby": "light" },
    h(
      "div",
      { class: "row between wrap gap-s" },
      h("div", { class: "col gap-xs" }, h("h2", { id: "light" }, "Bake lighting"), h("span", { class: "muted small" }, "Maps in this build. Changed maps are preselected.")),
      h(
        "div",
        { class: "segmented" },
        h("button", { class: "seg", onclick: () => select(() => false) }, "None"),
        h("button", { class: "seg", onclick: () => select((k) => k === "changed" || k === "never") }, "Changed"),
        h("button", { class: "seg", onclick: () => select((k) => k !== "missing") }, "All"),
      ),
    ),
    ...bakeMapPicker(info.maps, info.qualities, form, rerender),
  );
}

/// The team's `package.commandlets`, each one ticked or not for this build.
function commandletsSection() {
  const list = form.info!.commandlets;
  if (list.length === 0) return null;
  return h(
    "section",
    { class: "card", "aria-labelledby": "commandlets" },
    h("h2", { id: "commandlets" }, "Before cooking"),
    ...list.map((c) =>
      h(
        "label",
        { class: "option" },
        h("input", {
          type: "checkbox",
          checked: form.commandlets.has(c.run),
          onchange: () => {
            if (!form.commandlets.delete(c.run)) form.commandlets.add(c.run);
            rerender();
          },
        }),
        h("span", { class: "col" }, h("span", {}, c.label), h("span", { class: "muted small" }, h("span", { class: "mono" }, `-run=${c.run}`), c.maps ? " on the maps in the build" : "")),
      ),
    ),
  );
}

function optionsSection() {
  const p = store.project!;
  const info = form.info!;
  return h(
    "section",
    { class: "card", "aria-labelledby": "extra" },
    h("h2", { id: "extra" }, "More options"),
    p.buildInfo &&
      h(
        "label",
        { class: "field" },
        h("span", { class: "small" }, "Note for the team ", h("span", { class: "muted" }, "(optional)")),
        h("textarea", {
          rows: 2,
          name: "build-note",
          maxlength: 1000,
          placeholder: "Who it's for or what changed, like: For Friday's playtest, with the new boss arena",
          value: form.note,
          oninput: (e: Event) => (form.note = (e.target as HTMLTextAreaElement).value),
        }),
        h("span", { class: "muted small" }, "Saved with the build and uploaded with it, for the team's build announcements."),
      ),
    p.wwiseVersion &&
      h(
        "label",
        { class: "option" },
        h("input", {
          type: "checkbox",
          checked: form.soundbanks,
          onchange: () => {
            form.soundbanks = !form.soundbanks;
            rerender();
          },
        }),
        h("span", { class: "col" }, h("span", {}, "Generate Wwise soundbanks"), h("span", { class: `small ${info.wwiseFound ? "muted" : "warn-text"}` }, info.wwiseFound ? `Wwise ${p.wwiseVersion} found` : (info.wwiseUnsupported ?? `Wwise ${p.wwiseVersion} isn't installed, so the soundbanks already in the project are used`))),
      ),
    h(
      "label",
      { class: "option" },
      h("input", {
        type: "checkbox",
        checked: form.zip,
        onchange: () => {
          form.zip = !form.zip;
          rerender();
        },
      }),
      h("span", { class: "col" }, h("span", {}, "Zip the build when it's done"), h("span", { class: "muted small" }, "Files Unreal compressed already are stored as they are, so this is quick")),
    ),
    p.uploadConfigured &&
      h(
        "label",
        { class: "option" },
        h("input", {
          type: "checkbox",
          checked: form.upload && form.zip && nextcloudConnected(),
          disabled: !form.zip || !nextcloudConnected(),
          onchange: () => {
            form.upload = !form.upload;
            rerender();
          },
        }),
        h(
          "span",
          { class: "col" },
          h("span", {}, "Upload to Nextcloud when it's done"),
          !nextcloudConnected()
            ? h("a", { href: "#", class: "small", onclick: (e: Event) => (e.preventDefault(), openSettings()) }, "Connect to Nextcloud in Settings first")
            : h("span", { class: "muted small" }, !form.zip ? "Needs the zip" : `To ${store.nextcloud?.folder}. Continues where it stopped if the connection drops.`),
        ),
      ),
  );
}

/// Asks for this person's own builds folder, like a network share, and keeps it for the project.
async function pickBuildsDir() {
  const dir = await open({ directory: true, title: "Pick the folder for this project's builds (another drive or a network share works too)", defaultPath: form.info?.buildsDir });
  if (typeof dir === "string") await setBuildsDir(dir);
}

async function setBuildsDir(dir: string | null) {
  try {
    const now = await api.setBuildsDir(dir);
    if (form.info) {
      form.info.buildsDir = now;
      form.info.buildsDirCustom = dir !== null;
    }
    toast(dir ? `Builds now go to ${now}` : "Builds go to the project's folder again");
  } catch (e) {
    toast(errorText(e), "error");
  }
  rerender();
}

/// Where the build goes, with the way to pick another folder.
function savedToSection() {
  const info = form.info!;
  const path = info.buildsDirCustom ? `${info.buildsDir.replace(/[\\/]+$/, "")}${info.buildsDir.includes("\\") ? "\\" : "/"}${folderName()}` : `${info.buildsDir.split(/[\\/]/).pop()}/${folderName()}`;
  return h(
    "section",
    { class: "card", "aria-labelledby": "saved-to" },
    h(
      "div",
      { class: "row between wrap gap-s" },
      h("div", { class: "col gap-xs grow min0" }, h("h2", { id: "saved-to" }, "Saved to"), h("span", { class: "mono small break", title: info.buildsDir }, path)),
      h(
        "div",
        { class: "row gap-s" },
        h("button", { class: "btn", title: "Pick another folder for this project's builds, like another drive or a network share", disabled: busy(), onclick: pickBuildsDir }, "Change..."),
        info.buildsDirCustom && h("button", { class: "btn", title: "Save builds in the project's folder again", disabled: busy(), onclick: () => setBuildsDir(null) }, "Reset"),
      ),
    ),
  );
}

function planAside() {
  const info = form.info!;
  return h(
    "aside",
    { class: "card", "aria-labelledby": "plan" },
    h("h2", { id: "plan" }, "What will happen"),
    h(
      "ol",
      { class: "plan" },
      ...plan().map((s, i) => h("li", {}, h("span", { class: "step-icon pending" }, String(i + 1)), h("span", { class: "col" }, h("span", { class: "strong" }, s.title), h("span", { class: "muted small" }, s.note)))),
    ),
    !form.forPlayers && h("p", { class: "banner warn small" }, "Internal build: don't publish it anywhere."),
    h(
      "button",
      {
        class: "btn primary block",
        disabled: info.editorRunning || busy(),
        onclick: () =>
          startJob(() =>
            api.startPackage({
              forPlayers: form.forPlayers,
              bakeMaps: [...form.selected],
              quality: form.quality,
              soundbanks: form.soundbanks,
              zip: form.zip,
              upload: uploading(),
              buildType: form.forPlayers ? "Shipping" : form.buildType,
              note: store.project?.buildInfo ? form.note.trim() || null : null,
              commandlets: [...form.commandlets],
            }),
          ),
      },
      icon("package", 18),
      "Start packaging",
    ),
    info.editorRunning && h("p", { class: "error-text small" }, "Close Unreal Editor first. Packaging needs its files."),
    busy() && h("p", { class: "muted small" }, `${busyLabel()} is running.`),
  );
}

export function packageScreen() {
  if (store.job?.snapshot.kind === "package") {
    return jobView(
      [
        h(
          "section",
          { class: "card" },
          h("h2", {}, "You can do something else"),
          h("p", { class: "muted" }, "Packaging keeps running when you close this window: the hub stays in the tray. You get a notification when it's done or if something fails."),
          h("a", { href: "#", onclick: (e: Event) => (e.preventDefault(), go("builds")) }, "See your earlier builds"),
        ),
      ],
      loadPackage,
    );
  }
  const p = store.project!;
  const info = form.info;
  return h(
    "main",
    { class: "main capped wide package-main" },
    h(
      "header",
      { class: "page-head" },
      h("div", { class: "col gap-xs" }, h("h1", {}, "Package the game"), h("p", { class: "muted" }, `Makes a standalone build of ${p.branch ?? "your branch"} that runs without Unreal.`)),
      h(
        "div",
        { class: "row gap-s wrap" },
        info?.editorRunning && h("span", { class: "status-pill error" }, h("span", { class: "dot error" }), "Unreal Editor is open"),
        p.checklistUrl && h("a", { href: p.checklistUrl, class: "row gap-xs", onclick: (e: Event) => (e.preventDefault(), openLinkOr(p.checklistUrl!)) }, icon("docs", 16), "Read the packaging checklist first"),
      ),
    ),
    form.error && h("div", { class: "banner error" }, form.error),
    !info
      ? h("p", { class: "muted" }, "Loading...")
      : h(
          "div",
          { class: "split" },
          h(
            "div",
            { class: "col gap grow-3" },
            h(
              "section",
              { class: "card", "aria-labelledby": "kind" },
              h("h2", { id: "kind" }, "Who is this build for?"),
              h(
                "div",
                { class: "choices" },
                kindCard(false, "Internal testing", "Internal test build with debug info. Never share it outside the team."),
                kindCard(true, "Public build", "Release build for distribution. No debug info, ready to upload."),
              ),
            ),
            buildTypeSection(),
            mapsSection(),
            commandletsSection(),
            optionsSection(),
            savedToSection(),
          ),
          h("div", { class: "col gap grow-1 sticky" }, planAside()),
        ),
  );
}
