import { describe, it, expect } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import { appMenuTemplate, mergeFeatureList, pickScreenSource, windowColors } from "../desktopShell";

describe("application menu", () => {
  const flat = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
    items.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? flat(i.submenu) : [])]);
  const roles = (items: MenuItemConstructorOptions[]) => flat(items).map((i) => i.role).filter(Boolean);

  it("never takes ⇧⌘R / Ctrl+Shift+R (record) or ⇧⌘P / Ctrl+Shift+P (project picker) from the page", () => {
    for (const mac of [true, false]) for (const dev of [true, false]) {
      const menu = appMenuTemplate({ mac, dev });
      expect(roles(menu)).not.toContain("forceReload");
      for (const item of flat(menu)) expect(String(item.accelerator ?? "")).not.toMatch(/shift\+.*\+?[rp]$/i);
    }
  });

  it("keeps Edit working on macOS, and the developer tools only in dev builds", () => {
    const mac = appMenuTemplate({ mac: true, dev: false });
    expect(roles(mac)).toEqual(expect.arrayContaining(["appMenu", "undo", "redo", "cut", "copy", "paste", "selectAll", "minimize", "close"]));
    expect(roles(mac)).not.toContain("toggleDevTools");
    expect(roles(mac)).not.toContain("reload");
    expect(roles(appMenuTemplate({ mac: true, dev: true }))).toEqual(expect.arrayContaining(["reload", "toggleDevTools"]));
    expect(roles(appMenuTemplate({ mac: false, dev: true }))).toEqual(expect.arrayContaining(["fileMenu", "copy", "paste", "toggleDevTools"]));
  });
});

describe("Chromium feature switches", () => {
  it("merges into one value (Chromium keeps only the last --disable-features)", () => {
    expect(mergeFeatureList("", ["CalculateNativeWinOcclusion"])).toBe("CalculateNativeWinOcclusion");
    expect(mergeFeatureList("HardwareMediaKeyHandling, CalculateNativeWinOcclusion", ["CalculateNativeWinOcclusion", "Foo"]))
      .toBe("HardwareMediaKeyHandling,CalculateNativeWinOcclusion,Foo");
    expect(mergeFeatureList(null, [])).toBe("");
  });
});

describe("window colours follow the app theme", () => {
  it("light and dark", () => {
    expect(windowColors("light")).toEqual({ background: "#f4f4f5", overlay: { color: "#00000000", symbolColor: "#5d5d66" } });
    expect(windowColors("dark").overlay.symbolColor).toBe("#a2a2aa");
    expect(windowColors(null).background).toBe("#0c0c0e");
  });
});

describe("which screen to capture with system audio", () => {
  const src = (id: string, display_id: string) => ({ id, display_id, name: id });
  it("matches by display id", () => {
    expect(pickScreenSource([src("screen:0:0", "11"), src("screen:1:0", "22")], 22, [11, 22])).toMatchObject({ source: { id: "screen:1:0" }, displayId: 22 });
    expect(pickScreenSource([src("screen:0:0", "11"), src("screen:1:0", "22")], null, [11, 22])).toMatchObject({ source: { id: "screen:0:0" }, displayId: 11 });
  });
  it("without display ids, falls back to position when there's one source per display, else the first", () => {
    const blank = [src("screen:0:0", ""), src("screen:1:0", "")];
    expect(pickScreenSource(blank, 22, [11, 22])).toEqual({ source: blank[1], displayId: 22 });
    expect(pickScreenSource(blank, null, [11, 22])).toEqual({ source: blank[0], displayId: 11 });
    expect(pickScreenSource(blank, 22, [11, 22, 33])).toEqual({ source: blank[0], displayId: null });
    expect(pickScreenSource([], 1, [1])).toBeNull();
  });
});
