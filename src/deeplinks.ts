// uedevhub:// links: a link in a browser or a chat opens a place in the hub. The backend checks
// that a link is ours and hands it over here, where it's mapped to a screen.
//
//   uedevhub://build/<name>                 the build in Builds, local or on Nextcloud
//   uedevhub://screen/<screen>              a screen of the hub, like builds or settings
//   uedevhub://open?url=<https address>     a web page, in the hub when something here shows it
//   uedevhub://addon/<id>/<path>?<params>   whatever that addon makes of it (hub.links.route)
//
// Anyone can post a link, so links only lead somewhere: they never start, download or change
// anything.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { go, openSettings } from "./nav";
import { openLinkHere, routeAddonLink } from "./links";
import { screenOf } from "./addons";
import { focusBuild } from "./screens/builds";
import { store, type BuiltinScreen } from "./store";
import { toast } from "./ui";

const SCREENS: BuiltinScreen[] = ["launch", "package", "builds", "test", "report", "tools"];

/// The parts of a link: `uedevhub://build/x` has host "build" and path "x".
function parts(link: string): { host: string; path: string[]; params: URLSearchParams } | null {
  try {
    const u = new URL(link);
    if (u.protocol.toLowerCase() !== "uedevhub:") return null;
    // Browsers put the first part in the host for "uedevhub://x/y" and in the path for
    // "uedevhub:x/y"; both mean the same here.
    const all = [u.host, ...u.pathname.split("/")].filter(Boolean).map(decodeURIComponent);
    const [host = "", ...path] = all;
    return { host: host.toLowerCase(), path, params: u.searchParams };
  } catch {
    return null;
  }
}

export async function openDeepLink(link: string) {
  const p = parts(link);
  const unknown = () => toast(`The hub doesn't know what to open for ${link}. It may need an update.`, "error");
  if (!p) return unknown();
  if (!store.project) return toast("Open a project first, then use the link again.", "error");
  switch (p.host) {
    case "build":
      return p.path[0] ? focusBuild(p.path.join("/")) : go("builds");
    case "screen": {
      const s = (p.path[0] ?? "").toLowerCase() as BuiltinScreen;
      if ((s as string) === "settings") return openSettings();
      return SCREENS.includes(s) ? go(s) : unknown();
    }
    case "open": {
      const url = p.params.get("url") ?? "";
      if (!/^https:\/\//i.test(url)) return unknown();
      if (!(await openLinkHere(url))) toast(`Nothing in the hub shows ${new URL(url).host}, so it stays in your browser.`);
      return;
    }
    case "addon": {
      const [id, ...rest] = p.path;
      const addon = store.addons.find((a) => a.id === id && a.enabled);
      if (!addon) return toast(`This link is for the addon "${id}", which isn't on for this project.`, "error");
      if (routeAddonLink(addon.id, rest.join("/"), p.params)) return;
      return addon.pages[0] ? go(screenOf(addon.id, addon.pages[0].id)) : unknown();
    }
    default:
      return unknown();
  }
}

/// Takes the links the hub was started with, then each new one. Call once the page and the
/// project have loaded, so the links find their screens. Returns how many links it started with.
export async function startDeepLinks(): Promise<number> {
  await listen<string>("deep-link", (e) => void openDeepLink(e.payload));
  const first = await invoke<string[]>("take_deep_links").catch(() => [] as string[]);
  for (const link of first) await openDeepLink(link);
  return first.length;
}
