// Right-click menus, drawn by the hub so they look the same on Windows 10, Windows 11 and Linux
// and match the rest of the hub. Elsewhere, the browser's menu (Back, Refresh, Print...) never
// shows; text fields and selected text keep theirs, for copy and paste.

export type MenuEntry =
  | { label: string; onClick: () => void; disabled?: boolean; danger?: boolean; /** Shows a check: the current choice. */ checked?: boolean }
  /** A small caption over the entries after it. */
  | { heading: string }
  | "separator";

let open: { el: HTMLElement; close: () => void; anchor?: HTMLElement } | null = null;

export function closeMenu() {
  open?.close();
}

/// Shows `entries` as a menu where the mouse is. Call it from a `contextmenu` listener.
export function contextMenu(event: MouseEvent, entries: MenuEntry[]) {
  event.preventDefault();
  event.stopPropagation();
  showMenu(entries, (r) => ({
    left: Math.min(event.clientX, window.innerWidth - r.width - 6),
    top: event.clientY + r.height > window.innerHeight - 6 ? Math.max(6, event.clientY - r.height) : event.clientY,
  }));
}

/// Shows `entries` as a menu under `anchor`, like a button's drop-down. A second click on the
/// button closes it.
export function dropdownMenu(anchor: HTMLElement, entries: MenuEntry[]) {
  if (open?.anchor === anchor) return closeMenu();
  const a = anchor.getBoundingClientRect();
  showMenu(
    entries,
    (r) => ({
      left: Math.min(a.left, window.innerWidth - r.width - 6),
      top: a.bottom + 4 + r.height > window.innerHeight - 6 ? Math.max(6, a.top - 4 - r.height) : a.bottom + 4,
    }),
    anchor,
  );
}

function showMenu(entries: MenuEntry[], place: (r: DOMRect) => { left: number; top: number }, anchor?: HTMLElement) {
  closeMenu();
  // No separator at the start, at the end, or twice in a row.
  const items = entries.filter((e, i, all) => e !== "separator" || (i > 0 && i < all.length - 1 && all[i - 1] !== "separator"));
  if (!items.some((e) => e !== "separator")) return;

  const before = document.activeElement as HTMLElement | null;
  const el = document.createElement("div");
  el.className = "ctx-menu";
  el.setAttribute("role", "menu");
  const buttons: HTMLButtonElement[] = [];
  for (const e of items) {
    if (e === "separator") {
      const sep = document.createElement("div");
      sep.className = "ctx-sep";
      sep.setAttribute("role", "separator");
      el.append(sep);
      continue;
    }
    if ("heading" in e) {
      const cap = document.createElement("div");
      cap.className = "ctx-heading";
      cap.setAttribute("role", "presentation");
      cap.textContent = e.heading;
      el.append(cap);
      continue;
    }
    const b = document.createElement("button");
    b.type = "button";
    b.className = `ctx-item${e.danger ? " danger" : ""}`;
    b.setAttribute("role", e.checked === undefined ? "menuitem" : "menuitemradio");
    if (e.checked !== undefined) {
      b.setAttribute("aria-checked", String(e.checked));
      b.classList.add("checkable");
      if (e.checked) b.classList.add("checked");
    }
    b.textContent = e.label;
    b.disabled = !!e.disabled;
    b.addEventListener("click", () => {
      close();
      e.onClick();
    });
    b.addEventListener("mouseenter", () => b.focus({ preventScroll: true }));
    el.append(b);
    if (!b.disabled) buttons.push(b);
  }
  // Outside the page's own elements, so the page repainting doesn't take the menu with it.
  document.body.append(el);

  // Moved in so it never leaves the window.
  const at = place(el.getBoundingClientRect());
  el.style.left = `${Math.max(6, at.left)}px`;
  el.style.top = `${at.top}px`;
  el.focus();
  if (anchor) anchor.setAttribute("aria-expanded", "true");

  const onKey = (k: KeyboardEvent) => {
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (k.key === "Escape") close();
    else if (k.key === "ArrowDown" || k.key === "ArrowUp") {
      k.preventDefault();
      const step = k.key === "ArrowDown" ? 1 : -1;
      buttons[(i + step + buttons.length) % buttons.length]?.focus();
    } else if (k.key === "Tab") k.preventDefault();
    else return;
    k.stopPropagation();
  };
  const onDown = (d: Event) => {
    // The anchor's own click closes it, through dropdownMenu.
    if (!el.contains(d.target as Node) && !anchor?.contains(d.target as Node)) close();
  };
  const close = () => {
    if (open?.el !== el) return;
    open = null;
    el.remove();
    anchor?.setAttribute("aria-expanded", "false");
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("blur", close);
    window.removeEventListener("resize", close);
    window.removeEventListener("scroll", onScroll, true);
    if (before && document.contains(before)) before.focus({ preventScroll: true });
  };
  // A repaint that rebuilds a list puts its scroll position back, which fires a scroll on the new
  // list: that isn't the person scrolling, so the menu stays.
  const scrollers = new WeakSet(document.querySelectorAll("[data-keep-scroll]"));
  const onScroll = (s: Event) => {
    const t = s.target;
    if (t instanceof Element && t.hasAttribute("data-keep-scroll") && !scrollers.has(t)) return;
    close();
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("blur", close);
  window.addEventListener("resize", close);
  window.addEventListener("scroll", onScroll, true);
  open = { el, close, anchor };
}

/// Keeps the browser's own menu away from places that have no menu of their own.
export function hideBrowserMenu() {
  window.addEventListener("contextmenu", (e) => {
    if (e.defaultPrevented) return;
    closeMenu();
    if (import.meta.env.DEV) return;
    const target = e.target instanceof Element ? e.target : null;
    const editable = target?.closest("input, textarea, [contenteditable]:not([contenteditable='false'])");
    const selected = !!window.getSelection()?.toString();
    if (!editable && !selected) e.preventDefault();
  });
}
