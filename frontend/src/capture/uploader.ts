// Getting each recorded window transcribed without ever dropping it. Used by the meeting controller,
// the desktop's mic-only recorder and launch-time recovery (pendingAudio.ts).
//
//   1. On the desktop, the window's audio is first written to the pending-audio spool (encrypted, in the
//      main process — electron/audioSpool.ts), so a crash, a hung engine or a closed laptop can't lose it.
//   2. It's transcribed, retried with backoff when that fails (a crashed or timed-out speech engine is
//      respawned by the main process on the next call).
//   3. Once its transcript is stored the spooled copy is deleted. If every attempt fails it stays in the
//      spool marked failed, with the reason, and can be retried later (Settings, or the next launch).
//
// No spool (browser, phone) → the same retries, in memory only. Spool trouble (disk full) never stops
// a recording: it degrades to in-memory with one notice. Pure logic + injected api/spool → unit-tested.
import type { IngestChannelOpts } from "../local/ingest";
import { errorText } from "./mediaErrors";

import type { SpoolChannel, SpoolEntryInput } from "../shared/pendingAudio";
export type { SpoolChannel, SpoolEntryInput, SpoolEntryMeta } from "../shared/pendingAudio";

/** The renderer's view of the spool (pendingAudio.ts implements it over the desktop bridge). */
export interface AudioSpool {
  begin(sessionId: number, info: { kind: "meeting" | "mic" }): Promise<void>;
  /** New samples of a window still being recorded (interleaved stereo PCM). */
  partial(sessionId: number, windowIndex: number, part: number, startMs: number, sampleRate: number, pcm: Int16Array): Promise<void>;
  /** A finished window's parts (possibly none); replaces its partials. Resolves to the parts' ids. */
  commit(sessionId: number, windowIndex: number, entries: SpoolEntryInput[]): Promise<string[]>;
  update(id: string, patch: { attempts?: number; lastError?: string | null; failed?: boolean }): Promise<void>;
  remove(ids: string[]): Promise<void>;
  /** The recording was stopped on purpose (not cut short by a crash). */
  markStopped(sessionId: number): Promise<void>;
}

/** One part of a window to transcribe. */
export interface UploadPart {
  blob: Blob;
  filename: string;
  startMs: number;
  channel: SpoolChannel;
  multichannel?: boolean;
  sampleRate?: number | null;
  durationMs?: number;
}

export interface IngestApi {
  ingestWindow(sid: number, blob: Blob, index: number, filename?: string, windowStartMs?: number,
    channelOpts?: boolean | IngestChannelOpts): Promise<{ turns?: any[] } | undefined>;
}

/** Waits between attempts: 3 tries in all. */
export const DEFAULT_RETRY_DELAYS_MS = [2000, 8000];
export const SPOOL_DEGRADED_MESSAGE =
  "Sutra couldn't save this recording's audio on disk (is it full?), so it's kept in memory until it's transcribed — don't quit Sutra until the notes are written.";

/** Spool ids being transcribed right now (a manual retry skips them), and recordings still capturing. */
export const busyIds = new Set<string>();
export const liveSessions = new Set<number>();

/** The meeting was deleted (or never existed): its audio has nowhere to go. */
export const isSessionGone = (e: unknown) => /session not found/i.test(String((e as any)?.message ?? e));

export function channelOptsFor(p: { channel: SpoolChannel; multichannel?: boolean }): boolean | IngestChannelOpts | undefined {
  if (p.multichannel) return true;
  return p.channel != null ? { channel: p.channel } : undefined;
}

/** A part as the spool stores it. */
export async function toSpoolEntry(p: UploadPart): Promise<SpoolEntryInput> {
  return {
    channel: p.channel, multichannel: p.multichannel || undefined, startMs: p.startMs, filename: p.filename,
    mime: p.blob.type || "audio/wav", sampleRate: p.sampleRate ?? null, durationMs: p.durationMs ?? 0,
    bytes: new Uint8Array(await p.blob.arrayBuffer()),
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type IngestOutcome = { ok: true; turns: any[] } | { ok: false; gone: boolean; reason: string; attempts: number };

/** Transcribe one part, retrying with backoff. Never throws. */
export async function ingestWithRetry(
  api: IngestApi, sessionId: number, index: number, part: UploadPart, delays: readonly number[] = DEFAULT_RETRY_DELAYS_MS,
): Promise<IngestOutcome> {
  let last: unknown = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const res = await api.ingestWindow(sessionId, part.blob, index, part.filename, part.startMs, channelOptsFor(part));
      return { ok: true, turns: res?.turns ?? [] };
    } catch (e) {
      last = e;
      if (isSessionGone(e)) return { ok: false, gone: true, reason: errorText(e), attempts: attempt + 1 };
      if (attempt < delays.length) await sleep(delays[attempt]);
    }
  }
  return { ok: false, gone: false, reason: errorText(last, "Transcription failed."), attempts: delays.length + 1 };
}

