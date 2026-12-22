// What a UE Dev Hub addon's page can use: API version 1.
//
// An addon's ui/index.js is an ES module whose default export is `activate`. The hub calls it
// once each time the addon is turned on, with a `Hub` made for that addon, and shows the pages
// it returns under the ids the addon.toml lists. `deactivate` runs when it's turned off again. Everything here stays compatible within version 1;
// a breaking change makes it version 2, and the hub then refuses addons made for 1.
//
// See docs/addons.md in the hub repository.

export interface AddonPage {
  /**
   * Builds the page: a `<main class="main">` element, like the hub's own screens. Called on
   * every repaint. Focus comes back only to fields with an `aria-label`, `placeholder` or `name`,
   * and scroll positions only to elements with `data-keep-scroll="<key>"`.
   */
  render(): HTMLElement;
  /** The page was opened. */
  enter?(): void;
  /** Another project was opened: forget everything about the previous one. */
  reset?(): void;
}

export interface AddonSettings {
  /**
   * Builds the addon's settings, shown in a dialog from the cog next to the addon in
   * Settings > Addons. Call `redraw` after a change to build them again, and `close` to close the dialog, like
   * before opening a dialog of your own.
   */
  render(redraw: () => void, close: () => void): HTMLElement;
}

export interface AddonSettingsCard {
  /** The card's heading, like "Onboarding". */
  title: string;
  /** Builds the card's content. Call `redraw` after a change to build it again. */
  render(redraw: () => void): HTMLElement;
}

export interface AddonUi {
  /**
   * The pages, by id. Pages added with `hub.app.setPages` are looked up here too, so an addon
   * that adds pages later adds them to this same object.
   */
  pages: Record<string, AddonPage>;
  /** The addon's own settings. Without it, the addon gets no cog. */
  settings?: AddonSettings;
  /**
   * A card on the hub's Settings page, for things everyone may want to find there, like running
   * a flow again.
   */
  settingsCard?: AddonSettingsCard;
  /**
   * The addon was turned off, updated or removed: stop timers, remove listeners. If it's turned on
   * again, `activate` runs again, in the same module (its top-level state stays).
   */
  deactivate?(): void;
  /**
   * Something about the open project changed. `reason` says what (older hubs pass none):
   * - "project": another project was opened (pages' `reset` ran first);
   * - "settings": its ue-dev-hub.toml was read again: read `hub.app.settings()` again;
   * - "folder": the hub went to another folder (copy) of the same project;
   * - "branch": this folder's branch changed, or a branch was made, renamed or deleted.
   * On "folder" and "branch", load the project's data again but keep what the person was
   * looking at (tab, filters, scroll).
   */
  projectChanged?(reason?: ProjectChange): void;
  /**
   * The person asked the hub to look for new changes on the server, with the Refresh in its title
   * bar, and the hub has: look again at what this addon shows from the server, like file locks.
   * The Refresh shows as busy until the promise settles. Older hubs don't call it (see
   * `hub.app.lastLookedForChanges`).
   */
  lookForChanges?(): void | Promise<void>;
  /**
   * Entries this addon adds to the right-click menu of a row in the hub's branch and folder
   * list, like "Open its pull request". Called each time such a menu opens: keep it quick.
   */
  branchMenu?(row: BranchMenuRow): MenuEntry[];
}

export type ProjectChange = "project" | "settings" | "folder" | "branch";

/** A row of the hub's branch and folder list whose menu is opening. */
export interface BranchMenuRow {
  /** "folder": a copy of the project on disk; "branch": a branch not open in any folder. */
  kind: "folder" | "branch";
  /** The branch, or null for a folder on no branch (a single commit). */
  branch: string | null;
  /** The folder's project root, for a folder row. */
  folder: string | null;
  /** The branch exists on this computer, and on the server. */
  local: boolean;
  onServer: boolean;
}

export type Activate = (hub: Hub) => AddonUi;

export interface CallOptions {
  /**
   * Run as a step, named like "Pushing": the call may change the project, so it never runs
   * alongside a job, Update & Launch or another step, and its log lines go to `onLog`.
   */
  step?: string;
}

