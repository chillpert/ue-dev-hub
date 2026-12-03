# Worktree support: plan

Status: decided 2026-12-03 (see Decisions at the end). Phase 1 is done (not committed yet); the UI is prototyped in
`mockups/worktrees.html` before any of it is built.

Claude Code agents work in linked Git worktrees, each with its own branch (Marmortal has 9 today: the main
folder, 7 under `.claude/worktrees/`, one sibling folder, one of them on a detached HEAD). The hub should let
you jump between them quickly to see history and changed files, and start Unreal Editor from any of them.

## What already works, and what doesn't

Every worktree is a full folder with its own `.uproject`, so `Project::load(root)` already works on one.
Adding a worktree as a separate project in the swapper works today, but it is clumsy (one swapper row per
worktree, prefs and onboarding start from scratch) and it hits real bugs:

| Where | Problem in a linked worktree |
| --- | --- |
| `git.rs:87-112` hooks | `core.hooksPath` is set `--local` to the **absolute** path of this worktree's `Hooks/`. Local config is shared by all worktrees, so opening a worktree repoints every worktree's hooks at it, and they break when the worktree is deleted. The main folder then reports hooks "not in use". |
| `git.rs:556-558` update check | Off the base branch, the hub fetches `develop:develop`. Git refuses that when `develop` is checked out in another worktree (usually the main folder), so Update fails with "no internet connection, or your local develop has commits…". |
| `git.rs:903-920` update stash | The stash is shared by all worktrees. The hub counts stashes and takes `stash@{0}`; an agent stashing in another worktree at the same moment can make it restore the wrong stash. |
| `config.rs` local file | `ue-dev-hub.local.toml` is untracked, so fresh worktrees don't have it. |
| `settings.rs` prefs | Keyed by root: IDE choice, sidebar order, enabled addons, recent maps start empty per worktree. |
| `project.rs:275` builds | `Builds/` is inside the root, so packages land in the worktree and vanish with it. |
| main.ts `switchProject` | Always jumps to the Launch screen and reloads everything, including engine checks. Too slow and disruptive for "peek at that worktree's history". |
| Git addon, branches | Switching to (or checking out a PR on) a branch that's checked out elsewhere fails with Git's raw error. Deleting such a branch "here and on the server" deletes the server copy first, then the local `-D` fails (`branches.rs:305-319`). |
| Git addon, per-worktree files | `deleted-branches.json` and restore-point labels live in the per-worktree git dir, but the refs they describe are shared: other worktrees show unlabeled restore points and miss deleted branches. |
| Git addon, locks | "In use" checks uncommitted changes in this worktree only, so a lock you're using in another worktree looks idle and is offered for release. |
| Onboarding | Finished state keyed by root: asks again in every worktree. |

Nested worktrees under `<project>/.claude/worktrees/` are safe for the core: nothing walks the project tree
outside `Plugins/` and `Content/`, and `.claude/` is gitignored.

## Model

- A **project** is a repository family; a **worktree** is one checkout of it. The selection becomes
  `(project, worktree)`. `settings.projects` keeps one entry per project (its main worktree); `settings.selected`
  may point at any worktree folder.
- Discovery: `git worktree list --porcelain` from the project, cached and refreshed when the window gets focus
  or the menu opens. Each entry: path, HEAD, branch or detached, locked, prunable. The project root inside each
  worktree is `worktree + (project root relative to the main worktree's top folder)`, so projects in a
  subfolder of the repo work; worktrees without that `.uproject` are left out.
- Labels: branch name first, folder name second. Worktrees under `.claude/worktrees/` get a "Claude" tag.
- Prefs, onboarding state and addon on/off stay keyed by the **main** worktree, so they follow you everywhere.
  Projects added earlier as separate swapper rows that turn out to be worktrees of another entry are folded
  into it (their prefs are dropped in favour of the main's).
- Config: the worktree's own `ue-dev-hub.toml` (it's tracked, so it matches that branch). The local file falls
  back to the main worktree's when the worktree has none.

## Branches and folders: one picker (chosen 2026-12-03)

The sidebar picker won over the Worktrees page and the home widget. To keep branches and worktrees from
blurring together, the hub never shows them as two lists. Prototype: `mockups/branches.html`
(`mockups/branches-standalone.html` opens without the dev server).

**Words.** A *branch* is your line of work. A *folder* is a copy of the project on disk with one branch open
in it; "worktree" appears only in explanations ("Git calls this a worktree"). Every folder has exactly one
branch (or a detached commit), and a branch is open in at most one folder, as Git enforces.

**The control.** Under the project name: the branch, and under it the folder ("main folder" or the folder's
name), with a badge for uncommitted changes. Clicking it (or `Ctrl+K` anywhere) opens one list:

1. **Open in a folder:** one row per folder, the one you're in first. Click: go to that folder. The hub
   retargets and stays on the same screen.
