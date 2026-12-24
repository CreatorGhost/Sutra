// Packaged-app smoke check: `Sutra --smoke` (or SUTRA_SMOKE=1) starts the app with no window, no tray
// and no network, in a throwaway data folder, and checks the two native parts a broken package loses
// first:
//   • the encrypted database — better-sqlite3-multiple-ciphers loads, a SQLCipher database is created,
//     migrated, written, closed and read back with its key, and its file isn't plain SQLite;
//   • on-device speech — a speech utility process starts and loads sherpa-onnx-node (its version).
// It prints one JSON line (also written to --smoke-out=<file> / SUTRA_SMOKE_OUT, for CI on Windows,
// where a GUI app's stdout may not reach the console) and exits 0 when everything passed, else 1.
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { StorageProvider } from "../src/storage/StorageProvider";

export const smokeRequested = (argv: string[], env: NodeJS.ProcessEnv): boolean => argv.includes("--smoke") || env["SUTRA_SMOKE"] === "1";

/** Where to also write the result: --smoke-out=<file> or SUTRA_SMOKE_OUT. */
export function smokeOutFile(argv: string[], env: NodeJS.ProcessEnv): string | null {
  const arg = argv.find((a) => a.startsWith("--smoke-out="));
  return arg ? arg.slice("--smoke-out=".length).replace(/^"|"$/g, "") || null : env["SUTRA_SMOKE_OUT"] || null;
}

export interface SmokeCheck { ok: boolean; ms: number; error?: string; [k: string]: unknown }
export interface SmokeResult { ok: boolean; platform: string; arch: string; versions: Record<string, string | undefined>; checks: Record<string, SmokeCheck> }

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} didn't finish within ${Math.round(ms / 1000)} s`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** Run every check (each one isolated, each with a time limit) and collect one result. */
export async function runSmoke(checks: Record<string, () => Promise<Record<string, unknown>>>, o: { timeoutMs?: number; platform?: string; arch?: string; versions?: Record<string, string | undefined> } = {}): Promise<SmokeResult> {
  const out: Record<string, SmokeCheck> = {};
  for (const [name, run] of Object.entries(checks)) {
    const t0 = Date.now();
    try {
      const details = await withTimeout(Promise.resolve().then(run), o.timeoutMs ?? 60_000, name);
      out[name] = { ...details, ok: true, ms: Date.now() - t0 };
    } catch (e: any) {
      out[name] = { ok: false, ms: Date.now() - t0, error: String(e?.stack ?? e?.message ?? e).split("\n").slice(0, 4).join(" | ") };
    }
  }
  return {
    ok: Object.values(out).every((c) => c.ok),
    platform: o.platform ?? process.platform, arch: o.arch ?? process.arch, versions: o.versions ?? {}, checks: out,
  };
}

/** The encrypted-database check, against `open` (openDesktopStorage in the app). */
export async function checkDatabase(dir: string, open: (o: { filename: string; key: string }) => StorageProvider): Promise<Record<string, unknown>> {
  const filename = join(dir, "smoke.db");
  const key = randomBytes(32).toString("hex");
  const db = open({ filename, key });
  await db.exec("CREATE TABLE IF NOT EXISTS smoke_check (v TEXT)");
  await db.run("INSERT INTO smoke_check (v) VALUES (?)", ["हिंदी ✓"]);
  const tables = (await db.q<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'"))[0]?.n ?? 0;
  await db.close?.();
  const again = open({ filename, key });
  const back = (await again.q<{ v: string }>("SELECT v FROM smoke_check"))[0]?.v;
  await again.close?.();
  if (back !== "हिंदी ✓") throw new Error(`read back ${JSON.stringify(back)} instead of what was written`);
  const head = Buffer.alloc(16);
  const fd = openSync(filename, "r");
  try { readSync(fd, head, 0, 16, 0); } finally { closeSync(fd); }
  if (head.toString("latin1").startsWith("SQLite format 3")) throw new Error("the database file isn't encrypted");
  return { tables, encrypted: true };
}
