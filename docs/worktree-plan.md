# Branches and folders (worktree support): plan

Status: decided 2026-12-03 (see Decisions at the end). Phases 1, 2, 3 and 5 are done on
`feat/worktrees` in both repos; see "Phase 3 as built" and "Phase 5 as built". Phase 4 is partly
done (launch from a row). The picker is prototyped in `mockups/branches.html`
(`mockups/branches-standalone.html` opens without the dev server).

Claude Code agents work in linked Git worktrees, each with its own branch (Marmortal has 9 today: the main
folder, 7 under `.claude/worktrees/`, one sibling folder, one of them on a detached HEAD). The hub should let
you jump between them quickly to see history and changed files, start Unreal Editor from any of them, and
make branching and worktrees easy to tell apart.

## Ground rules

- **The core and addons never know each other.** No addon ids in the core, no core features built around
  whether an addon is installed, and no addon calling something meant for one specific addon. Addons use only
  the public API (`addon-api/index.d.ts`, `addon-sdk`). See `docs/addon-coupling-audit.md`.
- **The core is solid and plain.** It does what every team needs to get the right version of the project and
  launch it. The Git addon is the optional workbench for people who want more.
- **Neutral words in the core**, so another version control system (Epic's Lore, say) can be added later
  without renaming the UI: *branch*, *folder*, *changes*, *history*, *update*. Git-only words (stash, rebase,
  worktree, index) stay in the addon or in help text. The one exception is the stash the core makes before a
  switch.
- **All of the core's Git calls go through one interface** (phase 2). Git is its only implementation; Lore is
  not planned yet (pre-1.0, formats and APIs still changing).

## Core or Git addon

| Core (always there) | Git addon (optional workbench) |
| --- | --- |
| Which branch and folder you're on; the branch and folder picker | Changes with staging, committing, diffs |
| Switch branch, new branch (here or in a new folder), go to a folder, remove a folder, delete a branch (with the server safety checks and restore points) | Stashes tab, history rewrites, squash detection |
| Read-only history: your commits, what's new on the server, a commit's files | LFS locks |
| Local changes as a list of files | Pull requests |
| Update & Launch, compile, the stash before a switch | Its own Update/Push buttons, through the core's update service |

The branch code moves from the addon into the core (`branches.rs`, branch parts of `gitui.rs`); it is not
copied. The addon then has no branch drop-down. It learns about a switch the way it learns about a project
switch today: `projectChanged` and `hub.app.project()`.

The core never commits. Committing stays in the addon, so the core never holds half a Git client.

## Phase 1 (done)

| Where | What was wrong in a linked worktree | Fixed by |
| --- | --- | --- |
| Hub `git.rs` hooks | `core.hooksPath` was set to a full path, but local config is shared by all worktrees: every worktree used one worktree's hooks, which broke when it was deleted. | Relative `core.hooksPath`; older full paths are rewritten on the next launch. |
| Hub update check | Off the base branch the hub fetched `develop:develop`, which Git refuses while `develop` is checked out in another worktree. | Uses the server's base branch then (`baseFromServer`). |
| Hub update stash | Took `stash@{0}`, which may be another worktree's: the stash is shared. | Finds its stash by its own message, restores it by sha. |
| Git addon branches | Switching to a branch open elsewhere showed Git's raw error; deleting one deleted the server copy, then failed locally. | Clear message; refused before the server is touched. |

## Still to solve

| Where | Problem |
| --- | --- |
| `config.rs` local file | `ue-dev-hub.local.toml` is untracked, so fresh folders don't have it. |
| `settings.rs` prefs | Keyed by root: IDE choice, sidebar order, enabled addons and recent maps start empty in every folder. |
| `project.rs` builds | `Builds/` is inside the root, so packages land in the folder and vanish with it. |
| `main.ts` `switchProject` | Jumps to Launch and reloads everything, including engine checks: too slow for flipping between folders. |
| Git addon state files | `deleted-branches.json` and restore-point labels live in the per-worktree Git folder, but the refs they describe are shared. (Moves to the core with the branch code.) |
| Git addon locks | "In use" counts uncommitted changes in this folder only, so a lock you're using in another folder looks idle. |
| Onboarding | Finished state keyed by root: asks again in every folder. |

Nested folders under `<project>/.claude/worktrees/` are safe for the core: nothing walks the project tree
outside `Plugins/` and `Content/`, and `.claude/` is gitignored.

## Model

- A **project** is a repository; a **folder** is one copy of it on disk (a Git worktree). The selection is
  `(project, folder)`. `settings.projects` keeps one entry per project (its main folder); `settings.selected`
  may point at any folder.
- Every folder has exactly one branch (or a detached commit), and a branch is open in at most one folder, as
  Git enforces.
- Discovery: `git worktree list --porcelain`, refreshed when the picker opens or the window gets focus. The
  project root inside each folder is `folder + (project root relative to the main folder's top)`, so projects
  in a subfolder of the repository work; folders without that `.uproject` are left out.
- Folders under `.claude/worktrees/` get a "Claude" tag.
- Prefs, onboarding state and addon on/off are keyed by the **main** folder, so they follow you everywhere.
  Projects added earlier as separate swapper rows that turn out to be folders of another entry are folded
  into it.
- Config: the folder's own `ue-dev-hub.toml` (tracked, so it matches that branch). A folder without its own
  `ue-dev-hub.local.toml` uses the main folder's. New folders copy nothing.

## The picker

**The control.** Under the project name: the branch, and under it the folder ("main folder" or the folder's
name), with a badge for uncommitted changes. Clicking it, or `Ctrl+K` anywhere, opens one list:

1. **Open in a folder:** one row per folder, the one you're in first. Click: go to that folder. The hub
   retargets and stays on the same screen.
2. **Other branches:** local branches not open anywhere. Click: switch *this* folder to it. Hover shows both
   choices, *Switch here* and *New folder*. Keyboard: `Enter` switches here, `Alt+Enter` opens a new folder.
   `Enter` must not also reach the dialog it opens.
3. **On the server:** teammates' branches, behind "Show N branches that are only on the server", or when
   searching. Same two choices; the local branch is made on the way.

Each row shows ahead/behind the base branch and the age of the last commit; folder rows also show uncommitted
changes, "not compiled", and a dot when Unreal Editor runs from it.

**Actions** (row hover, right-click menu):

| Action | Where | What happens |
| --- | --- | --- |
| Switch here | branch not open | Refused while Unreal Editor runs from this folder. With uncommitted changes, asks: stash them and switch (the stash gets a name, the current branch's by default, editable), or open the branch in a new folder instead. |
| Open in a new folder | branch not open | Dialog: folder path (default `<repo>-Worktrees/<name without its kind>`). Progress dialog with steps, Git's progress, details and Cancel (takes the half-made folder back). Then goes there; the first Launch compiles it. |
| Go there | open row | Retargets the hub to that folder. |
| New branch | picker footer | Name (prefix chips), starts from (base or current), and **where**: "In this folder" (uncommitted changes come along) or "In a new folder" (this folder stays as it is). Defaults to a new folder when this one has uncommitted changes. |
| Remove folder | open row, not the main folder | Deletes the folder; the branch and its commits stay. Refused while its editor runs; warns about uncommitted changes and recent Claude activity. A detached folder's commit is kept as a restore point. `git worktree prune` cleans up folders deleted by hand. |
| Delete branch | any branch but the base | Not the branch open in this folder. If it's open in another folder, the dialog says that folder goes too. Restore point kept; optional "also on the server", with the addon's current safety checks (someone else's commits on the server, changed since you looked). |
| Launch (no update), file explorer | open row menu | Launch goes to the folder and launches without updating. |
| Rename branch | local branch row, folder row | Any local branch but the base, also one open in another folder. Only this computer's copy; the old name stays on the server. |
| Rename folder | folder row, not the main folder | `git worktree move` in the same parent folder; the hub follows when it's the open one. |
| Recently deleted | bottom of the list | Kept copies of deleted branches, with Bring back. |
| Addon entries | row menu | Whatever enabled addons contribute through the generic slot (see Addon API). |

When Unreal Editor runs from another folder of this project, the Launch screen says which one, with a button
to go there.

## History in the core

Read-only and small:
- the Launch screen keeps its commits and changed files;
- the picker's folder rows can expand to a peek: changed files and the last commits not on the base branch;
- a History screen (hideable like the others): the current branch's commits since the base branch, and
  what's new on the server; a commit expands to its message and changed files. No diffs, no graph, no actions
  on commits.

## Version-control layer (phase 2, done)

Built as `src-tauri/src/vcs/`: the `Vcs` trait and the neutral types in `mod.rs`, Git in `git.rs`,
and a test fake in `fake.rs`. A project gets its version control from `vcs::detect` (always Git today)
and core code reaches it as `project.vcs()`. Outside `vcs/`, the core runs no Git commands; what's left
is Git Bash as a terminal choice and the `[git]` settings table.

The plan as written before it was built:

The core's Git calls are spread over `git.rs`, `home.rs`, `project.rs`, `checks.rs`, `package.rs`,
`report.rs` and `tools.rs`. They move behind one internal interface:

- status (changed files), current branch, base branch, branches (local and server);
- history (range), incoming, ahead/behind;
- update (the Update & Launch flow), switch, create branch, delete branch, stash before switch;
- folders: list, create, remove;
- setup: hooks, LFS, submodules; and the safety checks (another Git program busy, reads never starting the
  file monitor, branch open in another folder).

Git is the only implementation. No behaviour changes in this phase; the existing tests must pass unchanged,
and the interface gets a fake for tests of the screens' logic.

## Core features

| Feature | Change |
| --- | --- |
| Settings / prefs | Key by main folder. `selected` stores the folder. Fold duplicate entries. |
| Config | Local file falls back to the main folder's. Checks show which files were read. |
| Update & Launch | Same flow in every folder. |
| Checks | Split into per-engine (cached) and per-folder; going to another folder re-runs per-folder only. New info check: "This folder hasn't been compiled yet". |
| Compile / Launch | Accept an optional folder; default the open one. Jobs stay one at a time across the hub; UBT's lock still serialises builds on one engine. |
| Package / Builds / downloads | `builds_dir` resolves against the main folder, so all builds land in one list. `<build>.json` already records branch and commit, and the Builds page shows both; add the folder name. |
| Test a map | `Saved/TestRuns` stays per folder; show the folder name on runs. |
| Report | Add the folder next to branch and commit. |
| Tools | IDE, terminal and "Clean build files" act on the open folder. |
| Nextcloud | No change. |
| Deep links | Optional `folder=<name or branch>`; without it, the last folder used. |
| Swapper | One row per project. |

## Addon API (additive, stays API 1)

Generic services and slots; the core never learns who uses them.

- `ProjectContext.folder` / `ProjectInfo.folder`: `mainRoot`, `name`, `linked`. Old helpers ignore it.
- `projectChanged(reason)` gets `"folder"` and `"branch"`: data must reload, UI state (tab, scroll, filters)
  may stay. `reset()` stays for a project switch only.
- Branch and folder services, like the existing `checkUpdates` and `applyUpdate`: `branches()`, `folders()`,
  `switchBranch(name)` (same checks and stash question as the picker), `goToFolder(path)`. The Git addon's
  "Check out PR" uses `switchBranch`.
- Contribution slot for picker rows: an addon may add menu entries to branch and folder rows (like "Compare
  with develop" or "Open its pull request"). The core shows what enabled addons return and knows no ids.
- `docs/addons.md`: per-project data is keyed by `folder.mainRoot` when it's about the person or team, by
  `root` when it's about the checkout.

## Git addon

- Drops its branch drop-down, branch creation, renaming, deletion and the deleted-branches list (they move to
  the core). The header shows the branch as plain text.
- "Check out PR" calls `switchBranch`.
- Stashes tab: show which branch each stash came from (Git's message has it); filter to this branch by default,
  with "Show all".
- Locks: "in use" also counts uncommitted changes in every folder; releasing a lock whose file is changed in
  another folder warns and names it.
- Restore-point labels move to `<git-common-dir>/ue-dev-hub/` (they describe shared refs); `step-running.json`,
  `rebase-todo`, `discarding/` and `detached-from` stay per folder.
- On a `"folder"` or `"branch"` change, keep the tab and view.

## Onboarding

Key finished/skipped state by `folder.mainRoot` (fall back to `root` on hubs without the field).

## Webviews

Nothing required. On a `"folder"` change, reload pages only if the settings changed.

## Phase 3 as built

- Backend: `vcs/git_branches.rs` (folders, branches with ahead/behind from one `for-each-ref`, switch with a
  named stash, new branch here or in a new folder, remove folder, delete branch with the server checks and
  restore points under `refs/ue-dev-hub/deleted/`). `Project::main_root`; prefs, the last folder opened and
  the local config are keyed by or fall back to the main folder. Tauri commands: `branch_picker`,
  `go_to_folder`, `switch_branch`, `create_branch`, `open_in_new_folder`, `remove_folder`, `delete_check`,
  `delete_branch`.
- UI: `src/branches.ts`, the control under the project name, its drop-down and `Ctrl+K`, and the dialogs
  from the prototype. Going to a folder or switching a branch keeps the screen.
- `mockups/fake-backend.html` runs the real frontend in a browser against a stand-in backend, to try the UI
  without building the app.
- Left for later: checks still all re-run after going to another folder (the per-engine/per-folder split);
  the branch code still exists in the Git addon until phase 5; no "restore a deleted branch" list in the
  core yet; launch and terminal from a row are phase 4.

## Phase 5 as built

- Core: rename branch, rename folder, the deleted-branch list and Bring back
  (`refs/ue-dev-hub/deleted/<when>/<branch>`, newest 50 kept; older layouts still read). Branch
  kinds are `[project] branch_prefixes` in ue-dev-hub.toml (none shown when unset); the name
  dialog checks names like Git does. Switch and new folder run as cancellable steps: a cancel
  during the download changes nothing, a folder made halfway is removed. `proc::stream` splits
  on a lone carriage return too, so Git's progress arrives line by line.
- Addon API (still API 1, additive): `ProjectInfo.folder`, `projectChanged(reason)` with
  "project", "settings", "folder", "branch", `hub.app.branches()`, `switchBranch(name)`,
  `goToFolder(root)`, and `AddonUi.branchMenu(row)` for entries in the list's row menus.
- Git addon 1.6.0: no branch drop-down, branch dialogs or deleted-branches list; the helper lost
  `branches`, `deletedBranches`, `deleteBranch`, `restoreBranch`, `renameBranch`, `createBranch`,
  `switchBranch` and `prCheckout`. "Check out" on a pull request uses `switchBranch`. The list
  shows "Open pull request #N" on branches with one. Pull requests show the author's picture.
  It reloads on "folder" and "branch" and keeps its tab.
- Lost on the way: renaming no longer carries the Git page's restore points to the new name; the
  bulk "Delete branches" list with merged/gone suggestions is gone (rows show "gone from server").
- Not done from the plan: stash filter per branch, locks across folders, shared restore-point
  labels.

## Phases

1. **Done:** worktree bug fixes in the hub and the Git addon (table above).
2. **Version-control layer** in the core, no behaviour change.
3. **Folders and the picker:** discovery, `(project, folder)` selection, prefs by main folder, local config
   fallback, fast switching that keeps the screen, the picker with every action above, the branch code moved
   from the addon into the core.
4. **History and folder extras:** the History screen and the picker's peek, launch from a row, the
   running-editor notice, builds in the main folder.
5. **Addon API and the Git addon:** folder fields, `projectChanged` reasons, branch and folder services, the
   row contribution slot; the Git addon drops its branch UI, and gets the stash filter, locks across folders and
   shared restore-point labels.
6. **Onboarding and Webviews** follow-ups.

## Decisions (2026-12-03)

1. The hub creates and removes folders (worktrees).
2. Packaged builds go to the main folder's builds folder, one list.
3. Update & Launch is the same in every folder.
4. Of the three overviews prototyped in `mockups/worktrees.html`, the sidebar picker won and grew into one
   picker for branches and folders (`mockups/branches.html`).
5. Prefs are shared across all folders of a project.
6. On screen the word is "folder"; clicking a branch that isn't open switches this folder; new folders go next
   to the project (`<repo>-Worktrees/<name>`, decided 2026-12-04).
7. Stashing before a switch asks for a name, with the current branch's name filled in.
8. New folders copy nothing.
9. The core and the Git addon never know each other. Branch and folder handling is the core's; the addon is
   the optional workbench and uses only generic services and slots.
10. The core gets a read-only history, never commits, and reaches Git through one interface so another
    version control system can be added later.
11. (2026-12-04) Phase 5 comes before phase 4: all branch and folder handling lives in the core,
    including renaming. Branch kinds move to `[project] branch_prefixes`.
