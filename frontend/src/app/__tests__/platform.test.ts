import { describe, expect, it } from "vitest";
import { computerName, matchesShortcut, osFromUserAgent, osOf, RECORD_SHORTCUT, revealLabel, SEARCH_SHORTCUT, secureStoreName, SETTINGS_SHORTCUT, shortcutLabel } from "../platform";

const key = (k: string, m: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }>) =>
  ({ key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...m });

describe("platform wording", () => {
  it("knows the OS", () => {
    expect(osOf("darwin")).toBe("mac");
    expect(osOf("win32")).toBe("windows");
    expect(osOf("linux")).toBe("linux");
    expect(osOf(undefined)).toBe("other");
    expect(osFromUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("mac");
    expect(osFromUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");
  });

  it("shows shortcuts with the right modifier", () => {
    expect(shortcutLabel(RECORD_SHORTCUT, "mac")).toBe("⌘⇧R");
    expect(shortcutLabel(RECORD_SHORTCUT, "windows")).toBe("Ctrl+Shift+R");
    expect(shortcutLabel(SEARCH_SHORTCUT, "mac")).toBe("⌘K");
    expect(shortcutLabel(SEARCH_SHORTCUT, "linux")).toBe("Ctrl+K");
    expect(shortcutLabel(SETTINGS_SHORTCUT, "windows")).toBe("Ctrl+,");
  });

  it("matches the record shortcut: ⌘⇧R on a Mac, Ctrl+Shift+R elsewhere", () => {
    expect(matchesShortcut(key("R", { metaKey: true, shiftKey: true }), RECORD_SHORTCUT, "mac")).toBe(true);
    expect(matchesShortcut(key("r", { metaKey: true, shiftKey: true }), RECORD_SHORTCUT, "mac")).toBe(true);
    expect(matchesShortcut(key("R", { ctrlKey: true, shiftKey: true }), RECORD_SHORTCUT, "mac")).toBe(false);
    expect(matchesShortcut(key("R", { ctrlKey: true, shiftKey: true }), RECORD_SHORTCUT, "windows")).toBe(true);
    expect(matchesShortcut(key("R", { ctrlKey: true }), RECORD_SHORTCUT, "windows")).toBe(false);
    expect(matchesShortcut(key("R", { ctrlKey: true, shiftKey: true, altKey: true }), RECORD_SHORTCUT, "windows")).toBe(false);
  });

  it("names the file manager, the key store and the paired computer", () => {
    expect(revealLabel("mac")).toBe("Show in Finder");
    expect(revealLabel("windows")).toBe("Show in Explorer");
    expect(revealLabel("linux")).toBe("Show in folder");
    expect(secureStoreName("windows")).not.toMatch(/keychain/i);
    expect(secureStoreName("mac")).toMatch(/keychain/);
    expect(computerName("Studio PC")).toBe("Studio PC");
    expect(computerName(null)).toBe("your computer");
    expect(computerName("  ", true)).toBe("Your computer");
  });
});
