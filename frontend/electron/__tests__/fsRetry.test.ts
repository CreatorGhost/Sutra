import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTransientFsError, renameRetry, retryFs, retryFsSync, rmRetry } from "../fsRetry";

const err = (code: string) => Object.assign(new Error(code), { code });

describe("file operations retried through Windows' file locks", () => {
  it("retries EPERM / EBUSY / EACCES with a growing wait, then succeeds", async () => {
    const waits: number[] = [];
    const codes = ["EPERM", "EBUSY", "EACCES"];
    let calls = 0;
    const out = await retryFs(async () => { if (calls < codes.length) throw err(codes[calls++]); calls++; return "ok"; }, { sleep: async (ms) => { waits.push(ms); } });
    expect(out).toBe("ok");
    expect(calls).toBe(4);
    expect(waits).toEqual([50, 100, 200]);
  });

  it("fails at once on anything else, and gives up after the last try", async () => {
    let calls = 0;
    await expect(retryFs(async () => { calls++; throw err("ENOENT"); }, { sleep: async () => {} })).rejects.toThrow("ENOENT");
    expect(calls).toBe(1);
    calls = 0;
    await expect(retryFs(async () => { calls++; throw err("EBUSY"); }, { tries: 3, sleep: async () => {} })).rejects.toThrow("EBUSY");
    expect(calls).toBe(3);
    expect(isTransientFsError(err("EPERM"))).toBe(true);
    expect(isTransientFsError(err("ENOSPC"))).toBe(false);
    expect(isTransientFsError(null)).toBe(false);
  });

  it("has a synchronous form for callers that can't wait asynchronously", () => {
    const waits: number[] = [];
    let calls = 0;
    expect(retryFsSync(() => { if (calls++ < 2) throw err("EPERM"); return 7; }, { sleep: (ms) => waits.push(ms) })).toBe(7);
    expect(waits).toEqual([50, 100]);
    expect(() => retryFsSync(() => { throw err("EEXIST"); }, { sleep: () => {} })).toThrow("EEXIST");
  });

  it("renames over an existing file and removes a tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sutra-fsretry-"));
    writeFileSync(join(dir, "a.tmp"), "new");
    writeFileSync(join(dir, "a"), "old");
    await renameRetry(join(dir, "a.tmp"), join(dir, "a"));
    expect(readFileSync(join(dir, "a"), "utf8")).toBe("new");
    mkdirSync(join(dir, "tree", "deep"), { recursive: true });
    writeFileSync(join(dir, "tree", "deep", "f"), "x");
    await rmRetry(join(dir, "tree"));
    expect(existsSync(join(dir, "tree"))).toBe(false);
    await rmRetry(join(dir, "missing")); // force: a missing path is fine
    rmSync(dir, { recursive: true, force: true });
  });
});
