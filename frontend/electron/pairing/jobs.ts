// Small pieces of bookkeeping for the computer's side of pairing, kept pure so they're unit-tested:
//
//  - JobCache: a phone names each transcription after its audio (`jobId`). While the job runs, and for
//    JOB_TTL_MS after it finishes, a repeat of the same job (the phone lost the link, timed out, or the
//    app restarted) is answered from it instead of transcribing again. Failures aren't kept: a retry
//    should really run again.
//  - Limiter: at most N jobs of a kind at once (speech uses the whole machine; two is plenty).
//  - RateLimiter: handshakes per source per window, so a loop (or someone poking the port) can't
//    keep the handshake pool full.
import type { SttJobState } from "../../src/shared/pairing/protocol";

export const JOB_TTL_MS = 30 * 60_000;
/** Jobs remembered per phone (a result is a transcript: small). */
export const MAX_JOBS_PER_DEVICE = 64;

interface Job { promise: Promise<unknown>; done: boolean; result?: unknown; at: number }

export class JobCache {
  private jobs = new Map<string, Job>();

  constructor(private readonly now: () => number = Date.now) {}

  private key = (owner: string, id: string) => `${owner}\n${id}`;

  /** A job still running or finished recently; null when there's nothing to answer from. */
  get(owner: string, id: string): Job | null {
    this.sweep();
    return this.jobs.get(this.key(owner, id)) ?? null;
  }

  state(owner: string, id: string): SttJobState {
    const j = this.get(owner, id);
    if (!j) return { state: "unknown" };
    return j.done ? { state: "done", result: j.result } : { state: "running" };
  }

  /** Run `fn` as job `id`, or join the one already running / answer the one that finished. */
  run(owner: string, id: string, fn: () => Promise<unknown>): Promise<unknown> {
    const have = this.get(owner, id);
    if (have) return have.done ? Promise.resolve(have.result) : have.promise;
    const k = this.key(owner, id);
    const job: Job = { promise: Promise.resolve(), done: false, at: this.now() };
    job.promise = (async () => {
      try {
        const result = await fn();
        job.done = true;
        job.result = result;
        job.at = this.now();
        return result;
      } catch (e) {
        if (this.jobs.get(k) === job) this.jobs.delete(k);
        throw e;
      }
    })();
    this.jobs.set(k, job);
    this.trim(owner);
    return job.promise;
  }

  dropOwner(owner: string): void {
    for (const k of [...this.jobs.keys()]) if (k.startsWith(`${owner}\n`)) this.jobs.delete(k);
  }

  sweep(): void {
    const cutoff = this.now() - JOB_TTL_MS;
    for (const [k, j] of this.jobs) if (j.done && j.at < cutoff) this.jobs.delete(k);
  }

  private trim(owner: string): void {
    const mine = [...this.jobs].filter(([k, j]) => k.startsWith(`${owner}\n`) && j.done).sort((a, b) => a[1].at - b[1].at);
    let n = [...this.jobs.keys()].filter((k) => k.startsWith(`${owner}\n`)).length;
    for (const [k] of mine) { if (n <= MAX_JOBS_PER_DEVICE) break; this.jobs.delete(k); n--; }
  }
}

/** At most `max` at once; the rest wait their turn in order. */
export class Limiter {
  private running = 0;
  private waiting: (() => void)[] = [];

  constructor(private readonly max: number) {}

  get active(): number { return this.running; }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.max) await new Promise<void>((r) => this.waiting.push(r));
    this.running++;
    try { return await fn(); } finally { this.running--; this.waiting.shift()?.(); }
  }
}

/** Up to `max` events per `windowMs` per source (a sliding window of timestamps). */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(private readonly max: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}

  /** Record one event for `source`; false when it's over the limit (and then it isn't recorded). */
  allow(source: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(source) ?? []).filter((x) => x > t - this.windowMs);
    if (recent.length >= this.max) { this.hits.set(source, recent); return false; }
    recent.push(t);
    this.hits.set(source, recent);
    if (this.hits.size > 1000) { // don't grow forever on a port scan from many addresses
      for (const [k, v] of this.hits) if (!v.some((x) => x > t - this.windowMs)) this.hits.delete(k);
    }
    return true;
  }
}
