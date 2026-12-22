// Types and calls shared with the Rust side.
import { invoke } from "@tauri-apps/api/core";

export type AfterLaunch = "keep" | "minimize" | "close";

export interface Link {
  label: string;
  url: string;
  icon?: string | null;
}

export interface ProjectInfo {
  root: string;
  /** Which copy of the project this is: the main folder or another (a Git worktree). */
  folder: { mainRoot: string; main: boolean; name: string };
  name: string;
  displayName: string;
  engineVersion: string;
  branch: string | null;
  baseBranch: string;
  hasConfig: boolean;
  color: string | null;
  /** `project.image` as a data: URL, shown instead of the letter tile. */
  image: string | null;
  links: Link[];
  tools: string[];
  defaultWidgets: string[];
  /** The team's sidebar order from ue-dev-hub.toml, used while `Prefs.sidebar` is null. */
  sidebarOrder: string[] | null;
  checklistUrl: string | null;
  issueUrl: string | null;
  launchArgs: string;
  /** The team's launch parameter presets from ue-dev-hub.toml. */
  launchPresets: { label: string; args: string; note: string | null; group: string | null }[];
  mainLevelSuffix: string;
  lightingQuality: string;
  wwiseVersion: string | null;
  soundbanks: boolean;
  zip: boolean;
  hasDependencies: boolean;
  uploadConfigured: boolean;
  uploadAfterPackaging: boolean;
  /** `upload.build_info`: builds get a `<build>.json`, with an optional note for the team. */
  buildInfo: boolean;
  /** Each addon's settings from `[addons.<id>]` in ue-dev-hub.toml. */
  addonSettings: Record<string, unknown>;
}

export interface NextcloudStatus {
  configured: boolean;
  url: string | null;
  folder: string | null;
  loginName: string | null;
  cloudflareAccess: boolean | null;
  cloudflaredInstalled: boolean;
  webFolderUrl: string | null;
}

export interface ProjectEntry {
  root: string;
  displayName: string;
  color: string | null;
  /** `project.image` as a data: URL. */
  image: string | null;
  branch: string | null;
  engineVersion: string | null;
  missing: boolean;
  selected: boolean;
}

export type BuildSort = "newest" | "oldest" | "downloaded" | "played";

export interface Prefs {
  widgets: string[] | null;
  ide: string | null;
  terminal: string | null;
  recentMaps: string[];
  lastBuildType: string | null;
  /** Launch parameters for Play on the Builds page. */
  buildArgs: string;
  /** How the Builds page sorts; newest build first when null. */
  buildSort: BuildSort | null;
  /** Addons turned on (true) or off (false) by hand for this project, by id. */
  addons: Record<string, boolean>;
  /** Sidebar entries this person hid, by screen id. */
  hidden: string[];
  /** Sidebar order: screen ids and separators ("sep" or "sep:Heading"). The team's order from ue-dev-hub.toml, else the built-in one, when null. */
  sidebar: string[] | null;
}

export type Action =
  | { kind: "openUrl"; url: string }
  | { kind: "browseEngine" }
  | { kind: "createConfig" }
  | { kind: "openConfig" }
  | { kind: "useGitHooks"; yes: boolean };
export type Fix = { label: string } & Action;

export interface Check {
  id: string;
  title: string;
  status: "ok" | "warning" | "error" | "optional";
  detail: string;
  fixes: Fix[];
}

export interface Commit {
  hash: string;
  author: string;
  email: string;
  /** How long ago, like "3 hours ago". */
  when: string;
  subject: string;
}

export interface UpdateInfo {
  branch: string;
  defaultBranch: string;
  onDefaultBranch: boolean;
  /** The base branch is checked out in another worktree, so the update brings in the server's copy. */
  baseFromServer: boolean;
  commits: Commit[];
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
  /** The commit of your branch on the server when this was checked. */
  serverSha: string | null;
  otherVersion: OtherVersion | null;
}

/** Your branch exists in two versions, because it was rebased here or on the server. Lists are newest first. */
export interface OtherVersion {
  newer: "here" | "server";
  /** Who made the newer version. Empty when that isn't known. */
  by: string;
  byYou: boolean;
  /** Commits both have. `changed`: their contents differ between the two. */
  shared: (Commit & { changed: boolean })[];
  serverOnly: Commit[];
  /** Never pushed. Only when the server's version is newer. */
  hereOnly: Commit[];
  /** Taken out of the newer version, or squashed there. */
  leftOut: Commit[];
  blockedReason: string | null;
}

