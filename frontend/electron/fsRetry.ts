// File moves and deletes that survive Windows' file locks. On Windows a file another process still has
// open (a speech worker that was just stopped, an antivirus or search indexer scanning a fresh download,
// a CLI reading its config) can't be renamed over or deleted for a moment: the call fails with EPERM,
// EBUSY or EACCES and succeeds a few hundred milliseconds later. These helpers retry exactly those
// errors with a short backoff; anything else (ENOENT, ENOSPC…) fails at once. On macOS/Linux they
// almost never trigger and behave like the plain calls.
import { renameSync } from "node:fs";
import { rename, rm } from "node:fs/promises";

const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);

export const isTransientFsError = (e: unknown): boolean => TRANSIENT.has(String((e as NodeJS.ErrnoException | null)?.code ?? ""));

export interface RetryOptions {
  /** Attempts in all (default 6: waits of 50, 100, 200, 400 and 800 ms between them, ~1.5 s). */
  tries?: number;
  /** First wait; doubles after each failure. */
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Run `fn`, retrying while it fails with a transient lock error (EPERM/EBUSY/EACCES). */
export async function retryFs<T>(fn: () => Promise<T>, o: RetryOptions = {}): Promise<T> {
  const tries = Math.max(1, o.tries ?? 6);
  let delay = o.delayMs ?? 50;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= tries || !isTransientFsError(e)) throw e;
      await (o.sleep ?? wait)(delay);
      delay *= 2;
    }
  }
}

/** Synchronous retry for the few callers that can't be async (blocks the thread for at most ~0.75 s). */
export function retryFsSync<T>(fn: () => T, o: { tries?: number; delayMs?: number; sleep?: (ms: number) => void } = {}): T {
  const tries = Math.max(1, o.tries ?? 5);
  let delay = o.delayMs ?? 50;
  const sleep = o.sleep ?? ((ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); });
  for (let attempt = 1; ; attempt++) {
    try {
      return fn();
    } catch (e) {
      if (attempt >= tries || !isTransientFsError(e)) throw e;
      sleep(delay);
      delay *= 2;
    }
  }
}

/** rename(), retried while Windows holds either path. */
export const renameRetry = (from: string, to: string, o?: RetryOptions) => retryFs(() => rename(from, to), o);

/** renameSync(), retried while Windows holds either path. */
export const renameSyncRetry = (from: string, to: string) => retryFsSync(() => renameSync(from, to));

/** rm() with Node's own retries for a busy tree (maxRetries) plus ours for the top-level call. */
export const rmRetry = (path: string, o: { recursive?: boolean; force?: boolean } = {}, r?: RetryOptions) =>
  retryFs(() => rm(path, { recursive: o.recursive ?? true, force: o.force ?? true, maxRetries: 5, retryDelay: 200 }), r);
