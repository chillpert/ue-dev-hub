# Add-on coupling audit

Read-only audit, 2026-11-24, of the uncommitted working trees of `ue-dev-hub` (`src/`, `src-tauri/src/`, `addon-sdk/`) and `ue-dev-hub-addons/addons/{git,onboarding,webviews}`.
Rule checked: the core never knows which add-ons exist and never builds behaviour around whether one is installed; add-ons only use the public API (`addon-api/index.d.ts`, `addon-sdk`).
Tests that use "git" or "webviews" as sample ids were ignored (`addons.rs` tests, `lib.rs` `path_tests`, `webviews.rs` tests, `config.rs` tests).

**Status (2026-11-24): all six are fixed.** 1: "Open in Git" and the slot it used are gone. 2: `branch_prefixes` is now in `[addons.git]`, and the Git page reads it with `hub.app.settings()`. 3: there's now `hub.ui.dialogOpen()`, and `AddonSettings.render(redraw, close)` gets a `close`. 4: the migration and `git_page` are deleted. 5: the template is neutral, and add-on settings are documented in the add-ons repo's README. 6: the classes are documented in docs/addons.md, and `hub.app.cover(el)` replaces the polled overlay. Optional API members and the "hubs before 0.2" notes were dropped as well.

## Findings, most severe first

### 1. High: the launch screen's "Open in Git" link (already being fixed)

- `src/screens/launch.ts:754-755`: `store.addons.some((a) => a.id === "git" && a.enabled && a.pages.some((p) => p.id === "git"))`
- `src/screens/launch.ts:790`: `go("addon:git:git")`, label "Open in Git"

**What it does:** the "Uncommitted" panel shows a link to the Git add-on's page only when that add-on is on.
**Why it's coupling:** the core hard-codes an add-on id, a page id and a route, and changes its UI depending on whether that add-on is installed.
**Fix:** a contribution slot on the panel. For example `AddonUi.contributions?: { "launch.uncommitted.action"?: () => { label, icon?, onClick } | null }`. The launch screen renders whatever enabled add-ons contribute and knows no ids. The port-nextcloud-builds-in session is doing this now; it's listed here only so the list is complete.

### 2. Medium: `git.branch_prefixes` is a core setting that only the Git add-on reads

- `src-tauri/src/config.rs:207-209` (field on `GitSettings`), `:643-646` (validation), `:936-938` (template text)
- `src-tauri/src/addon_host.rs:262`: `branch_prefixes: p.config.git.branch_prefixes.clone()`
- `addon-sdk/src/protocol.rs`: `ProjectContext.branch_prefixes`
- Used by: `ue-dev-hub-addons/addons/git/helper/src/hub.rs` (`GitSettings.branch_prefixes`) and the Git page's new-branch dialog (`git/ui/src/git.ts:3457`).

