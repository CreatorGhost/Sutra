// Small PURE helpers for the main window, its menu and capture (no Electron runtime imports, so they're
// unit-tested on any OS). main.ts wires them up.
import type { MenuItemConstructorOptions } from "electron";

/**
 * The application menu, built from standard roles only. Electron's default menu binds View → Force Reload
 * to ⇧⌘R / Ctrl+Shift+R, which is Sutra's record shortcut (the renderer's RECORD_SHORTCUT): pressing it
 * reloaded the window and cut the recording off. So: no Force Reload anywhere, and nothing on ⇧R or ⇧P
 * (the Live assist project picker) — both reach the renderer. macOS needs the menu for its app menu (⌘Q)
 * and Edit (⌘C/⌘V/⌘Z don't work in text fields without one); Windows/Linux use it only in dev builds
 * (packaged ones have none). View — Reload and the developer tools — only in dev builds.
 */
export function appMenuTemplate(o: { mac: boolean; dev: boolean }): MenuItemConstructorOptions[] {
  const sep: MenuItemConstructorOptions = { type: "separator" };
  const edit: MenuItemConstructorOptions = {
    label: "Edit",
    submenu: [{ role: "undo" }, { role: "redo" }, sep, { role: "cut" }, { role: "copy" }, { role: "paste" }, ...(o.mac ? [{ role: "pasteAndMatchStyle" } as const] : []), { role: "selectAll" }],
  };
  const view: MenuItemConstructorOptions = { label: "View", submenu: [{ role: "reload" }, { role: "toggleDevTools" }] };
  const window: MenuItemConstructorOptions = {
    label: "Window",
    submenu: o.mac ? [{ role: "minimize" }, { role: "zoom" }, { role: "close" }, sep, { role: "front" }] : [{ role: "minimize" }, { role: "close" }],
  };
  return [o.mac ? { role: "appMenu" } : { role: "fileMenu" }, edit, ...(o.dev ? [view] : []), window];
}

/** Add feature names to a Chromium `--enable-features` / `--disable-features` value. Chromium reads only
 *  ONE value per switch (the last one given), so a second appendSwitch would drop the first list —
 *  every feature has to go into a single, merged value. */
export function mergeFeatureList(existing: string | null | undefined, add: string[]): string {
  const out: string[] = [];
  for (const f of [...String(existing ?? "").split(","), ...add].map((x) => x.trim()).filter(Boolean)) if (!out.includes(f)) out.push(f);
  return out.join(",");
}

/** The window's own colours per app theme (the CSS --bg and --text-2 tokens): the background shown
 *  before the page paints (so a light-theme window doesn't flash dark), and the Windows/Linux caption
 *  buttons drawn over the top-right corner (titleBarOverlay; transparent, over the app's own top bar). */
export function windowColors(theme: "light" | "dark" | null | undefined): { background: string; overlay: { color: string; symbolColor: string } } {
  return theme === "light"
    ? { background: "#f4f4f5", overlay: { color: "#00000000", symbolColor: "#5d5d66" } }
    : { background: "#0c0c0e", overlay: { color: "#00000000", symbolColor: "#a2a2aa" } };
}

export interface ScreenSourceLike { id: string; display_id: string }

/** The screen to capture for display `want` (null = no preference). By display_id first; when the OS
 *  leaves display_id empty (it can on Windows and Linux) and there's one source per display, by position
 *  — both lists come in the system's display order; otherwise the first screen. `displayId` is the
 *  display the source shows, when known. */
export function pickScreenSource<T extends ScreenSourceLike>(sources: T[], want: number | null, displayIds: number[]): { source: T; displayId: number | null } | null {
  if (!sources.length) return null;
  const byId = want != null ? sources.find((s) => s.display_id === String(want)) : undefined;
  if (byId) return { source: byId, displayId: want };
  const positional = sources.every((s) => !s.display_id) && sources.length === displayIds.length;
  if (positional && want != null) {
    const i = displayIds.indexOf(want);
    if (i >= 0) return { source: sources[i], displayId: want };
  }
  const first = sources[0];
  return { source: first, displayId: Number(first.display_id) || (positional ? displayIds[0] ?? null : null) };
}
