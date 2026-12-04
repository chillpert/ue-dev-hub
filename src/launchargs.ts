// Launch parameters for packaged builds and test runs: presets that add or remove flags in a
// text field, so nobody has to remember Unreal's obscure command-line switches.
import { h, isWindows } from "./ui";

export interface LaunchPreset {
  label: string;
  args: string;
  note: string;
  group: string;
  /** Only shown on Windows, like DirectX switches. */
  windowsOnly?: boolean;
  /** Compiled out of Shipping builds: tracing, the log window and console commands. */
  notInShipping?: boolean;
  /** Labels of presets that can't be on at the same time as this one. Turning this on turns them off. */
  conflicts?: string[];
}

/// The built-in presets. Most come from Epic's command-line and Unreal Insights references
/// for UE 5; a few are long-standing switches those pages don't list (see the notes).
export const BUILT_IN: LaunchPreset[] = [
  // Profiling
  { group: "Profiling", label: "Insights: CPU & GPU", args: "-trace=default -statnamedevents", note: "Frame timing for Unreal Insights, with detailed CPU timer names.", notInShipping: true },
  { group: "Profiling", label: "Insights: memory", args: "-trace=default,memory", note: "Memory use and leaks in Unreal Insights. Only works when set at start.", notInShipping: true },
  { group: "Profiling", label: "Insights: loading", args: "-trace=default,loadtime,assetloadtime,file -statnamedevents", note: "Slow level or asset loading: asset load times and file reads.", notInShipping: true },
  { group: "Profiling", label: "Insights: rendering", args: "-trace=default,rendercommands,rhicommands", note: "What the render and RHI threads do each frame.", notInShipping: true },
  { group: "Profiling", label: "Insights: tasks", args: "-trace=default,task", note: "How work spreads over threads, from the task graph.", notInShipping: true },
  { group: "Profiling", label: "Insights: networking", args: "-trace=default,net -NetTrace=1", note: "Replication and bandwidth in Networking Insights.", notInShipping: true },
  { group: "Profiling", label: "CSV capture", args: "-csvCaptureFrames=3000 -csvGpuStats", note: "Frame stats for 3000 frames as a CSV in Saved/Profiling/CSV, easy to compare between builds.", notInShipping: true },
  { group: "Profiling", label: "Cap at 60 fps", args: '-ExecCmds="t.MaxFPS 60"', note: "Limits the frame rate to 60, so measurements compare between runs.", notInShipping: true },
  { group: "Profiling", label: "Uncapped fps", args: '-ExecCmds="t.MaxFPS 0"', note: "No frame cap, to see the real ceiling.", notInShipping: true },
  { group: "Profiling", label: "FPS stats", args: '-ExecCmds="stat fps, stat unit"', note: "Frame rate and frame time on screen from the start.", notInShipping: true },
  // Display
  { group: "Display", label: "Windowed 720p", args: "-windowed -ResX=1280 -ResY=720", note: "A 1280×720 window." },
  { group: "Display", label: "Windowed 1080p", args: "-windowed -ResX=1920 -ResY=1080", note: "A 1920×1080 window." },
  { group: "Display", label: "Windowed 1440p", args: "-windowed -ResX=2560 -ResY=1440", note: "A 2560×1440 window." },
  { group: "Display", label: "Fullscreen", args: "-fullscreen", note: "What players see.", conflicts: ["Windowed 720p", "Windowed 1080p", "Windowed 1440p", "Second monitor"] },
  { group: "Display", label: "Second monitor", args: "-windowed -WinX=1920 -WinY=0", note: "Opens the window on a monitor right of a 1920-wide one. Adjust WinX for your setup." },
  // Testing
  { group: "Testing", label: "No sound", args: "-nosound", note: "Quiet test runs." },
  { group: "Testing", label: "Skip intro movies", args: "-nostartupmovies", note: "Straight to the menu." },
  { group: "Testing", label: "Show log", args: "-log", note: "Opens a window with the game's log.", notInShipping: true },
  { group: "Testing", label: "Verbose log category", args: '-LogCmds="LogTemp Verbose"', note: "Turns one log category up. Change LogTemp to the category you need.", notInShipping: true },
  { group: "Testing", label: "Unattended", args: "-unattended", note: "No dialogs that wait for a click, for automated or overnight runs." },
  // Debugging
  { group: "Debugging", label: "Wait for debugger", args: "-WaitForDebugger", note: "Stops at start until Rider or Visual Studio is attached." },
  { group: "Debugging", label: "GPU crash info", args: "-gpucrashdebugging", note: "Better reports when the GPU hangs or the driver resets. Slightly slower." },
  { group: "Debugging", label: "D3D debug layer", args: "-d3ddebug", note: "DirectX reports its own errors. Very slow; needs Windows' Graphics Tools.", windowsOnly: true, conflicts: ["Use Vulkan"] },
  { group: "Debugging", label: "Use DX11", args: "-dx11", note: "Checks a rendering bug on DirectX 11.", windowsOnly: true, conflicts: ["Use Vulkan"] },
  { group: "Debugging", label: "Use Vulkan", args: "-vulkan", note: "Checks a rendering bug on Vulkan." },
];