export interface UpdateResult {
  backup: string;
  pushed: boolean;
  commits: number;
  warnings: string[];
}

export interface AddonPageInfo {
  id: string;
  label: string;
  icon: string;
}

export interface AddonInfo {
  id: string;
  name: string;
  description: string;
  version: string;
  source: "official" | "disk";
  /** On for the current project and usable by this hub. */
  enabled: boolean;
  /** Turned on or off by hand instead of following the project. */
  chosen: boolean;
  projectDefault: boolean;
  pages: AddonPageInfo[];
  hasStyle: boolean;
  problem: string | null;
}

export interface AddonsState {
  installed: AddonInfo[];
  platform: string;
}

export interface AvailableAddon {
  id: string;
  name: string;
  description: string;
  version: string;
  installed: string | null;
  update: boolean;
  problem: string | null;
}

export interface AddonManifest {
  id: string;
  name: string;
  version: string;
}

export interface DefaultsOffer {
  /** Official addons the project uses that aren't installed yet. */
  offer: { id: string; name: string; description: string }[];
  /** [id, why] for addons the project lists that can't be installed. */
  missing: [string, string][];
}

export interface DefaultsResult {
  installed: string[];
  /** [id, why] for addons the project lists that couldn't be installed. */
  missing: [string, string][];
}

export interface AutoUpdateResult {
  updated: { id: string; name: string; version: string }[];
  /** [id, why] for updates that didn't go in; they're tried again next time. */
  failed: [string, string][];
  /** Ids with an update that were skipped. */
  waiting: string[];
}

export interface BuildResult {
  ok: boolean;
  skipped: boolean;
  errors: string[];
  hint: string | null;
  logPath: string | null;
}

export interface Progress {
  percent: number | null;
  label: string;
}

export interface HomeStatus {
  branch: string;
  baseBranch: string;
  onBaseBranch: boolean;
  ahead: number;
  incoming: Commit[];
  incomingTotal: number;
  server: "upToDate" | "ahead" | "behind" | "diverged" | "notOnServer";
  /** Of `mine`, the short hashes of the ones the server doesn't have yet. */
  unpushed: string[];
  /** Commits here the server doesn't have, and commits there you don't. */
  unpushedTotal: number;
  serverOnly: number;
  /** When one of the two is a rebased version of the other: which has the newer one. */
  newer: "here" | "server" | null;
  unsavedFiles: number;
  /** The uncommitted files, at most 200. `kind`: M, A, D, R, or U (new). */
  changed: { kind: "M" | "A" | "D" | "R" | "U"; path: string }[];
  /** Your newest commits on this branch that aren't on the base branch, at most 30. */
  mine: Commit[];
  lastCompile: string | null;
  lastCompileFailed: boolean | null;
  editorRunning: boolean;
  fetchError: string | null;
}

export interface MapStatus {
  name: string;
  package: string;
  kind: "unchanged" | "changed" | "never" | "missing";
  status: string;
  changedFiles: string[];
}

export interface BuildEntry {
  name: string;
  path: string;
  modified: number;
  zip: string | null;
  exe: string | null;
  forPlayers: boolean;
  /** "Development", "Test" or "Shipping", when the game's files say which. */
  buildType: string | null;
  /** The note in the build's `<build>.json`. */
  note: string | null;
  /** From `<build>.json`: what it was made from, and when (RFC 3339). */
  branch: string | null;
  commit: string | null;
  createdAt: string | null;
  /** When it was downloaded from Nextcloud (seconds since the epoch), for builds that were. */
  downloadedAt: number | null;
  /** When Play last started it. */
  playedAt: number | null;
  /** When its folder was made here: unpacked or packaged. */
  folderCreated: number | null;
  /** When the game in it was last written; unzipping keeps file times. */
  exeModified: number | null;
}

/** A build's `<build>.json`, as uploaded next to its zip. */
export interface BuildInfoFile {
  build: string;
  configuration?: string | null;
  forPlayers: boolean;
  branch?: string | null;
  commit?: string | null;
  createdAt?: string | null;
  note?: string | null;
}

/** A build zip in the team's Nextcloud folder. */
export interface RemoteBuild {
  name: string;
  size: number;
  /** Seconds since the epoch. */
  modified: number;
  /** The zip under the person's Nextcloud files. */
  remotePath: string;
  webUrl: string;
  info: BuildInfoFile | null;
}

