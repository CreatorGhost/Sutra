// Platform-aware wording for the UI: shortcut modifiers (⌘ on a Mac, Ctrl elsewhere), "Show in Finder /
// Explorer / folder", and what to call the computer. PURE apart from currentOs(), which reads the desktop
// bridge (or the browser's user agent outside the desktop app). Tested in __tests__/platform.test.ts.
import { desktop } from "../desktop/bridge";

export type Os = "mac" | "windows" | "linux" | "other";

/** Electron's process.platform → Os. */
export function osOf(platform: string | null | undefined): Os {
  if (platform === "darwin") return "mac";
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return "other";
}

/** Outside the desktop app: guess from the browser (only used for shortcut labels). */
export function osFromUserAgent(ua: string): Os {
  if (/Mac OS X|Macintosh|iPhone|iPad/i.test(ua)) return "mac";
  if (/Windows/i.test(ua)) return "windows";
  if (/Linux|X11|CrOS/i.test(ua)) return "linux";
  return "other";
}

export function currentOs(): Os {
  if (desktop) return osOf(desktop.platform);
  try { return osFromUserAgent(navigator.userAgent || ""); } catch { return "other"; }
}

export interface Shortcut { key: string; shift?: boolean; alt?: boolean }

/** "⌘⇧R" on a Mac, "Ctrl+Shift+R" elsewhere. */
export function shortcutLabel(s: Shortcut, os: Os = currentOs()): string {
  const key = s.key.length === 1 ? s.key.toUpperCase() : s.key;
  if (os === "mac") return `⌘${s.alt ? "⌥" : ""}${s.shift ? "⇧" : ""}${key}`;
  return ["Ctrl", s.alt ? "Alt" : "", s.shift ? "Shift" : "", key].filter(Boolean).join("+");
}

/** Does this key event press the shortcut (⌘ on a Mac, Ctrl elsewhere — never both)? */
export function matchesShortcut(
  e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  s: Shortcut, os: Os = currentOs(),
): boolean {
  const mod = os === "mac" ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  return mod && e.shiftKey === !!s.shift && e.altKey === !!s.alt && e.key.toLowerCase() === s.key.toLowerCase();
}

/** Start/stop recording from anywhere in the app. */
export const RECORD_SHORTCUT: Shortcut = { key: "R", shift: true };
export const SEARCH_SHORTCUT: Shortcut = { key: "K" };
export const SETTINGS_SHORTCUT: Shortcut = { key: "," };

/** The file manager's "reveal" action. */
export function revealLabel(os: Os = currentOs()): string {
  return os === "mac" ? "Show in Finder" : os === "windows" ? "Show in Explorer" : "Show in folder";
}

/** Where the OS keeps secrets safe, in words a person knows. */
export function secureStoreName(os: Os = currentOs()): string {
  return os === "mac" ? "the macOS keychain" : os === "windows" ? "Windows' built-in encryption for your account" : "a system keyring";
}

/** The paired computer, as the phone UI should call it: its name when known, else "your computer". */
export function computerName(hostName: string | null | undefined, capital = false): string {
  const n = (hostName ?? "").trim();
  if (n) return n;
  return capital ? "Your computer" : "your computer";
}