export interface Hub {
  readonly version: 1;
  /** This addon's id. */
  readonly id: string;
  /** Calls the addon's helper program. Rejects with the helper's error message. */
  call<T>(method: string, params?: Record<string, unknown>, options?: CallOptions): Promise<T>;
  /**
   * Listens to the log lines of this addon's steps ("info" for what happens, "detail" for raw
   * tool output), so the page can show them. Returns a function that stops listening.
   */
  onLog(fn: (level: "info" | "detail", text: string) => void): () => void;
  ui: {
    /** Makes an element: attributes (on* are event listeners) and children. False, null and undefined children are left out. */
    h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Record<string, unknown>, ...children: unknown[]): HTMLElementTagNameMap[K];
    /** One of the hub's icons, or one registered with `registerIcon`. */
    icon(name: string, size?: number, extra?: string): SVGSVGElement;
    /** Adds an icon: the inside of a 24×24 stroked SVG. Built-in names can't be replaced. */
    registerIcon(name: string, svg: string): void;
    /**
     * A short message at the bottom of the window. Errors stay until closed. An error's text may
     * carry details after the character U+001F (a tool's own output, like the SDK's
     * `cmd::with_details` makes): the hub shows only the part before and copies the rest with
     * "Copy details". `options.details` gives them separately; `options.action` adds a button
     * that fixes the problem. Older hubs ignore `options` and show the whole text.
     */
    toast(text: string, kind?: "ok" | "error", options?: { details?: string; action?: { label: string; run: () => void } }): void;
    /**
     * Shows a dialog. `build` gets a close function; the promise resolves with what it's given, or
     * `onDismiss` when Escape or a click on the dimmed background closes it. With
     * `dismissible: false` neither closes it, so only the dialog's own buttons can. Older hubs
     * ignore `options`.
     */
    modal<T>(build: (close: (value: T) => void) => HTMLElement, onDismiss: T, options?: { dismissible?: boolean }): Promise<T>;
    /** A dialog is open, the hub's or an addon's, like a question at startup. */
    dialogOpen(): boolean;
    confirmDialog(title: string, message: string, ok: string, danger?: boolean): Promise<boolean>;
    errorText(e: unknown): string;
    plural(n: number, one: string, many?: string): string;
    /**
     * Shows the hub's right-click menu with these entries where the mouse is. Call it from a
     * `contextmenu` listener; it stops the event. Elsewhere the hub shows no menu, except in
     * text fields and over selected text.
     */
    contextMenu(event: MouseEvent, entries: MenuEntry[]): void;
  };
  /**
   * Small values this addon keeps on this computer, like its settings.
   */
  storage: {
    /** The value saved under `key`, or null. */
    get<T>(key: string): T | null;
    /** Saves a value that JSON can hold. `null` forgets it. */
    set(key: string, value: unknown): void;
  };
  /**
   * Web pages shown inside the hub, in place of an element on the addon's page. Each `key` is
   * one page that stays loaded while the person looks at other pages, until `close`. Pages are
   * https only (or http on this computer). Links to other sites, and to sites not in `allow`,
   * open in the person's browser; downloads go to their Downloads folder. A page can't call the
   * hub, except to show notifications while it's on its own site. All pages share one set of cookies, so a login in one counts in the others. A slot can
   * also be in a dialog (`ui.modal`); it then shows above the page under it. Call
   * `app.rerender()` after changing what's in a dialog, so the page is placed again.
   */
  web: {
    /**
     * The element where the page goes; it shows the page wherever it's laid out. Give it room
     * with CSS (like `flex: 1` in a `<main class="main web-page">`). `allow`: other hosts the
     * page may go to without leaving the hub, like its login server; `*.example.com` allows
     * every subdomain. `hidden`: the page loads but doesn't show, e.g. to check with
     * `onNavigate` where it lands before showing it. Draw the slot again without it to show it.
     */
    slot(key: string, url: string, options?: { allow?: string[]; hidden?: boolean }): HTMLElement;
    /**
     * Signs out of every web page in the hub, of all addons: deletes the sites' cookies and
     * closes the pages, so they load fresh. The hub's own settings stay.
     */
    signOutAll(): Promise<void>;
    /**
     * Loads a page out of sight, so it's ready, and can show notifications, before anyone opens
     * it. Its slot shows it later, without loading it again. A page that's already open stays as
     * it is.
     */
    preload(key: string, url: string, options?: { allow?: string[] }): Promise<void>;
    back(key: string): Promise<void>;
    forward(key: string): Promise<void>;
    /** Loads the page again, and tries again if it couldn't be opened. */
    reload(key: string): Promise<void>;
    /** Goes to `url`, like the page's start address. */
    home(key: string, url: string): Promise<void>;
    /** Opens the address the page is at in the person's browser. */
    openInBrowser(key: string): Promise<void>;
    /** Closes one page, or all of this addon's. They also close when the addon is turned off. */
    close(key?: string): Promise<void>;
    /**
     * Calls `fn` with the address each time the page finishes loading one, redirects included
     * once they land. Web apps can also move without a load: check `url` for those. Returns a
     * function that stops listening; closing the page stops it too.
     */
    onNavigate(key: string, fn: (url: string) => void): () => void;
    /**
     * Takes the links on the page's own sites (and `allow`) that ask for a new window, like a
     * middle-click, Ctrl+click or `target="_blank"`: `fn` gets the address and the page stays
     * where it is, e.g. to open it in a tab of your own (a page with another key). Without a
     * taker they open in place. Links to other sites still open in the browser. Stays until the
     * returned function is called or the addon is turned off, also while the page is closed.
     * Older hubs don't have it.
     */
    onNewWindow?(key: string, fn: (url: string) => void): () => void;
    /**
     * Calls `fn` with the page's title now, when it has one, and each time it changes. Stays
     * until the returned function is called or the addon is turned off, also while the page is
     * closed. Older hubs don't have it.
     */
    onTitle?(key: string, fn: (title: string) => void): () => void;
    /** The address the page is at now, or null when it isn't open. */
    url(key: string): Promise<string | null>;
  };
  /**
   * Opening links. Links the hub or an addon opens (with `app.openUrl`) go to the first handler
   * whose `matches` says yes, and otherwise to the person's browser.
   */
  links: {
    /**
     * Adds a handler, for links this addon can open itself, like in one of its web pages. Returns
     * a function that removes it; it also goes when the addon is turned off. If `open` throws or
     * rejects, the link opens in the browser.
     */
    register(handler: LinkHandler): () => void;
    /**
     * Takes this addon's own `uedevhub://addon/<id>/<path>?<params>` links, which open the hub
     * from a browser or a chat. `path` is what follows the id, without leading or trailing
     * slashes. Return false for a path you don't know. A link no route takes opens the addon's
     * first page. Links come from anyone who can post one: only show things, never start work.
     * Returns a function that removes the route; it also goes when the addon is turned off.
     */
    route(route: (path: string, params: URLSearchParams) => boolean | void): () => void;
  };
  avatars: {
    /** Loads GitHub avatars for these emails, then repaints. */
    loadAvatars(emails: string[]): Promise<void>;
    /** An avatar picture, or initials until it has loaded. */
    avatar(name: string, email: string): HTMLElement;
  };
  app: {
    /** A job, Update & Launch or an addon step (this addon's own too) is running. */
    busy(): boolean;
    /** What's running, for "X is running" messages. */
    busyLabel(): string;
    /** Repaints the window, at most once per frame. */
    rerender(): void;
    /** The open project. */
    project(): ProjectInfo | null;
    /** Tells the hub the project's branch changed, so the sidebar shows it. */
    setBranch(branch: string): void;
    /** This addon's page that's open, or null. */
    activePage(): string | null;
    /** Opens one of this addon's pages. */
    go(page: string): void;
    /**
     * Covers this addon's pages with `el` (not the sidebar), like while a step runs, until
     * `cover(null)`. The same element stays across repaints, so change its content instead of
     * passing a new one. It only shows while one of this addon's pages is open.
     */
    cover(el: HTMLElement | null): void;
    /**
     * This addon's settings for the open project: the `[addons.<id>]` table of ue-dev-hub.toml,
     * or null.
     */
    settings<T>(): T | null;
    /**
     * Adds sidebar pages besides the ones in addon.toml, replacing the ones added before. Put
     * each page in the `pages` object `activate` returned. Throws for a bad or taken id.
     */
    setPages(pages: { id: string; label: string; icon?: string }[]): void;
    /**
     * The sidebar entries a person can hide, in order: built-in screens ("launch", "package",
     * "builds", "test", "report", "tools") and addon pages ("addon:<id>:<page>"). Setup and
     * Settings always show and aren't listed.
     */
    sidebarItems(): { screen: string; label: string; hidden: boolean }[];
    /**
     * Hides these sidebar entries for this person and project, and shows all others. They can
     * change it later in Settings > Home screen > Sidebar.
     */
    setHidden(screens: string[]): Promise<void>;
    revealPath(path: string): Promise<void>;
    /**
     * Opens a web page (http or https): with a link handler that wants it (see `links`), otherwise
     * in the person's browser.
     */
    openUrl(url: string): Promise<void>;
    /**
     * When the hub last looked for new changes on the server (ms since the epoch), or null before
     * it has. A hub with this has a Refresh in its title bar and calls `lookForChanges`, so an
     * addon needs no Refresh button of its own; older hubs don't have it.
     */
    lastLookedForChanges?(): number | null;
    /**
     * Whether Unreal Editor has the project open, as the hub last saw it (it looks every few
     * seconds). A hub with this shows it in its title bar, so an addon needs no notice of its own;
     * older hubs don't have it.
     */
    editorOpen?(): boolean;
    /** The hub's update check for the current branch. */
    checkUpdates(): Promise<UpdateInfo>;
    /** The project's branches and folders, as the hub's branch list shows them. */
    branches(): Promise<BranchList>;
    /**
     * Switches the open folder to `name` (a branch here or only on the server) the way the hub's
     * branch list does: it refuses while Unreal Editor runs from the folder, and asks what to do
     * with uncommitted changes. Resolves with whether it switched. Then `projectChanged("branch")`
     * runs.
     */
    switchBranch(name: string): Promise<boolean>;
    /** Opens another folder (copy) of the project in the hub, by its project root. */
    goToFolder(root: string): Promise<boolean>;
  };
}