export interface DownloadSnapshot {
  name: string;
  /** Bytes; 0 until known. */
  size: number;
  got: number;
  phase: "download" | "unpack" | "failed";
  /** Bytes per second. */
  speed: number | null;
  /** 0-100 while unpacking, when the unzip tool says. */
  unpacked: number | null;
  error: string | null;
}

export interface BuildsInfo {
  builds: BuildEntry[];
  buildsDir: string;
}

export interface PackageInfo {
  maps: MapStatus[];
  qualities: string[];
  wwiseFound: boolean;
  /** Why soundbanks can't be generated on this platform at all (Linux). */
  wwiseUnsupported: string | null;
  editorRunning: boolean;
  buildsDir: string;
  /** The builds folder is one this person picked, not the project's. */
  buildsDirCustom: boolean;
  /** What build folder names end in, like "Win64". */
  buildPlatform: string;
  /** "Development", "Test" and "Shipping". */
  buildTypes: string[];
  /** Test builds need an engine built from source. */
  sourceBuild: boolean;
  /** The configuration last packaged for internal testing. */
  lastBuildType: string | null;
  /** The project's `package.commandlets`, ticked as this person last left them. */
  commandlets: PackageCommandlet[];
}

/** An editor commandlet that runs before the cook, from `package.commandlets`. */
export interface PackageCommandlet {
  /** What goes after `-run=`. */
  run: string;
  label: string;
  on: boolean;
  /** Whether it gets the maps in the build. */
  maps: boolean;
}

export interface MapInfo {
  name: string;
  package: string;
}

export interface TestMapInfo {
  maps: MapInfo[];
  recent: string[];
  sourceBuild: boolean;
  engineLabel: string;
  runs: TestRun[];
  lastBuildType: string | null;
  qualities: string[];
  editorRunning: boolean;
  /** The project's `package.commandlets`, ticked as this person last left them here. */
  commandlets: PackageCommandlet[];
}

export interface Attachment {
  path: string;
  exists: boolean;
  modified: string | null;
  failed: boolean | null;
}

export interface ReportContext {
  branch: string;
  commit: string;
  commitSubject: string;
  commitUrl: string | null;
  engineLog: Attachment;
  buildLog: Attachment;
  hubLog: Attachment;
  reporter: string;
  hasWebhook: boolean;
  maxUploadMb: number;
}

export interface ReportInput {
  title: string;
  steps: string;
  happened: string;
  expected: string;
  includeCommit: boolean;
  setup: string;
  logs: string[];
  media: string[];
}

export interface Sent {
  skipped: string[];
  trimmed: string[];
}

export interface AppChoice {
  id: string;
  name: string;
}

export interface StoredFiles {
  total: number;
  /** Old versions among them, which freeing up space would delete. */
  old: number;
}

export interface ToolsInfo {
  terminals: AppChoice[];
  ides: AppChoice[];
  terminal: string | null;
  ide: string | null;
  dependencies: { name: string; upToDate: boolean }[];
  changedMaps: number;
  wwiseFound: boolean;
  wwiseUnsupported: string | null;
}

export interface Step {
  title: string;
  note: string;
  state: "pending" | "running" | "done" | "failed" | "skipped";
  startedMs: number | null;
  endedMs: number | null;
}

export interface JobSnapshot {
  id: number;
  kind: string;
  title: string;
  subtitle: string;
  started: string;
  startedMs: number;
  endedMs: number | null;
  steps: Step[];
  progress: Progress | null;
  finished: boolean;
  ok: boolean;
  cancelled: boolean;
  message: string | null;
  outputPath: string | null;
  logPath: string | null;
  errors: string[];
}

export interface JobState {
  snapshot: JobSnapshot;
  lines: [string, string][];
}

export interface HubInfo {
  version: string;
  installed: boolean;
  /** Installed with a Linux package: updates come from the package manager. */
  packageManaged: boolean;
  offerInstall: boolean;
  platform: Platform;
  /** The addon API version this hub implements. */
  addonApi: number;
}

export type Platform = "windows" | "linux";

export interface PackageOptions {
  forPlayers: boolean;
  bakeMaps: string[];
  quality: string;
  soundbanks: boolean;
  zip: boolean;
  upload: boolean;
  /** "Development", "Test" or "Shipping". Builds for players are always Shipping. */
  buildType: string;
  /** A note for the team, kept in the build's `<build>.json` when the project has build info on. */
  note: string | null;
  /** The `package.commandlets` to run, by name. */
  commandlets: string[];
}

