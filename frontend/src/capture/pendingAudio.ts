// Audio still waiting to be transcribed (desktop): the renderer side of the pending-audio spool
// (electron/audioSpool.ts). Audio is kept encrypted on this computer only until its transcript is
// stored, then deleted.
//
//   • desktopSpool()        what recorders write to (via WindowUploader)
//   • recoverPendingAudio() at launch: finish recordings a crash cut short, so their notes appear by themselves
//   • listPending / retryPending / discardPending + PENDING_AUDIO_EVENT   for the UI (Settings, a meeting page)
//
// Recovery, per session: windows that were still being recorded are rebuilt from their ~10 s partials
// and split exactly like a live window; every spooled part is transcribed (with retries; ingest is
// idempotent per session/window/channel, so a part whose text was already stored is safe to replay);
// then a recording that was cut short is closed and its notes written, and a finished one whose
// transcript just grew has its notes refreshed.
import { desktop } from "../desktop/bridge";
import type { SpoolListing, SpoolSessionInfo } from "../shared/pendingAudio";
import type { CaptureWindow } from "./CaptureProvider";
import { windowParts } from "./meetingCapture";
import {
  DEFAULT_RETRY_DELAYS_MS, busyIds, ingestWithRetry, liveSessions, toSpoolEntry,
  type AudioSpool, type IngestApi, type SpoolEntryMeta,
} from "./uploader";

/** Window event: the pending audio changed (a part was spooled, transcribed, failed or discarded). */
export const PENDING_AUDIO_EVENT = "sutra:pending-audio";
/** Shown once after launch when an interrupted recording was finished. */
export const RECOVERED_NOTICE = "Recovered a recording that was interrupted";

export interface PendingPart {
  id: string;
  sessionId: number;
  windowIndex: number;
  /** 0 = your mic, 1 = the call, null = both / mic-only. */
  channel: 0 | 1 | null;
  startMs: number;
  durationMs: number;
  failed: boolean;
  reason: string | null;
}

/** The bridge calls this module needs (desktop.spool) — injectable for tests. */
export interface SpoolBridge {
  begin(sid: number, kind: "meeting" | "mic"): Promise<void>;
  partial(sid: number, w: number, part: number, startMs: number, sampleRate: number, pcm: Uint8Array): Promise<void>;
  commit(sid: number, w: number, entries: Awaited<ReturnType<typeof toSpoolEntry>>[]): Promise<string[]>;
  update(id: string, patch: { attempts?: number; lastError?: string | null; failed?: boolean }): Promise<void>;
  remove(ids: string[]): Promise<void>;
  markStopped(sid: number): Promise<void>;
  dropSession(sid: number): Promise<void>;
  list(sid?: number): Promise<SpoolListing>;
  read(id: string): Promise<{ meta: SpoolEntryMeta; bytes: Uint8Array } | null>;
  readPartials(sid: number, w: number): Promise<{ startMs: number; sampleRate: number; pcm: Uint8Array } | null>;
}

export interface RecoveryApi extends IngestApi {
  closeSession(sid: number): Promise<unknown>;
  processSession(sid: number, projectId?: number | null): Promise<any>;
}

export interface PendingDeps { api: RecoveryApi; spool: SpoolBridge | null; retryDelaysMs?: readonly number[] }

function changed(): void {
  try { window.dispatchEvent(new CustomEvent(PENDING_AUDIO_EVENT)); } catch { /* non-DOM */ }
}

const bridge = (): SpoolBridge | null => (desktop?.spool as SpoolBridge | undefined) ?? null;

/** The spool recorders write to, or null outside the desktop app (memory only there). */
export function desktopSpool(b: SpoolBridge | null = bridge()): AudioSpool | null {
  if (!b) return null;
  return {
    begin: (sid, info) => b.begin(sid, info.kind),
    // A view, not a copy: the IPC layer clones it anyway.
    partial: (sid, w, part, startMs, rate, pcm) => b.partial(sid, w, part, startMs, rate, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)),
    commit: async (sid, w, entries) => { const ids = await b.commit(sid, w, entries); if (entries.length) changed(); return ids; },
    update: async (id, patch) => { await b.update(id, patch); changed(); },
    remove: async (ids) => { await b.remove(ids); changed(); },
    markStopped: (sid) => b.markStopped(sid),
  };
}

async function defaultDeps(): Promise<PendingDeps> {
  const { api } = await import("../local/sutra");
  return { api, spool: bridge() };
}

/** Pending parts (optionally of one meeting), oldest first. Parts of a recording still running are left out. */
export async function listPending(sessionId?: number, deps?: Pick<PendingDeps, "spool">): Promise<PendingPart[]> {
  const spool = deps ? deps.spool : bridge();
  if (!spool) return [];
  const l = await spool.list(sessionId);
  return l.entries
    .filter((e) => !liveSessions.has(e.sessionId))
    .map((e) => ({ id: e.id, sessionId: e.sessionId, windowIndex: e.windowIndex, channel: e.channel, startMs: e.startMs, durationMs: e.durationMs, failed: e.failed, reason: e.lastError }));
}

/** Delete pending parts for good (the user gave up on them). */
export async function discardPending(ids: string[], deps?: Pick<PendingDeps, "spool">): Promise<void> {
  const spool = deps ? deps.spool : bridge();
  if (!spool || !ids.length) return;
  await spool.remove(ids.filter((id) => !busyIds.has(id)));
  changed();
}