export interface BranchList {
  baseBranch: string;
  /** Every folder with the project in it, the main one first. */
  folders: { root: string; name: string; branch: string | null; main: boolean; here: boolean }[];
  /** Branches here and on the server, newest first. */
  branches: { name: string; local: boolean; onServer: boolean; ahead: number; behind: number; time: number; subject: string }[];
}

/** An entry of a right-click menu, or a line between groups of entries. */
export type MenuEntry = { label: string; onClick: () => void; disabled?: boolean; /** Shown in red, for entries that delete or discard. */ danger?: boolean } | "separator";

export interface LinkHandler {
  /** Whether this handler opens `url` (http or https). Called for every link: keep it quick. */
  matches(url: string): boolean;
  open(url: string): void | Promise<void>;
}

export interface ProjectInfo {
  root: string;
  name: string;
  displayName: string;
  branch: string | null;
  baseBranch: string;
  /**
   * Which copy of the project this is. Key data about the person or team by `mainRoot`, so it
   * follows them into every folder; key data about this checkout by `root`. Older hubs leave it
   * out.
   */
  folder?: { mainRoot: string; main: boolean; name: string };
}

export interface Commit {
  hash: string;
  author: string;
  email: string;
  /** Like "3 hours ago". */
  when: string;
  subject: string;
}