export interface UploaderOptions {
  api: IngestApi;
  spool?: AudioSpool | null;
  retryDelaysMs?: readonly number[];
  onTurns?: (turns: any[]) => void;
  /** Live in-flight part count (increments on send, decrements on settle). */
  onInflight?: (n: number) => void;
  /** A part failed every attempt (it stays in the spool, marked failed). `part` says which stretch. */
  onFailed?: (failedParts: number, reason: string, part: UploadPart) => void;
  onNotice?: (message: string) => void;
}

export class WindowUploader {
  private inflight = 0;
  private failedParts = 0;
  private jobs: Promise<boolean>[] = [];
  private spoolBroken = false;

  constructor(private readonly opts: UploaderOptions) {}

  get failed(): number { return this.failedParts; }

  /** Keep a window in progress safe (desktop): never throws, never blocks the audio path. */
  partial(sessionId: number, windowIndex: number, part: number, startMs: number, sampleRate: number, pcm: Int16Array): void {
    const spool = this.opts.spool;
    if (!spool || this.spoolBroken) return;
    void spool.partial(sessionId, windowIndex, part, startMs, sampleRate, pcm).catch((e) => this.degrade(e));
  }

  /** Spool a finished window's parts, then transcribe each. `parts` may be empty (a silent window). */
  sendWindow(sessionId: number, index: number, parts: UploadPart[]): void {
    const ids = this.commit(sessionId, index, parts);
    if (!parts.length) { this.jobs.push(ids.then(() => true)); return; }
    parts.forEach((part, i) => {
      this.bump(1);
      this.jobs.push(this.upload(sessionId, index, part, ids.then((all) => all[i] ?? null)));
    });
  }

  private async commit(sessionId: number, index: number, parts: UploadPart[]): Promise<(string | null)[]> {
    const spool = this.opts.spool;
    if (!spool || this.spoolBroken) return parts.map(() => null);
    try {
      const entries = await Promise.all(parts.map(toSpoolEntry));
      const ids = await spool.commit(sessionId, index, entries);
      return parts.map((_, i) => ids?.[i] ?? null);
    } catch (e) {
      this.degrade(e);
      return parts.map(() => null);
    }
  }

  private async upload(sessionId: number, index: number, part: UploadPart, idP: Promise<string | null>): Promise<boolean> {
    const id = await idP;
    if (id) busyIds.add(id);
    try {
      const r = await ingestWithRetry(this.opts.api, sessionId, index, part, this.opts.retryDelaysMs);
      const spool = this.opts.spool;
      if (r.ok) {
        if (id) void spool?.remove([id]).catch(() => {});
        if (r.turns.length) this.opts.onTurns?.(r.turns);
        return true;
      }
      if (r.gone) { if (id) void spool?.remove([id]).catch(() => {}); return false; }
      this.failedParts += 1;
      if (id) void spool?.update(id, { attempts: r.attempts, lastError: r.reason, failed: true }).catch(() => {});
      this.opts.onFailed?.(this.failedParts, r.reason, part);
      return false;
    } finally {
      if (id) busyIds.delete(id);
      this.bump(-1);
    }
  }

  /** Wait for every part sent so far, but no longer than `deadlineMs`. true = all of them settled. */
  async drain(deadlineMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const all = Promise.allSettled(this.jobs).then(() => true);
    const late = new Promise<boolean>((r) => { timer = setTimeout(() => r(false), deadlineMs); });
    try { return await Promise.race([all, late]); } finally { clearTimeout(timer); }
  }

  /** Everything sent so far, settled: how many parts were transcribed. */
  async settled(): Promise<number> {
    const r = await Promise.all(this.jobs);
    return r.filter(Boolean).length;
  }

  private degrade(e: unknown): void {
    if (this.spoolBroken) return;
    this.spoolBroken = true;
    console.warn("[sutra] pending-audio spool unavailable; keeping audio in memory", e);
    this.opts.onNotice?.(SPOOL_DEGRADED_MESSAGE);
  }

  private bump(d: number): void {
    this.inflight += d;
    this.opts.onInflight?.(this.inflight);
  }
}