// ---------- Reading and writing parameters ----------

/// Flags whose value is a comma-separated list, merged when two presets set them.
const LIST_FLAGS = new Set(["-trace", "-execcmds", "-logcmds"]);

type Token = { kind: "list"; key: string; name: string; items: string[] } | { kind: "value"; key: string; raw: string } | { kind: "plain"; key: string; raw: string };

/// Splits like a command line: spaces separate, "double quotes" group. Quotes are kept.
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (const c of s) {
    if (c === '"') {
      quoted = !quoted;
      cur += c;
    } else if (/\s/.test(c) && !quoted) {
      if (cur) out.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

const unquote = (s: string) => (s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);

function parse(raw: string): Token {
  const eq = raw.indexOf("=");
  if (raw.startsWith("-") && eq > 1) {
    const name = raw.slice(0, eq);
    const key = name.toLowerCase();
    if (LIST_FLAGS.has(key)) {
      const items = unquote(raw.slice(eq + 1))
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      return { kind: "list", key, name, items };
    }
    return { kind: "value", key, raw };
  }
  return { kind: "plain", key: raw.startsWith("-") ? raw.toLowerCase() : raw, raw };
}

function write(t: Token): string {
  if (t.kind !== "list") return t.raw;
  const spaced = t.items.some((x) => /\s/.test(x));
  return spaced ? `${t.name}="${t.items.join(", ")}"` : `${t.name}=${t.items.join(",")}`;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/// The console variable or command an -ExecCmds item sets, like "t.MaxFPS" in "t.MaxFPS 60".
/// Two items for the same variable replace each other, so a cap of 60 and no cap can't both be on.
const cvarOf = (item: string) => item.trim().split(/\s+/)[0].toLowerCase();
const isCvar = (item: string) => /^[a-z]+\.[\w.]+\s+\S/i.test(item.trim());

/// Whether every flag of `preset` is set in `args`.
export function presetOn(args: string, preset: string): boolean {
  const have = splitArgs(args).map(parse);
  return splitArgs(preset)
    .map(parse)
    .every((want) => {
      const found = have.find((x) => x.key === want.key);
      if (!found) return false;
      if (want.kind === "list" && found.kind === "list") return want.items.every((i) => found.items.some((f) => same(f, i)));
      if (want.kind === "value") return found.kind === "value" && same(found.raw, want.raw);
      return true;
    });
}

/// Adds the flags of `preset` to `args`. List flags like -trace merge; a flag with a value
/// replaces the same flag with another value.
export function addPreset(args: string, preset: string): string {
  const tokens = splitArgs(args).map(parse);
  for (const want of splitArgs(preset).map(parse)) {
    const i = tokens.findIndex((x) => x.key === want.key);
    // A map or URL (no leading dash) only counts as the first argument, so it goes in front.
    if (i < 0 && want.kind === "plain" && !want.raw.startsWith("-")) tokens.splice(tokens.filter((x) => x.kind === "plain" && !x.raw.startsWith("-")).length, 0, want);
    else if (i < 0) tokens.push(want);
    else if (want.kind === "list" && tokens[i].kind === "list") {
      const t = tokens[i] as Extract<Token, { kind: "list" }>;
      for (const item of want.items) {
        if (t.items.some((x) => same(x, item))) continue;
        const replaced = t.key === "-execcmds" && isCvar(item) ? t.items.findIndex((x) => isCvar(x) && cvarOf(x) === cvarOf(item)) : -1;
        if (replaced >= 0) t.items[replaced] = item;
        else t.items.push(item);
      }
    } else if (want.kind === "value") tokens[i] = want;
  }
  return tokens.map(write).join(" ");
}

/// Removes the flags of `preset` from `args`, but keeps what the presets in `keep` still need,
/// like `default` in -trace when another Insights preset is on.
export function removePreset(args: string, preset: string, keep: string[] = []): string {
  const kept = keep.flatMap((k) => splitArgs(k).map(parse));
  const needed = (key: string, item?: string) =>
    kept.some((k) => k.key === key && (item === undefined || (k.kind === "list" && k.items.some((x) => same(x, item)))));
  let tokens = splitArgs(args).map(parse);
  for (const drop of splitArgs(preset).map(parse)) {
    if (drop.kind === "list") {
      tokens = tokens.flatMap((t) => {
        if (t.key !== drop.key || t.kind !== "list") return [t];
        const items = t.items.filter((x) => !drop.items.some((d) => same(d, x)) || needed(t.key, x));
        return items.length ? [{ ...t, items }] : [];
      });
    } else {
      tokens = tokens.filter((t) => t.key !== drop.key || needed(t.key) || (drop.kind === "value" && t.kind === "value" && !same(t.raw, drop.raw)));
    }
  }
  return tokens.map(write).join(" ");
}

/// Presets that were removed because they didn't do what they said. Their flags are taken out
/// of saved parameters, so they don't linger without a chip to turn them off.
const RETIRED = ["-benchmark -fps=60"];

export function dropRetired(args: string): string {
  return RETIRED.reduce((a, r) => (presetOn(a, r) ? removePreset(a, r) : a), args);
}

/// What's in `args` that none of the `active` presets set, like flags typed by hand.
export function notFromPresets(args: string, active: string[]): string {
  const from = active.flatMap((a) => splitArgs(a).map(parse));
  return splitArgs(args)
    .map(parse)
    .flatMap((t): Token[] => {
      const same_ = from.filter((f) => f.key === t.key);
      if (t.kind === "list") {
        const items = t.items.filter((i) => !same_.some((f) => f.kind === "list" && f.items.some((x) => same(x, i))));
        return items.length ? [{ ...t, items }] : [];
      }
      if (t.kind === "value") return same_.some((f) => f.kind === "value" && same(f.raw, t.raw)) ? [] : [t];
      return same_.length ? [] : [t];
    })
    .map(write)
    .join(" ");
}

/// `args` without the flags a Shipping build ignores, like -trace.
export function withoutShippingIgnored(args: string): string {
  const devOnly = BUILT_IN.filter((p) => p.notInShipping).flatMap((p) => splitArgs(p.args).map((a) => parse(a).key));
  return splitArgs(args)
    .map(parse)
    .filter((t) => !devOnly.includes(t.key))
    .map(write)
    .join(" ");
}

/// Flags in `args` that a Shipping build ignores.
export function ignoredInShipping(args: string): string[] {
  const devOnly = BUILT_IN.filter((p) => p.notInShipping).flatMap((p) => splitArgs(p.args).map((a) => parse(a).key));
  return [...new Set(splitArgs(args).map(parse).filter((t) => devOnly.includes(t.key)).map((t) => (t.kind === "list" ? t.name : t.raw.split("=")[0])))];
}

// ---------- The chips ----------

export interface PickerOptions {
  value: string;
  set: (value: string) => void;
  /** The team's presets from ue-dev-hub.toml. */
  team: { label: string; args: string; note: string | null; group: string | null }[];
  /** The build is Shipping, so presets that don't work there are greyed out. */
  shipping?: boolean;
  /** The map is picked elsewhere, so presets that start a map are left out. */
  noMaps?: boolean;
  rerender: () => void;
}

const conflict = (a: LaunchPreset, b: LaunchPreset) => !!a.conflicts?.includes(b.label) || !!b.conflicts?.includes(a.label);

/// The presets, grouped, as chips that switch their flags on and off.
export function presetPicker(o: PickerOptions): HTMLElement {
  const startsMap = (args: string) => splitArgs(args).some((a) => !a.startsWith("-"));
  const team: LaunchPreset[] = o.team
    .filter((t) => !o.noMaps || !startsMap(t.args))
    .map((t) => ({ label: t.label, args: t.args, note: t.note ?? "", group: t.group?.trim() || "Team" }));
  const all = [...team, ...BUILT_IN.filter((p) => !p.windowsOnly || isWindows())];
  const groups = [...new Set(all.map((p) => p.group))];
  const active = all.filter((p) => presetOn(o.value, p.args));
  const chip = (p: LaunchPreset) => {
    const on = active.includes(p);
    const off = !!o.shipping && !!p.notInShipping;
    const clashes = on ? [] : active.filter((x) => conflict(x, p)).map((x) => x.label);
    return h(
      "button",
      {
        type: "button",
        class: `chip ${on ? "on" : ""}`,
        "aria-pressed": on ? "true" : "false",
        disabled: off && !on,
        title: `${p.note ? `${p.note}\n` : ""}${p.args}${off ? "\nShipping builds ignore this." : ""}${clashes.length ? `\nReplaces ${clashes.join(", ")}.` : ""}`,
        onclick: () => {
          if (on) {
            o.set(removePreset(o.value, p.args, active.filter((x) => x !== p).map((x) => x.args)));
          } else {
            // The game can only use one graphics API and one window mode, so those replace each other.
            const clash = active.filter((x) => conflict(x, p));
            const keep = active.filter((x) => !clash.includes(x)).map((x) => x.args);
            o.set(addPreset(clash.reduce((v, x) => removePreset(v, x.args, keep), o.value), p.args));
          }
          o.rerender();
        },
      },
      on && h("span", { class: "chip-mark", "aria-hidden": "true" }, "✓"),
      p.label,
    );
  };
  const byHand = notFromPresets(o.value, active.map((p) => p.args));
  return h(
    "div",
    { class: "presets", role: "group", "aria-label": "Presets" },
    ...groups.flatMap((g) => [h("span", { class: "preset-label" }, g), h("div", { class: "chips" }, ...all.filter((p) => p.group === g).map(chip))]),
    byHand && [h("span", { class: "preset-label" }, "Other"), h("span", { class: "muted small preset-other" }, "Not from a preset: ", h("span", { class: "mono" }, byHand))],
  );
}

/// Says so when there are no parameters, so an empty field doesn't look unfinished, and names
/// the flags a Shipping build would ignore. `shipping`: the build is known to be Shipping.
export function argsSummary(value: string, what: string, shipping?: boolean): HTMLElement | null {
  if (!value.trim()) return h("span", { class: "muted small" }, `${what} with no extra parameters.`);
  const ignored = ignoredInShipping(value);
  if (!ignored.length || shipping === false) return null;
  return h(
    "span",
    { class: "warn-text small" },
    `${shipping ? "This Shipping build ignores" : "Shipping builds ignore"} ${ignored.join(", ")}. Use a Development or Test build for ${ignored.length === 1 ? "it" : "them"}.`,
  );
}