export interface TestRun {
  id: string;
  name: string;
  map: string;
  buildType: string;
  bakeQuality: string | null;
  launchArgs: string;
  createdMs: number;
  commit: string;
  branch: string;
  size: number;
}

export interface TestMapOptions {
  map: string;
  buildType: string;
  name: string;
  bakeQuality: string | null;
  launchArgs: string;
  /** The `package.commandlets` to run on this map before cooking, by name. */
  commandlets: string[];
}

/// An addon install refused because a newer version is installed. Installing again with
/// `downgrade` replaces it anyway.
export class NewerAddonInstalled extends Error {
  constructor(
    message: string,
    readonly installed: string,
  ) {
    super(message);
  }
}

/// Addon installs fail with `{ kind, message, installed? }`; this turns that into an Error.
async function installAddon(cmd: string, args: Record<string, unknown>): Promise<AddonManifest> {
  try {
    return await invoke<AddonManifest>(cmd, args);
  } catch (e) {
    if (e && typeof e === "object" && "message" in e) {
      const err = e as { kind?: string; message: string; installed?: string };
      throw err.kind === "newerInstalled" && err.installed ? new NewerAddonInstalled(err.message, err.installed) : new Error(err.message);
    }
    throw e;
  }
}

/** A copy of the project on disk with a branch open in it (a Git worktree). */
export interface PickerFolder {
  /** Where the project is in it. */
  root: string;
  top: string;
  /** Null on a detached commit. */
  branch: string | null;
  commit: string;
  main: boolean;
  name: string;
  /** The one the hub has open. */
  here: boolean;
  claude: boolean;
  changed: number;
  compiled: boolean;
  editor: boolean;
  /** The engine version its files ask for, uncommitted changes included. Key into `Picker.engines`. */
  engine: string | null;
}

export interface BranchRow {
  name: string;
  local: boolean;
  onServer: boolean;
  ahead: number;
  behind: number;
  /** Seconds since the epoch. */
  time: number;
  subject: string;
  /** It was on the server and isn't anymore, usually because it was merged there. */
  gone: boolean;
  /** Everything in it is on the base branch: deleting it loses nothing. */
  merged: boolean;
  /** It never had commits of its own: it points at a commit the base branch was on. Also `merged`. */
  empty: boolean;
}

/** A deleted branch's kept copy. */
export interface DeletedBranch {
  id: string;
  name: string;
  /** When it was deleted, seconds since the epoch. */
  time: number;
  commit: string;
  subject: string;
}

export interface Picker {
  baseBranch: string;
  folders: PickerFolder[];
  branches: BranchRow[];
  /** The engine version each branch's newest commit asks for, by branch name. */
  branchEngines: Record<string, string>;
  /** Every version above: what to show ("5.8"; "src" for a source build that isn't here), and whether it's on this computer. */
  engines: Record<string, { label: string; installed: boolean }>;
  newFolderParent: string;
  deleted: DeletedBranch[];
  /** The types of branch the team picks from, like "feat", with when to use each. Empty: any name. */
  branchPrefixes: { name: string; about: string | null }[];
}

export interface DeleteCheck {
  local: boolean;
  onServer: boolean;
  unpushed: number;
  serverOnly: number;
  others: number;
  serverSha: string | null;
  folder: string | null;
}

