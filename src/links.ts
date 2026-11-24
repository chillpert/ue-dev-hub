// Opening web links. Addons can register link handlers (`hub.links.register`) that open some
// links themselves, like inside one of the hub's web pages. The hub only asks the handlers; it
// never looks at which addons there are. Without a handler that wants the link, it opens in the
// person's browser.
import { api } from "./api";
import { errorText, toast } from "./ui";

export interface LinkHandler {
  matches(url: string): boolean;
  open(url: string): void | Promise<void>;
}

/// Handlers by whoever registered them, so they go away with their addon.
const handlers = new Map<string, Set<LinkHandler>>();

export function addLinkHandler(owner: string, handler: LinkHandler): () => void {
  if (typeof handler?.matches !== "function" || typeof handler.open !== "function") throw new Error("A link handler needs matches(url) and open(url).");
  let set = handlers.get(owner);
  if (!set) handlers.set(owner, (set = new Set()));
  set.add(handler);
  return () => set.delete(handler);
}

export function dropLinkHandlers(owner: string) {
  handlers.delete(owner);
  routes.delete(owner);
}

/// What an addon does with `uedevhub://addon/<its id>/<path>` links. Returns false for a path it
/// doesn't know.
export type LinkRoute = (path: string, params: URLSearchParams) => boolean | void;

/// Each addon's routes for its own `uedevhub://addon/<id>/...` links.
const routes = new Map<string, Set<LinkRoute>>();

export function addLinkRoute(owner: string, route: LinkRoute): () => void {
  if (typeof route !== "function") throw new Error("A link route is a function of (path, params).");
  let set = routes.get(owner);
  if (!set) routes.set(owner, (set = new Set()));
  set.add(route);
  return () => set.delete(route);
}

/// Hands an addon its own link. False when none of its routes took it.
export function routeAddonLink(owner: string, path: string, params: URLSearchParams): boolean {
  for (const route of routes.get(owner) ?? []) {
    try {
      if (route(path, params) !== false) return true;
    } catch (e) {
      console.error("Link route:", e);
    }
  }
  return false;
}

/// Opens a link that came from outside the hub, like from a browser: only with a handler. Without
/// one it returns false instead of opening the browser, where the link came from.
export async function openLinkHere(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) return false;
  for (const set of handlers.values()) {
    for (const handler of set) {
      try {
        if (handler.matches(url) !== true) continue;
        await handler.open(url);
        return true;
      } catch (e) {
        console.error("Link handler:", e);
      }
    }
  }
  return false;
}

/// Opens an http or https link: with the first handler that wants it, otherwise in the browser.
/// A handler that fails leaves the link to the browser.
export async function openLink(url: string): Promise<void> {
  if (!/^https?:\/\//i.test(url)) throw new Error("Only web pages can be opened.");
  for (const set of handlers.values()) {
    for (const handler of set) {
      let wants = false;
      try {
        wants = handler.matches(url) === true;
      } catch (e) {
        console.error("Link handler:", e);
      }
      if (!wants) continue;
      try {
        await handler.open(url);
        return;
      } catch (e) {
        console.error("Link handler:", e);
        return api.openUrl(url);
      }
    }
  }
  return api.openUrl(url);
}

/// `openLink` for buttons: errors show as a toast.
export function openLinkOr(url: string) {
  openLink(url).catch((e) => toast(errorText(e), "error"));
}