2. **Other branches:** local branches not open anywhere. Click: switch *this* folder to it. Hover shows
   both choices: *Switch here* and *New folder*. Keyboard: `Enter` switches here, `Alt+Enter` opens a new folder.
3. **On the server:** teammates' branches, behind "Show N branches that are only on the server", or when
   searching. Same two choices; the local branch is made on the way.

**Actions** (row hover, right-click menu):

| Action | Where | What happens |
| --- | --- | --- |
| Switch here | branch not open | Refused while Unreal Editor runs from this folder. With uncommitted changes, asks: stash them and switch (the stash gets a name, the current branch's by default, and can be renamed in the dialog), or open the branch in a new folder instead. |
| Open in a new folder | branch not open | Dialog: folder path (default `<repo>.folders/<name>`), compile in the background. Then goes there. Nothing is copied: a folder without its own `ue-dev-hub.local.toml` uses the main folder's. |
| Go there | open row | Retargets the hub to that folder. |
| New branch | picker footer | Name (prefix chips), starts from (base or current), and **where**: "In this folder" (uncommitted changes come along) or "In a new folder" (this folder stays as it is). Defaults to a new folder when this one has uncommitted changes. |
| Remove folder | open row, not the main folder | Deletes the folder; the branch and its commits stay and can be opened again. Refused while its editor runs; warns about uncommitted changes and recent Claude activity. A detached folder's commit is kept as a restore point. |
| Delete branch | any branch but the base | Not the branch open in this folder. If it's open in another folder, the dialog says that folder goes too ("Delete branch and folder"). Restore point kept; optional "also on the server". |
| Launch, file explorer, terminal | open row menu | Act on that folder without going there. |

**Git addon.** Its branch drop-down and its Delete branches dialog open this picker (new
`hub.app.openBranchPicker()`), so there is one place for branches, not two.

## UI/UX (first draft; the section above replaces the picker, page and widget parts)

**Worktree picker in the sidebar header.** The second line under the project name (`branch · UE 5.x`) becomes a
button that opens the worktree menu. Each row: branch (or short sha), folder name, Claude tag, changed-file
count, ahead/behind the base branch, age of the last commit, a dot when an editor from that worktree is running,
and "not built" when `Binaries/` is missing. Main worktree first, then by most recent activity.

**Fast switching.** `Ctrl+K` opens the menu with type-to-filter; `Ctrl+Alt+←/→` steps through worktrees.
Switching a worktree keeps the current screen (Git history stays on history) and re-runs only what depends on
the folder: project info, home status, Git-related checks and the current screen's loader. Engine, Visual
Studio and .NET checks are reused when the engine is the same.

**Worktrees page** (new built-in screen, hideable like the others). One card per worktree, the cockpit for
watching agents:
- header: branch, folder, Claude tag, editor-running dot, built/not built;
- peek without switching: changed files (as on the Launch screen) and the last 5 commits not on the base branch;
- actions: Open here (switch), Launch editor, Compile, Open IDE, Terminal, Reveal folder.
- The same peek as a home widget, "Other worktrees", showing only those with changes or new commits.

**Launch screen in a linked worktree.** A tag "Worktree: <folder>" next to the branch card, tinted with the
project colour. Update & Launch works exactly as in the main folder: a worktree has a feature branch checked
out like any other. Detached HEAD worktrees offer Launch only, since there is no branch to update.

**Launching from another worktree without switching** (Worktrees page, picker row action): uses that worktree's
`.uproject` and the shared engine. `editor_running_for` already distinguishes worktrees by `.uproject` path.
Jobs stay one at a time across the hub; a compile in worktree B waits for a job in worktree A, and UBT's own
lock still serialises builds on one engine.

**Running editors.** When an editor from another worktree of this project is open, the Launch screen says
which one ("Unreal Editor is open from `level-path-progress`") with a button to jump there.

## Core features

| Feature | Change |
| --- | --- |
| Settings / prefs | Key by main worktree. `selected` stores the worktree folder. Fold duplicate entries. |
| Config | Local file fallback to the main worktree. Checks show which files were read. |
| Git hooks | Set `core.hooksPath` to the **relative** folder (`Hooks`), which Git resolves per worktree. Treat an absolute value the hub set earlier as "hub-set" and migrate it. |
| Update & Launch | Off base: `git fetch origin develop` + compare `refs/remotes/origin/develop`, never `develop:develop` when the base is checked out elsewhere. Identify the update stash by the sha `git stash push` created (compare the stash ref before and after), not `stash@{0}`. Same flow in every worktree. |
| Home status | Unchanged per worktree; add a cheap `worktree_status(path)` for the picker and the Worktrees page (status --porcelain count, rev-list --count, last commit). |
| Checks | Split into per-engine (cached) and per-folder; worktree switch re-runs per-folder only. New info check: "This worktree hasn't been compiled yet". |
| Compile / Launch | Accept an optional worktree path; default the open one. |
| Package / Builds / downloads | `builds_dir` resolves against the main worktree, so all builds land in one list. `<build>.json` already records branch and commit; add the worktree folder name. |
| Test a map | `Saved/TestRuns` stays per worktree (runs belong to that code); show the worktree name on runs. |
| Report | Add worktree folder to the context next to branch and commit. |
| Tools | IDE, terminal and "Clean build files" act on the open worktree; "Clean build files" on the Worktrees page per card. "Repair Git setup" uses the hooks fix above. |
| Nextcloud | No change (works on builds). |
| Deep links | Optional `worktree=<folder name or branch>` parameter; without it, the last worktree used. |
| Swapper | One row per project, with "N worktrees" under it. |

## Addon API (additive, stays API 1)

- `ProjectContext.worktree: Option<WorktreeContext>` with `main_root`, `git_common_dir`, `folder`, `linked`.
  Old helpers ignore the field.
- `ProjectInfo.worktree` with the same data for pages.
- `hub.app.worktrees(): Promise<WorktreeInfo[]>` and `hub.app.openWorktree(path)` so an addon can offer
  "Jump to the worktree that has this branch".
- `projectChanged(reason)` gets `"worktree"` as a reason: data must reload, UI state (tab, scroll, filters)
  may stay. `reset()` is no longer called for a worktree switch.
- Host service `worktrees` for helpers.
- `docs/addons.md`: state that per-project data should be keyed by `worktree.main_root` when it's about the
  person or team, and by `root` when it's about the checkout.

## Git addon

- Header: a worktree chip next to the branch button, same menu as the hub's picker.
- Branch dropdown and Delete branches: mark branches checked out in another worktree ("in `engine-docs`"),
  replace "Switch" with "Open worktree", and refuse deletion before touching the server.
- Switch branch / check out PR: check `git worktree list` first; offer "Open that worktree" instead of Git's error.
- Move `deleted-branches.json` and restore-point labels to `<git-common-dir>/ue-dev-hub/`; keep
  `step-running.json`, `rebase-todo`, `discarding/`, `detached-from` per worktree (they are about this checkout).
  Migrate existing files on first read.
- Stashes tab: show which branch each stash came from (Git's message already has it), filter to this worktree's
  branch by default with "Show all".
- Locks: "in use" also counts uncommitted changes in every worktree (one `git status` per worktree, cached
  with the overview). Releasing a lock whose file is changed in another worktree warns and names it.
- `branch_prefixes`: read through the hub settings (already moved there per the coupling audit); drop the
  direct `ue-dev-hub(.local).toml` read in `gitui.rs:1113-1117` or give it the local fallback.
- `resetGit` should also clear `branchCache`; on a `"worktree"` switch keep the tab and view.

## Onboarding

Key finished/skipped state by `worktree.main_root` (fall back to `root` on hubs without the field).

## Webviews

Nothing required. On a `"worktree"` switch, skip reloading pages (settings are the same unless the branch
changed `ue-dev-hub.toml`; compare and reload only then).

## Phases

1. **Bug fixes that already bite when a worktree is added as a project:** relative hooks path, the base fetch,
   the update stash by sha, the Git addon's branch-delete order and "checked out elsewhere" messages.
2. **Model and picker:** worktree discovery, `(project, worktree)` selection, prefs by main worktree, local
   config fallback, fast switch that keeps the screen, sidebar picker with `Ctrl+K`, addon API fields.
3. **Worktrees page and launch-from-row,** home widget, running-editor notice, builds in the main worktree.
4. **Git addon polish:** worktree chip, branch markers, shared-state files in the common dir, stash filter,
   locks across worktrees, onboarding key.
5. **Create and remove worktrees** from the hub: new worktree from a branch (or a new branch), and remove with
   the same safety as deleting a branch (refuse with uncommitted changes or unpushed commits unless confirmed,
   never while its editor runs, `git worktree prune` for folders deleted by hand).

## Decisions (2026-12-03)

1. The hub creates and removes worktrees (phase 5).
2. Packaged builds go to the main worktree's builds folder, one list. `<build>.json` already records branch and
   commit and the Builds page already shows both as tags and searches them; add the worktree folder too.
3. Update & Launch is the same in every worktree.
4. The overview was prototyped three ways in `mockups/worktrees.html`; the sidebar picker won, and grew into
   one picker for branches and folders (see above).
5. Prefs are shared across all worktrees of a project.
6. One picker for branches and folders, as in `mockups/branches.html`: the word on screen is "folder",
   clicking a branch that isn't open switches this folder, new folders go next to the project
   (`<repo>.folders/<name>`), and the Git addon's branch drop-down opens the same picker.
7. Stashing before a switch asks for a name, with the current branch's name filled in.
8. New folders copy nothing. The local config falls back to the main folder's file.
