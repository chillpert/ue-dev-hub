// Turns a mockup into one HTML file that opens without the dev server (double-click, file pane,
// any browser): inlines src/styles.css and bundles the page's module script with src/ui.ts.
//   node mockups/standalone.mjs worktrees   ->   mockups/worktrees-standalone.html
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const name = process.argv[2];
if (!name) {
  console.error("Usage: node mockups/standalone.mjs <mockup name>");
  process.exit(1);
}
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(repo, "mockups", `${name}.html`), "utf8");
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/);
if (!script) throw new Error("The mockup has no <script type=\"module\">.");

const work = mkdtempSync(join(tmpdir(), "mockup-"));
try {
  // The page imports hub modules as "/src/...", which the dev server serves from the repository.
  const src = join(repo, "src").replaceAll("\\", "/");
  writeFileSync(join(work, "entry.js"), script[1].replaceAll('"/src/', `"${src}/`));
  const bin = join(repo, "node_modules", ".bin", process.platform === "win32" ? "rolldown.cmd" : "rolldown");
  execFileSync(bin, [join(work, "entry.js"), "-f", "iife", "-p", "browser", "-o", join(work, "bundle.js")], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  const js = readFileSync(join(work, "bundle.js"), "utf8").replace(/<\/script/gi, "<\\/script");
  const css = readFileSync(join(repo, "src", "styles.css"), "utf8");
  const out = html
    .replace("<!doctype html>", `<!doctype html>\n<!-- Generated from mockups/${name}.html by mockups/standalone.mjs. Edit the original. -->`)
    .replace('<link rel="stylesheet" href="/src/styles.css" />', () => `<style>\n${css}\n</style>`)
    .replace(script[0], () => `<script>\n${js}\n</script>`);
  const target = join(repo, "mockups", `${name}-standalone.html`);
  writeFileSync(target, out);
  console.log(`Wrote ${target}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