/** Drop everything pending for a meeting (e.g. it was deleted). */
export async function dropPendingForSession(sessionId: number): Promise<void> {
  const spool = bridge();
  if (!spool || liveSessions.has(sessionId)) return;
  await spool.dropSession(sessionId).catch(() => {});
  changed();
}

export interface PendingRunResult {
  /** Sessions whose notes were written or refreshed. */
  sessions: number[];
  /** Sessions that had been cut short (crash / kill) and were finished now. */
  recovered: number[];
  transcribed: number;
  failed: number;
}

/** Transcribe pending audio now (optionally one meeting's), then write/refresh the affected notes. */
export async function retryPending(sessionId?: number, deps?: PendingDeps): Promise<PendingRunResult> {
  return serial(async () => run(deps ?? (await defaultDeps()), sessionId, false));
}

/** Launch: finish whatever a crash, kill or power loss left behind. Call BEFORE api.reprocessIncomplete(). */
export async function recoverPendingAudio(deps?: PendingDeps): Promise<PendingRunResult> {
  return serial(async () => run(deps ?? (await defaultDeps()), undefined, true));
}

let chain: Promise<unknown> = Promise.resolve();
/** One pass at a time (a retry clicked during launch recovery waits for it). */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

async function run(deps: PendingDeps, sessionId: number | undefined, atLaunch: boolean): Promise<PendingRunResult> {
  const out: PendingRunResult = { sessions: [], recovered: [], transcribed: 0, failed: 0 };
  const { api, spool } = deps;
  if (!spool) return out;
  const delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let listing = await spool.list(sessionId);
  const idle = (sid: number) => !liveSessions.has(sid);

  // 1. Windows that were still being recorded: rebuild them from their partials into normal parts.
  const orphans = listing.orphans.filter((o) => idle(o.sessionId));
  for (const o of orphans) await rebuildWindow(spool, o.sessionId, o.windowIndex).catch((e) => console.warn("[sutra] rebuilding a cut-short window failed", o, e));
  if (orphans.length) listing = await spool.list(sessionId);

  // 2. Transcribe, session by session, then write the notes.
  const sessions = new Map<number, SpoolSessionInfo>(listing.sessions.filter((s) => idle(s.sessionId)).map((s) => [s.sessionId, s]));
  for (const e of listing.entries) {
    if (idle(e.sessionId) && !sessions.has(e.sessionId)) sessions.set(e.sessionId, { sessionId: e.sessionId, kind: "meeting", createdAt: e.createdAt, stopped: true });
  }
  for (const s of [...sessions.values()].sort((a, b) => a.createdAt - b.createdAt)) {
    const sid = s.sessionId;
    let got = 0, gone = false;
    for (const e of listing.entries.filter((x) => x.sessionId === sid && !busyIds.has(x.id))) {
      const r = await spool.read(e.id).catch(() => null);
      if (!r) { await spool.remove([e.id]).catch(() => {}); continue; } // unreadable: it can never be transcribed
      busyIds.add(e.id);
      try {
        // A part that already failed every attempt gets one more try per launch, not a full round.
        const tries = atLaunch && e.failed ? [] : delays;
        const res = await ingestWithRetry(api, sid, e.windowIndex, {
          blob: new Blob([r.bytes as BlobPart], { type: e.mime }), filename: e.filename, startMs: e.startMs,
          channel: e.channel, multichannel: e.multichannel,
        }, tries);
        if (res.ok) { await spool.remove([e.id]).catch(() => {}); got++; out.transcribed++; }
        else if (res.gone) { gone = true; break; }
        else { out.failed++; await spool.update(e.id, { attempts: e.attempts + res.attempts, lastError: res.reason, failed: true }).catch(() => {}); }
      } finally {
        busyIds.delete(e.id);
      }
    }
    if (gone) { await spool.dropSession(sid).catch(() => {}); continue; } // the meeting was deleted
    try {
      // Cut short: the recorder never closed it or wrote its notes. Finished but grown: refresh them.
      if (!s.stopped) await api.closeSession(sid).catch(() => {});
      if (!s.stopped || got > 0) {
        await api.processSession(sid);
        out.sessions.push(sid);
        if (!s.stopped) out.recovered.push(sid);
      }
    } catch (e) {
      console.warn("[sutra] writing notes for recovered audio failed", sid, e);
    }
    await spool.markStopped(sid).catch(() => {});
  }
  changed();
  return out;
}

/** Partials → the same parts a live window would have produced → committed (which drops the partials). */
async function rebuildWindow(spool: SpoolBridge, sid: number, index: number): Promise<void> {
  const p = await spool.readPartials(sid, index);
  if (!p || p.pcm.byteLength < 4) { await spool.commit(sid, index, []); return; }
  const bytes = p.pcm.byteLength - (p.pcm.byteLength % 4);
  const pcm = new Int16Array(p.pcm.buffer.slice(p.pcm.byteOffset, p.pcm.byteOffset + bytes));
  const w: CaptureWindow = { pcm, sampleRate: p.sampleRate, channels: 2, index };
  const entries = await Promise.all(windowParts(w, p.startMs, "split").map(toSpoolEntry));
  await spool.commit(sid, index, entries);
}