export interface UpdateInfo {
  branch: string;
  defaultBranch: string;
  onDefaultBranch: boolean;
  /** Commits from the team that an update brings in. */
  commits: Commit[];
  /** Your commits that aren't on the base branch. */
  myCommits: number;
  hasLocalChanges: boolean;
  canPush: boolean;
  conflictingFiles: string[];
  editorRunning: boolean;
  serverHasMore: number;
  repoBusy: string | null;
  strategy: "merge" | "rebase";
  pushPolicy: "ask" | "always" | "never";
  blockedReason: string | null;
  /** The commit of your branch on the server when this was checked. From hub 0.2.5. */
  serverSha?: string | null;
  /** Set when the branch was rebased outside the hub, here or on the server. From hub 0.2.5. */
  otherVersion?: OtherVersion | null;
}

/** Your branch exists in two versions, because it was rebased here or on the server. Lists are newest first. */
export interface OtherVersion {
  newer: "here" | "server";
  /** Who made the newer version. Empty when that isn't known. */
  by: string;
  byYou: boolean;
  /** Commits both have. `changed`: their contents differ between the two. */
  shared: (Commit & { changed: boolean })[];
  /** Commits only the server has. When the version here is newer, replacing the server's would lose them. */
  serverOnly: Commit[];
  /** Commits only this computer has that were never pushed. Only when the server's is newer. */
  hereOnly: Commit[];
  /** Commits of the older version that were taken out of the newer one, or squashed there. */
  leftOut: Commit[];
  /** Why this computer can't move to the server's version right now. */
  blockedReason: string | null;
}

export interface UpdateResult {
  backup: string;
  pushed: boolean;
  commits: number;
  warnings: string[];
}