export const api = {
  listProjects: () => invoke<ProjectEntry[]>("list_projects"),
  getProject: () => invoke<ProjectInfo | null>("get_project"),
  addProject: (path: string) => invoke<ProjectInfo>("add_project", { path }),
  selectProject: (path: string) => invoke<ProjectInfo>("select_project", { path }),
  removeProject: (path: string) => invoke<void>("remove_project", { path }),
  branchPicker: (fetch: boolean) => invoke<Picker>("branch_picker", { fetch }),
  goToFolder: (root: string) => invoke<ProjectInfo>("go_to_folder", { root }),
  switchBranch: (name: string, stash: string | null) => invoke<ProjectInfo>("switch_branch", { name, stash }),
  createBranch: (name: string, from: string, folder: string | null) => invoke<ProjectInfo>("create_branch", { name, from, folder }),
  openInNewFolder: (branch: string, folder: string) => invoke<ProjectInfo>("open_in_new_folder", { branch, folder }),
  removeFolder: (root: string, force: boolean) => invoke<ProjectInfo>("remove_folder", { root, force }),
  deleteCheck: (name: string) => invoke<DeleteCheck>("delete_check", { name }),
  deleteBranch: (name: string, server: boolean, allowLoss: boolean, expectServer: string | null, withFolder: boolean) =>
    invoke<void>("delete_branch", { name, server, allowLoss, expectServer, withFolder }),
  /** Resolves with whether the old name is still on the server. */
  renameBranch: (old: string, name: string) => invoke<boolean>("rename_branch", { old, new: name }),
  renameFolder: (root: string, name: string) => invoke<ProjectInfo>("rename_folder", { root, name }),
  /** Resolves with the name it came back under. */
  restoreBranch: (id: string) => invoke<string>("restore_branch", { id }),
  getPrefs: () => invoke<Prefs>("get_prefs"),
  setBuildSort: (sort: BuildSort) => invoke<void>("set_build_sort", { sort }),
  /** This person's own builds folder for the project; null goes back to the project's. */
  setBuildsDir: (path: string | null) => invoke<string>("set_builds_dir", { path }),
  setWidgets: (widgets: string[] | null) => invoke<void>("set_widgets", { widgets }),
  setHidden: (hidden: string[]) => invoke<void>("set_hidden", { hidden }),
  setSidebarOrder: (order: string[] | null) => invoke<void>("set_sidebar_order", { order }),
  getAutoLaunch: () => invoke<boolean>("get_auto_launch"),
  setAutoLaunch: (enabled: boolean) => invoke<void>("set_auto_launch", { enabled }),
  getAfterLaunch: () => invoke<AfterLaunch>("get_after_launch"),
  setAfterLaunch: (action: AfterLaunch) => invoke<void>("set_after_launch", { action }),
  editorStarted: () => invoke<void>("editor_started"),
  setAppChoice: (kind: "ide" | "terminal", id: string) => invoke<void>("set_app_choice", { kind, id }),

  runChecks: () => invoke<Check[]>("run_checks"),
  setEnginePath: (path: string) => invoke<void>("set_engine_path", { path }),
  createConfig: () => invoke<string>("create_config"),
  openConfig: () => invoke<void>("open_config"),

  homeStatus: (fetch: boolean) => invoke<HomeStatus>("home_status", { fetch }),
  avatars: (emails: string[]) => invoke<Record<string, string | null>>("avatars", { emails }),
  prepareRepo: () => invoke<void>("prepare_repo"),
  /** Uses the project's Git hooks folder, or stops using it. */
  setGitHooks: (yes: boolean) => invoke<void>("set_git_hooks", { yes }),
  /** `addon`: the addon that asks, so the check's lines stay out of Launch's log. */
  checkUpdates: (addon: string | null = null) => invoke<UpdateInfo>("check_updates", { addon }),
  /** `expected`: the server's commit the person was shown (`serverSha`). */
  takeServerVersion: (expected: string) => invoke<UpdateResult>("take_server_version", { expected }),
  applyUpdate: (push: boolean) => invoke<UpdateResult>("apply_update", { push }),
  addonsList: () => invoke<AddonsState>("addons_list"),
  addonsAvailable: (fresh: boolean) => invoke<AvailableAddon[]>("addons_available", { fresh }),
  addonSetEnabled: (id: string, enabled: boolean) => invoke<void>("addon_set_enabled", { id, enabled }),
  /** `downgrade` allows replacing a newer installed version; it's refused otherwise. */
  addonInstall: (id: string, downgrade = false) => installAddon("addon_install", { id, downgrade }),
  /** Updates the installed official addons that have a newer version, except those in `skip`. */
  addonsAutoUpdate: (skip: string[]) => invoke<AutoUpdateResult>("addons_auto_update", { skip }),
  addonInstallFromDisk: (path: string, downgrade = false) => installAddon("addon_install_from_disk", { path, downgrade }),
  addonUninstall: (id: string) => invoke<void>("addon_uninstall", { id }),
  addonDefaultOffers: () => invoke<DefaultsOffer>("addon_default_offers"),
  /** Installs the project's default addons the person said yes to, or remembers the no. */
  addonInstallDefaults: (ids: string[], install: boolean) => invoke<DefaultsResult>("addon_install_defaults", { ids, install }),
  addonCall: <T>(id: string, method: string, params: unknown, step: string | null) => invoke<T>("addon_call", { id, method, params, step }),
  buildProject: () => invoke<BuildResult>("build_project"),
  launchEditor: () => invoke<void>("launch_editor"),
  /** Whether an Unreal Editor has the open project open; one on another project doesn't count. */
  editorRunning: () => invoke<boolean>("editor_running"),
  /** Brings the open project's Unreal Editor to the front. Resolves with whether there was one. */
  focusEditor: () => invoke<boolean>("focus_editor"),

  packageInfo: () => invoke<PackageInfo>("package_info"),
  listBuilds: () => invoke<BuildsInfo>("list_builds"),
  /** Deletes a build folder from this computer (never from Nextcloud). Resolves with its name. */
  deleteBuild: (path: string) => invoke<string>("delete_build", { path }),
  nextcloudBuilds: () => invoke<RemoteBuild[]>("nextcloud_builds"),
  startDownload: (name: string, remotePath: string) => invoke<void>("start_download", { name, remotePath }),
  cancelDownload: (name: string) => invoke<void>("cancel_download", { name }),
  listDownloads: () => invoke<DownloadSnapshot[]>("list_downloads"),
  /** `args`: launch parameters, remembered for the project. Left out: none, and the remembered ones stay. */
  runBuild: (path: string, args?: string) => invoke<void>("run_build", { path, args: args ?? null }),
  nextcloudStatus: (probe: boolean) => invoke<NextcloudStatus>("nextcloud_status", { probe }),
  /** Installs cloudflared with winget (Windows). */
  installCloudflared: () => invoke<void>("install_cloudflared"),
  nextcloudConnect: () => invoke<string>("nextcloud_connect"),
  nextcloudCancelConnect: () => invoke<void>("nextcloud_cancel_connect"),
  nextcloudDisconnect: () => invoke<void>("nextcloud_disconnect"),
  startUpload: (path: string, note: string | null = null) => invoke<JobSnapshot>("start_upload", { path, note }),
  startPackage: (options: PackageOptions) => invoke<JobSnapshot>("start_package", { options }),
  startBake: (maps: string[], quality: string) => invoke<JobSnapshot>("start_bake", { maps, quality }),

  testMapInfo: () => invoke<TestMapInfo>("test_map_info"),
  mapLighting: (map: string) => invoke<MapStatus>("map_lighting", { map }),
  startTestMap: (options: TestMapOptions) => invoke<JobSnapshot>("start_test_map", { options }),
  playTestRun: (id: string) => invoke<void>("play_test_run", { id }),
  renameTestRun: (id: string, name: string) => invoke<void>("rename_test_run", { id, name }),
  /** Gives these test runs the launch parameters every Play uses from then on. */
  setTestRunsArgs: (ids: string[], args: string) => invoke<void>("set_test_runs_args", { ids, args }),
  deleteTestRun: (id: string) => invoke<void>("delete_test_run", { id }),
  deleteAllTestRuns: () => invoke<number>("delete_all_test_runs"),

  reportContext: () => invoke<ReportContext>("report_context"),
  sendReport: (input: ReportInput) => invoke<Sent>("send_report", { input }),
  /** The file dialog for screenshots and videos. Reports only attach media picked here or in the project. */
  reportPickMedia: () => invoke<string[]>("report_pick_media"),
  reportMarkdown: (input: ReportInput) => invoke<string>("report_markdown", { input }),

  toolsInfo: () => invoke<ToolsInfo>("tools_info"),
  /** Downloaded art and audio files, in bytes; null when the project keeps none. Can take a while. */
  storedFiles: () => invoke<StoredFiles | null>("stored_files"),
  ideChoices: () => invoke<{ ides: AppChoice[]; ide: string | null }>("ide_choices"),
  openTerminal: (id: string | null) => invoke<void>("open_terminal", { id }),
  openIde: (id: string | null) => invoke<void>("open_ide", { id }),
  setFlow: (name: string | null) => invoke<void>("set_flow", { name }),
  cleanBuildFiles: () => invoke<string[]>("clean_build_files"),
  startTool: (tool: string, force = false) => invoke<JobSnapshot>("start_tool", { tool, force }),

  jobState: () => invoke<JobState | null>("job_state"),
  cancelJob: () => invoke<void>("cancel_job"),
  dismissJob: () => invoke<void>("dismiss_job"),

  openUrl: (url: string) => invoke<void>("open_url", { url }),
  revealPath: (path: string) => invoke<void>("reveal_path", { path }),
  openPath: (path: string) => invoke<void>("open_path", { path }),
  hubInfo: () => invoke<HubInfo>("hub_info"),
  neverOfferInstall: () => invoke<void>("never_offer_install"),
  installHub: () => invoke<void>("install_hub"),
  updatePortable: () => invoke<string | null>("update_portable"),
  newerHubRelease: () => invoke<string | null>("newer_hub_release"),
};
