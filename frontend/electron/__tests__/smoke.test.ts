import { afterAll, describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { checkDatabase, runSmoke, smokeOutFile, smokeRequested } from "../smoke";
import { openDesktopStorage, type DatabaseCtor } from "../../src/storage/desktopAdapter";
import type { StorageProvider } from "../../src/storage/StorageProvider";

const dirs: string[] = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), "sutra-smoke-test-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("packaged-app smoke check", () => {
  it("is asked for with --smoke or SUTRA_SMOKE=1, and can write its result to a file", () => {
    expect(smokeRequested(["Sutra.exe", "--smoke"], {})).toBe(true);
    expect(smokeRequested(["Sutra.exe"], { SUTRA_SMOKE: "1" })).toBe(true);
    expect(smokeRequested(["Sutra.exe"], {})).toBe(false);
    expect(smokeOutFile(["x", "--smoke", "--smoke-out=C:\\t\\smoke.json"], {})).toBe("C:\\t\\smoke.json");
    expect(smokeOutFile(["x"], { SUTRA_SMOKE_OUT: "/tmp/s.json" })).toBe("/tmp/s.json");
    expect(smokeOutFile(["x"], {})).toBeNull();
  });

  it("runs every check, isolates failures and time limits, and passes only when all pass", async () => {
    const r = await runSmoke({
      database: async () => ({ tables: 12 }),
      speech: async () => { throw new Error("Cannot find module 'sherpa-onnx-win-x64'"); },
      hang: () => new Promise(() => {}),
    }, { timeoutMs: 50, platform: "win32", arch: "x64" });
    expect(r.ok).toBe(false);
    expect(r.checks.database).toMatchObject({ ok: true, tables: 12 });
    expect(r.checks.speech).toMatchObject({ ok: false });
    expect(r.checks.speech.error).toMatch(/sherpa-onnx-win-x64/);
    expect(r.checks.hang.error).toMatch(/didn't finish/);
    expect((await runSmoke({ a: async () => ({}) })).ok).toBe(true);
  });

  it("database: writes, reopens with the key and reads back", async () => {
    // A stand-in for SQLCipher: rows in memory, an encrypted-looking file on disk.
    const rows = new Map<string, string[]>();
    const open = ({ filename }: { filename: string; key: string }): StorageProvider => {
      if (!existsSync(filename)) writeFileSync(filename, Buffer.from("8a1f0c77e2d94b3a", "hex"));
      const list = rows.get(filename) ?? [];
      rows.set(filename, list);
      return {
        kind: "desktop",
        q: async (sql: string) => (/sqlite_master/.test(sql) ? [{ n: 1 }] : list.map((v) => ({ v }))) as any,
        run: async (_sql: string, p: any[] = []) => { list.push(String(p[0])); return { lastId: list.length, changes: 1 }; },
        exec: async () => {},
        persist: async () => {},
        batch: async () => ({ changes: 0 }),
        close: async () => {},
      };
    };
    await expect(checkDatabase(tempDir(), open)).resolves.toMatchObject({ encrypted: true });
  });

  it("database: a file that isn't encrypted fails the check", async () => {
    // Plain better-sqlite3 ignores the cipher pragmas, so its file is ordinary SQLite.
    const plain = (o: { filename: string; key: string }) => openDesktopStorage({ ...o, Database: Database as unknown as DatabaseCtor });
    await expect(checkDatabase(tempDir(), plain)).rejects.toThrow(/isn't encrypted/);
  });
});
