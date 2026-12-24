import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("electron", () => ({ app: { getPath: () => tmpdir() }, ipcMain: { handle: () => {} }, safeStorage: {} }));

const locked = { available: true, seal: (k: string) => Buffer.from(k), open: () => { throw new Error("denied"); } };

describe("data keys are never replaced", () => {
  it("database: a key that can't be opened stops with a fix, and the key file is left as it was", async () => {
    const { provisionKey } = await import("../storage");
    const dir = mkdtempSync(join(tmpdir(), "sutra-key-"));
    writeFileSync(join(dir, "sutra.key"), "sealed-old");
    const { KEY_LOCKED } = await import("../storage");
    expect(() => provisionKey(dir, locked)).toThrow(KEY_LOCKED);
    expect(readFileSync(join(dir, "sutra.key"), "utf8")).toBe("sealed-old");
    expect(() => provisionKey(dir, { ...locked, available: false })).toThrow(KEY_LOCKED);
  });

  it("database: the locked-key message names this computer's own key store", async () => {
    const { keyLockedMessage } = await import("../storage");
    expect(keyLockedMessage("darwin")).toMatch(/macOS keychain.*Always Allow/);
    const win = keyLockedMessage("win32");
    expect(win).toMatch(/Windows account \(DPAPI\)/);
    expect(win).toMatch(/another account or PC/);
    expect(win).toMatch(/backup/i);
    expect(win).not.toMatch(/macOS|keychain/);
    expect(keyLockedMessage("linux")).not.toMatch(/macOS/);
  });

  it("database: a database without its key is not given a new one", async () => {
    const { provisionKey } = await import("../storage");
    const dir = mkdtempSync(join(tmpdir(), "sutra-key-"));
    writeFileSync(join(dir, "sutra.db"), "x");
    expect(() => provisionKey(dir, locked)).toThrow(/missing/);
    expect(existsSync(join(dir, "sutra.key"))).toBe(false);
  });

  it("database: first run with the keychain seals and saves the key before returning it", async () => {
    const { provisionKey } = await import("../storage");
    const dir = mkdtempSync(join(tmpdir(), "sutra-key-"));
    const box = { available: true, seal: (k: string) => Buffer.from(`v10${k}`), open: (b: Buffer) => b.toString().slice(3) };
    const key = provisionKey(dir, box);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(dir, "sutra.key"), "utf8")).toBe(`v10${key}`);
    expect(provisionKey(dir, box)).toBe(key); // next launch reads the same key
  });

  it("database: first run WITHOUT a keychain still saves the key (marked, unsealed) so the data opens after a quit", async () => {
    const { provisionKey, UNSEALED_KEY_MARKER } = await import("../storage");
    const dir = mkdtempSync(join(tmpdir(), "sutra-key-"));
    const none = { available: false, seal: () => { throw new Error("no keychain"); }, open: () => { throw new Error("no keychain"); } };
    const key = provisionKey(dir, none);
    expect(readFileSync(join(dir, "sutra.key"), "utf8")).toBe(UNSEALED_KEY_MARKER + key);
    if (process.platform !== "win32") expect(statSync(join(dir, "sutra.key")).mode & 0o777).toBe(0o600);
    expect(provisionKey(dir, none)).toBe(key);
    // …and later, with a keychain available, it's still read (never replaced by a new sealed key).
    expect(provisionKey(dir, { ...locked, available: true })).toBe(key);
    expect(readFileSync(join(dir, "sutra.key"), "utf8")).toBe(UNSEALED_KEY_MARKER + key);
  });

  it("database: a damaged unsealed key file stops with a fix and is left as it was", async () => {
    const { provisionKey, UNSEALED_KEY_MARKER } = await import("../storage");
    const dir = mkdtempSync(join(tmpdir(), "sutra-key-"));
    writeFileSync(join(dir, "sutra.key"), UNSEALED_KEY_MARKER + "not-a-key");
    expect(() => provisionKey(dir, locked)).toThrow(/damaged/);
    expect(readFileSync(join(dir, "sutra.key"), "utf8")).toBe(UNSEALED_KEY_MARKER + "not-a-key");
  });

  it("database: a keychain that fails to seal on first run creates no database key at all", async () => {
    const { provisionKey } = await import("../storage");
    const dir = mkdtempSync(join(tmpdir(), "sutra-key-"));
    expect(() => provisionKey(dir, { available: true, seal: () => { throw new Error("seal failed"); }, open: () => "" })).toThrow(/seal failed/);
    expect(existsSync(join(dir, "sutra.key"))).toBe(false);
  });

  it("recordings: an unreadable key is set aside, not overwritten", async () => {
    const { loadKey } = await import("../recordingMedia");
    const dir = mkdtempSync(join(tmpdir(), "sutra-rec-"));
    writeFileSync(join(dir, "key.json"), JSON.stringify({ sealed: true, key: "old" }));
    const key = loadKey(dir, { available: true, seal: (b) => b.toString("base64"), open: () => { throw new Error("denied"); } });
    expect(key).toHaveLength(32);
    const aside = readdirSync(dir).find((f) => f.startsWith("key.unreadable-"))!;
    expect(JSON.parse(readFileSync(join(dir, aside), "utf8")).key).toBe("old");
  });
});