**What it does:** the team lists branch kinds (`feat`, `fix`) in the core `[git]` table. The core validates them and passes them to every helper in a field named for them.
**Why it's coupling:** nothing in the core makes branches. The setting exists only for the Git add-on, but the core's config schema, its validation messages and the stable SDK protocol all carry it. A different branch-making add-on would need yet another core field.
**Fix:** move it to `[addons.git] branch_prefixes`. The add-on reads it through `hub.app.settings()` and validates it itself (or the helper gets it through a generic `ProjectContext.settings: serde_json::Value` holding the add-on's own `[addons.<id>]` table, if helpers need their settings). Drop `branch_prefixes` from `ProjectContext` in API 2, or keep it deprecated and empty in API 1. For old configs, have `config.rs` warn: "`git.branch_prefixes` moved to `[addons.git]`". `git.update` and `git.push` can stay in `ProjectContext`, since the core's own Update & Launch uses them.

### 3. Medium (reverse): add-ons detect and close hub dialogs through the DOM

- `onboarding/ui/src/index.ts:41`: `document.querySelector(".backdrop")` waits until no hub dialog is open.
- `onboarding/ui/src/index.ts:351`: `closeDialogs` sends a synthetic `mousedown` to every `.backdrop` to close the hub's Settings dialog.
- `webviews/ui/src/index.ts:179`: `document.querySelector(".backdrop")` pauses preloading while any dialog is open.

**What it does:** the add-ons rely on the hub's private `.backdrop` class and on the fact that a backdrop closes on `mousedown` (`src/ui.ts:159-171`).
**Why it's coupling:** neither behaviour is in `addon-api`. Renaming the class or changing how dialogs close breaks two official add-ons without warning. `closeDialogs` also dismisses dialogs that belong to other add-ons, with their `onDismiss` value.
**Fix:** add to `Hub.ui` (optional in API 1, like `contextMenu`):
- `dialogOpen(): boolean`, or `whenIdle(): Promise<void>` that resolves once no dialog or startup question is showing;
- for onboarding's case, either a `closeSettings()` or a settings-card option such as `settingsCard.render(redraw, { closeSettings })`, so it closes only the dialog it was opened from.

### 4. Low: one-time migration of the old "Show the Git page" switch

- `src-tauri/src/addons.rs:251-264` (`migrate`, inserts `"git"`), `src-tauri/src/settings.rs:28-30` (`git_page`).

**What it does:** people who had the old built-in Git page switched on get the Git add-on turned on for every project, once. Then the flag is cleared.
**Verdict:** a legitimate migration, not an ongoing default. It covers the move of the built-in Git screen into an add-on. Still, it is the only place where the Rust core names an add-on id.
**Fix:** keep it for one or two releases, then delete `migrate` and `git_page`; old settings files then just ignore the unknown key. To keep the core id-free even meanwhile, it could be a data table (`LEGACY_SWITCHES: &[("git_page", "git")]`), but deleting it on a date is simpler. Add a `// Remove after 0.x` note.

### 5. Low: the generated `ue-dev-hub.toml` template names specific add-ons

- `src-tauri/src/config.rs:952`: `# default = ["git"]`
- `src-tauri/src/config.rs:954-958`: `[[addons.webviews.pages]]` example with label, url and icon.

**What it does:** the commented template that the core writes documents the Git and Webviews add-ons' settings.
**Why it's coupling:** it's only comments, but the core ships documentation of one add-on's settings schema, which goes stale when that add-on changes.
**Fix:** use a neutral example in the core template (`# default = ["some-addon"]`, `# [addons.<id>]` plus "see the addon's description"). Each add-on documents its own table, for example with an optional `config_example` in `addon.toml` that Settings > Addons or the docs show.

### 6. Low (reverse): add-ons depend on undocumented hub CSS classes

- All three add-ons use the hub's classes: `btn`, `muted`, `col`, `row`, `small`, `actions`, `banner`, `card`, `mono`, `empty`, `spinner`, `pane`, `pane-head`, `grow`, `ellipsis`, and so on (more than 130 uses of `btn` alone). `docs/addons.md` shows only `main` and `option`.
- `git/ui/src/git.ts:536-543`: the step overlay is appended to `document.body` and positioned over `.main.git-main` every 250 ms.

**Why it's coupling:** the classes are part of the de facto contract but not of the declared one. A restyle of the hub could break add-on pages, and the API's compatibility promise ("everything here stays compatible within version 1") doesn't cover them.
**Fix:** list the supported classes and CSS variables in `docs/addons.md` (or in a `addon-api/styles.md`) and treat them as part of API 1. For the overlay, an optional `hub.ui.pageOverlay(el)` that shows an element over the add-on's own page only would replace the polling.

## Checked and not coupling

- **Nextcloud** (`nextcloud.rs`, `downloads.rs`, `src/nextcloud.ts`, Builds, Package, Settings): a core feature, not an add-on.
- **Core Git logic** (`git.rs`, `project.rs`, `home.rs`, `checks.rs` git and git-lfs checks, `tools.rs` "Repair Git setup", the launch screen's branch card): the core's own Update & Launch flow, which needs Git whether or not the Git add-on is installed.
- **Helper host services** (`addon_host.rs:397-428`: `checkUpdates`, `applyUpdate`, `repoBusy`, `foreignServerCommits`, `updateSubmodules`, `editorRunning`): shaped by the Git add-on's needs, but they expose logic the core itself uses (`foreign_server_commits` is called in `git.rs:647`). They are generic project services, not add-on special cases. Same for `Hub.app.setBranch` and `checkUpdates`.
- **Web pages** (`webviews.rs`, `src/web.ts`): generic `hub.web` slots keyed by add-on id. Only a doc comment says "for addons like `webviews`" (`webviews.rs:1`).
- **`src/nav.ts:70-79` `linkIcon`**: guesses icons for the project's own `[links]` from words like "jira" and "slack"; that's about links, not add-ons.
- **`src/ui.ts:112` `git` icon, `:129-131` aliases**: generic built-in icons that any add-on may use.
- **Git helper reading `ue-dev-hub.toml`** (`git/helper/src/hub.rs:241`): only in its tests' stand-in for the hub.
- **Messages in the Git helper that name hub settings** ("git.push in ue-dev-hub.toml"): they refer to core settings the add-on gets through `ProjectContext`, which is fine.
- **Core features duplicated because an add-on may be missing:** none found. The old built-in Git screen (`gitui.rs`, `src/screens/git.ts`) is gone from the core.
