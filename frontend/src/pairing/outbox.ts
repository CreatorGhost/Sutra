// Recordings waiting on the phone for the Mac. When paired, the recorder never depends on the Mac being
// reachable: each window is sealed with the pairing's storage key and written to app-private storage
// FIRST, and a single worker sends windows to the Mac in order, deleting each one the moment it's
// transcribed — audio is kept only until it's transcribed. When a closed recording has nothing left to
// send, the notes are written (through the Mac) and the finished meeting, without audio, is copied to
// the Mac.
//
// The window being recorded is kept too: the recorder's ~1 s chunks are sealed one by one into a
// `part-<window>` folder as they arrive (liveSpool), so an app kill loses a second or so, not the window.
// The finished window replaces its part; recover() turns parts left by a kill into windows.
//
// What a failure means decides what happens next (classifyError):
//  - the audio itself is bad (unreadable format, no audio, can't be decrypted): a few quick tries, then
//    the window is marked failed — kept until the user retries or deletes it;
//  - the computer isn't ready (speech model loading, app starting): stop sending until it says it is;
//  - anything else (timeouts, restarts, a flaky relay): not the audio's fault — back off 10 s, 30 s,
//    2 min, … 15 min without using up tries, and give up only after a day.
// Notes that fail are retried with backoff too, and after a few tries shown as failed with a retry.
//
//   sutra-queue/<sessionId>/session.json      { closed, processed, synced, syncAttempts, notes… }
//   sutra-queue/<sessionId>/<window>.bin      sealed audio          (written first, deleted last)
//   sutra-queue/<sessionId>/<window>.json     { filename, mime, windowStartMs, attempts, error, failed, … }
//   sutra-queue/<sessionId>/part-<window>/    meta.json + <n>.seg, each a sealed chunk of the live window
import { Directory, Filesystem } from "@capacitor/filesystem";
import { b64u, fromB64u, fromUtf8, openAtRest, sealAtRest, utf8 } from "../shared/pairing/crypto";

/** The little filesystem the queue needs (Capacitor on the phone, in-memory in tests). */
export interface QueueFs {
  write(path: string, data: Uint8Array): Promise<void>;
  read(path: string): Promise<Uint8Array>;
  /** Entry names in a directory; [] when it doesn't exist. */
  list(dir: string): Promise<string[]>;
  remove(path: string): Promise<void>;
  removeDir(dir: string): Promise<void>;
}

export interface OutboxDeps {
  fs: QueueFs;
  storageKey(): Promise<string | null>;
  /** True while the Mac is connected and its speech engine is ready. */
  ready(): boolean;
  ingest(sessionId: number, blob: Blob, windowIndex: number, filename: string, windowStartMs: number): Promise<any>;
  process(sessionId: number): Promise<any>;
  /** A session's conversations, and whether each has its notes (only those are copied to the Mac). */
  conversations(sessionId: number): Promise<{ id: number; finished: boolean }[]>;
  sync(conversationId: number): Promise<void>;
  /** Spacing of the quick retries for audio that looks bad (tests shorten it). */
  retryDelayMs?: number;
  /** An AI engine is ready on the computer, so notes can be written (default: yes). */
  notesReady?(): boolean;
  /** Start uploading a window ahead of its turn, while the one before it is transcribed. Best effort. */
  preupload?(blob: Blob): Promise<unknown>;
  /** A request failed because the computer isn't ready yet; `error` says what it said. */
  onNotReady?(error: string): void;
  now?(): number;
}

export type OutboxEvent =
  | { t: "ingested"; sessionId: number; windowIndex: number; result: any }
  | { t: "processed"; sessionId: number; result: any }
  | { t: "failed"; sessionId: number; windowIndex: number; error: string }
  /** Not the audio's fault: it will be sent again at `nextAt` (ms epoch). */
  | { t: "retrying"; sessionId: number; windowIndex: number; error: string; nextAt: number }
  /** Writing the notes failed several times; the recording waits for Retry in Settings → Your Mac. */
  | { t: "notesFailed"; sessionId: number; error: string }
  | { t: "changed" };

export interface QueueStats {
  /** Recordings not yet turned into notes. */
  recordings: number;
  /** Audio windows still waiting for the Mac. */
  windows: number;
  /** Windows the Mac couldn't transcribe after several tries (kept until retried or discarded). */
  failed: number;
  /** Recordings whose notes couldn't be written after several tries (kept until retried). */
  notesFailed: number;
}

/** One recording waiting on the phone (Outbox.recordings(), read-only). */
export interface QueueRecording {
  sessionId: number;
  /** When its first part was recorded (ms epoch), when known. */
  startedMs: number | null;
  parts: number;
  waiting: number;
  failed: number;
  notesFailed: boolean;
  processed: boolean;
  /** Still being recorded. */
  live: boolean;
  /** The next try after a failure (ms epoch). */
  nextAt: number | null;
  error: string | null;
}

/** Tries for audio that looks bad before it's marked failed. */
export const MAX_ATTEMPTS = 3;
/** Waits after failures that aren't the audio's fault (the last one repeats). */
export const TRANSIENT_BACKOFF_MS = [10_000, 30_000, 120_000, 300_000, 900_000];
/** A window that has failed for reasons other than its audio for this long is marked failed. */
export const GIVE_UP_MS = 24 * 3600_000;
/** Tries at writing a recording's notes before it's shown as failed, and the waits between them. */
export const NOTES_MAX_ATTEMPTS = 4;
export const NOTES_BACKOFF_MS = [30_000, 120_000, 600_000];
const ROOT = "sutra-queue";

export type ErrorKind = "permanent" | "not_ready" | "transient";

/** What a failed send says about the window. Matches what any Mac version says (its messages are the
 *  only signal an older one gives). */
export function classifyError(message: string): ErrorKind {
  const m = message.toLowerCase();
  if (/audio format|couldn't read (this|the) recording|couldn't decode|decrypt|no audio|bad audio|too large|session not found/.test(m)) return "permanent";
  if (/^on your (mac|computer):|isn't fully running|speech (engine|model)? ?(isn't|is not|not) ready|still downloading/.test(m)) return "not_ready";
  return "transient";
}

export const transientDelay = (n: number) => TRANSIENT_BACKOFF_MS[Math.min(Math.max(n, 0), TRANSIENT_BACKOFF_MS.length - 1)];

interface WindowMeta {
  index: number; filename: string; mime: string; windowStartMs: number;
  /** Failures blamed on the audio (up to MAX_ATTEMPTS). */
  attempts: number;
  error: string | null;
  failed: boolean;
  /** Failures that weren't the audio's fault, when the first one was, and when to try again. */
  retries?: number;
  firstErrorAt?: number | null;
  lastErrorAt?: number | null;
  nextAt?: number | null;
}
interface SessionMeta {
  closed: boolean; processed: boolean; synced: number[]; syncAttempts: Record<string, number>;
  notesAttempts?: number; notesError?: string | null; notesNextAt?: number | null; notesLastAt?: number | null; notesFailed?: boolean;
}
interface PartMeta { mime: string; windowStartMs: number }
const NEW_SESSION: SessionMeta = { closed: false, processed: false, synced: [], syncAttempts: {} };

/** Where the recorder's chunks for the window in progress go (see lib/capture.ts). */
export interface WindowSpool {
  append(index: number, chunk: Blob, info: PartMeta): void;
  /** The window had nothing worth keeping (silence): forget its chunks. */
  discard(index: number): void;
}

const dirOf = (sid: number) => `${ROOT}/${sid}`;
const partDir = (sid: number, index: number) => `${dirOf(sid)}/part-${index}`;
const msg = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);
const extFor = (mime: string) => (mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "m4a" : "webm");

type Step = "sent" | "failed" | "lost" | "later";

export class Outbox {
  private running: Promise<void> | null = null;
  private again = false;
  private lock: Promise<unknown> = Promise.resolve();
  private live = new Set<number>();
  private lastBegun: number | null = null;
  private listeners = new Set<(e: OutboxEvent) => void>();
  private wake: { timer: ReturnType<typeof setTimeout>; at: number } | null = null;
  /** Backoff waits for errors before this moment are skipped (the computer came back, or "Send now"). */
  private resetAt = 0;
  private spoolChains = new Map<number, Promise<void>>();
  private partSeq = new Map<string, number>();

  constructor(private readonly deps: OutboxDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  subscribe(fn: (e: OutboxEvent) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** A recording started: its queue stays open (recovery won't close it) until closeSession. */
  begin(sessionId: number): void { this.live.add(sessionId); this.lastBegun = sessionId; }

  /** Seal one window and write it to disk — before anything else happens to it. Replaces the window's
   *  part (its chunks saved while it was recorded). */
  async enqueue(sessionId: number, windowIndex: number, blob: Blob, meta: { filename: string; windowStartMs: number }): Promise<void> {
    const key = await this.deps.storageKey();
    if (!key) throw new Error("This phone isn't paired with a Mac.");
    const sealed = await sealAtRest(key, new Uint8Array(await blob.arrayBuffer()));
    const w: WindowMeta = { index: windowIndex, filename: meta.filename, mime: blob.type, windowStartMs: meta.windowStartMs, attempts: 0, error: null, failed: false };
    await this.locked(async () => {
      if (!(await this.readSession(sessionId))) await this.writeJson(`${dirOf(sessionId)}/session.json`, NEW_SESSION);
      // Audio first, then its metadata: a crash in between leaves an orphan .bin that recover() resolves.
      await this.deps.fs.write(`${dirOf(sessionId)}/${windowIndex}.bin`, sealed);
      await this.writeJson(`${dirOf(sessionId)}/${windowIndex}.json`, w);
    });
    // The whole window is safe now: its part (once every chunk already handed over is written) can go.
    await this.spoolChains.get(sessionId)?.catch(() => {});
    this.partSeq.delete(`${sessionId}/${windowIndex}`);
    await this.deps.fs.removeDir(partDir(sessionId, windowIndex));
    this.emit({ t: "changed" });
    void this.drain();
  }

  /** Where the recording that began last saves its chunks as they're recorded; null when none is live. */
  liveSpool(): WindowSpool | null {
    const sid = this.lastBegun;
    if (sid === null || !this.live.has(sid)) return null;
    const keyP = this.deps.storageKey();
    const op = (fn: (key: string) => Promise<void>) => {
      const prev = this.spoolChains.get(sid) ?? Promise.resolve();
      const next = prev.then(async () => {
        const key = await keyP;
        if (key) await fn(key);
      }).catch((e) => console.warn("[outbox] couldn't save part of the recording", msg(e)));
      this.spoolChains.set(sid, next);
    };
    return {
      append: (index, chunk, info) => op(async (key) => {
        const k = `${sid}/${index}`;
        const seq = this.partSeq.get(k) ?? 0;
        if (seq === 0) await this.writeJson(`${partDir(sid, index)}/meta.json`, info);
        await this.deps.fs.write(`${partDir(sid, index)}/${seq}.seg`, await sealAtRest(key, new Uint8Array(await chunk.arrayBuffer())));
        this.partSeq.set(k, seq + 1);
      }),
      discard: (index) => op(async () => {
        this.partSeq.delete(`${sid}/${index}`);
        await this.deps.fs.removeDir(partDir(sid, index));
      }),
    };
  }

  /** The recording stopped: once its windows are sent, write its notes. (Nothing was queued for a
   *  recording too quiet to produce a window — there's nothing to do then.) */
  async closeSession(sessionId: number): Promise<void> {
    this.live.delete(sessionId);
    if (this.lastBegun === sessionId) this.lastBegun = null;
    await this.spoolChains.get(sessionId)?.catch(() => {});
    this.spoolChains.delete(sessionId);
    if (!(await this.readSession(sessionId))) {
      // No window was kept; a part can only hold silence the recorder dropped.
      if ((await this.deps.fs.list(dirOf(sessionId))).length) await this.deps.fs.removeDir(dirOf(sessionId));
      return;
    }
    await this.patchSession(sessionId, { closed: true });
    this.emit({ t: "changed" });
    void this.drain();
  }

  /** App start: recordings cut short (app killed mid-recording) are closed so they still get notes —
   *  the window that was being recorded included (from its saved chunks). Leftovers of a crash between
   *  two writes are tidied. Returns the sessions it closed. */
  async recover(): Promise<number[]> {
    const closed: number[] = [];
    const key = await this.deps.storageKey();
    for (const sid of await this.sessionIds()) {
      if (this.live.has(sid)) continue;
      if (key) await this.locked(() => this.tidy(sid, key));
      const s = await this.readSession(sid);
      const windows = await this.windows(sid);
      if (!s && !windows.length) {
        // Killed before a single window was kept: nothing to send or write notes for.
        await this.locked(() => this.deps.fs.removeDir(dirOf(sid)));
        closed.push(sid);
        continue;
      }
      if (!s || !s.closed) { await this.patchSession(sid, { closed: true }); closed.push(sid); }
    }
    if (closed.length) this.emit({ t: "changed" });
    return closed;
  }

  /** Still waiting for the Mac (audio to send, or notes not written yet). */
  async isWaiting(sessionId: number): Promise<boolean> {
    const s = await this.readSession(sessionId);
    if (!s) return false;
    return !s.processed || (await this.windows(sessionId)).some((w) => !w.failed);
  }

  async stats(): Promise<QueueStats> {
    const out: QueueStats = { recordings: 0, windows: 0, failed: 0, notesFailed: 0 };
    for (const sid of await this.sessionIds()) {
      const s = await this.readSession(sid);
      const ws = await this.windows(sid);
      const waiting = ws.filter((w) => !w.failed).length;
      out.windows += waiting;
      out.failed += ws.length - waiting;
      if (waiting || (s && !s.processed)) out.recordings++;
      if (s?.notesFailed && !s.processed) out.notesFailed++;
    }
    return out;
  }

  /** Read-only: each recording still waiting, for the phone's send-queue sheet — its parts, how many
   *  failed, whether its notes failed, when it will be tried next, and whether the worker is busy now. */
  async recordings(): Promise<QueueRecording[]> {
    const out: QueueRecording[] = [];
    for (const sid of await this.sessionIds()) {
      const s = await this.readSession(sid);
      const ws = await this.windows(sid);
      const waiting = ws.filter((w) => !w.failed);
      if (!waiting.length && !ws.length && s?.processed) continue;
      const next = [...waiting.map((w) => w.nextAt ?? 0), s?.notesNextAt ?? 0].filter((n) => n > 0);
      out.push({
        sessionId: sid,
        startedMs: ws.length ? Math.min(...ws.map((w) => w.windowStartMs)) : null,
        parts: ws.length,
        waiting: waiting.length,
        failed: ws.length - waiting.length,
        notesFailed: !!s?.notesFailed && !s?.processed,
        processed: !!s?.processed,
        live: this.live.has(sid),
        nextAt: next.length ? Math.min(...next) : null,
        error: ws.find((w) => w.error)?.error ?? s?.notesError ?? null,
      });
    }
    return out;
  }

  /** Read-only: is the worker sending right now? */
  busy(): boolean { return !!this.running; }

  /** Give windows that failed another go. */
  async retryFailed(): Promise<void> {
    await this.forFailed((sid, w) => this.locked(() => this.writeJson(`${dirOf(sid)}/${w.index}.json`, {
      ...w, attempts: 0, error: null, failed: false, retries: 0, firstErrorAt: null, lastErrorAt: null, nextAt: null,
    })));
    void this.nudge();
  }

  /** Give recordings whose notes failed another go. */
  async retryNotes(): Promise<void> {
    for (const sid of await this.sessionIds()) {
      const s = await this.readSession(sid);
      if (s?.notesFailed || s?.notesAttempts) await this.patchSession(sid, { notesFailed: false, notesAttempts: 0, notesError: null, notesNextAt: null });
    }
    this.emit({ t: "changed" });
    await this.nudge();
  }

  /** Delete windows the Mac couldn't transcribe (their audio is gone for good). */
  async discardFailed(): Promise<void> {
    await this.forFailed((sid, w) => this.removeWindow(sid, w.index));
    void this.drain();
  }

  /** Forget everything waiting (unpairing). */
  async clear(): Promise<void> {
    // Callers drop the Mac first, so a running worker stops at its next step; let it, then wipe.
    if (this.running) await this.running;
    this.clearWake();
    await this.locked(() => this.deps.fs.removeDir(ROOT));
    this.partSeq.clear();
    this.emit({ t: "changed" });
  }

  /** Send now, skipping any backoff wait (the computer just came back, or the user asked). */
  nudge(): Promise<void> {
    this.resetAt = this.now();
    return this.drain();
  }

  /** Send what's waiting. One worker: a call while it runs makes it go round once more, and the
   *  returned promise settles when the worker is idle. */
  drain(): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do { this.again = false; await this.runOnce(); } while (this.again && this.deps.ready());
      } catch (e) {
        console.warn("[outbox] drain stopped", msg(e));
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  // ---- worker ----

  private async runOnce(): Promise<void> {
    if (!this.deps.ready()) return;
    const key = await this.deps.storageKey();
    if (!key) return;
    for (const sid of await this.sessionIds()) {
      if (!(await this.drainSession(sid, key))) return; // lost the Mac, or waiting out a backoff
    }
  }

  /** False to stop everything (the Mac went away, or a window waits out a backoff); true otherwise. */
  private async drainSession(sid: number, key: string): Promise<boolean> {
    const list = await this.windows(sid);
    for (let i = 0; i < list.length; i++) {
      const w = list[i];
      if (w.failed) continue;
      // Two deep: the next window goes up while this one is transcribed.
      const next = list.slice(i + 1).find((x) => !x.failed && !this.waiting(x));
      if (next && this.deps.preupload) void this.preupload(sid, next, key);
      const step = await this.sendWindow(sid, w, key);
      if (step === "lost" || step === "later") return false;
    }
    const s = await this.readSession(sid);
    if (!s?.closed || (await this.windows(sid)).some((w) => !w.failed)) return true;

    if (!s.processed) {
      if (!this.deps.ready()) return false;
      if (s.notesFailed) return true;                                  // waits for Retry
      if (this.deps.notesReady && !this.deps.notesReady()) return true; // the runtime drains when an engine is ready
      if (s.notesNextAt && s.notesNextAt > this.now() && (s.notesLastAt ?? 0) > this.resetAt) { this.wakeAt(s.notesNextAt); return true; }
      let result: any;
      try { result = await this.deps.process(sid); }
      catch (e) {
        if (!this.deps.ready()) return false;
        const n = (s.notesAttempts ?? 0) + 1;
        const failed = n >= NOTES_MAX_ATTEMPTS;
        const nextAt = this.now() + NOTES_BACKOFF_MS[Math.min(n - 1, NOTES_BACKOFF_MS.length - 1)];
        console.warn("[outbox] writing notes failed", sid, msg(e));
        await this.patchSession(sid, { notesAttempts: n, notesError: msg(e), notesLastAt: this.now(), notesNextAt: failed ? null : nextAt, notesFailed: failed });
        if (failed) this.emit({ t: "notesFailed", sessionId: sid, error: msg(e) });
        else this.wakeAt(nextAt);
        this.emit({ t: "changed" });
        return true;
      }
      // Notes are written conversation by conversation; if the Mac dropped half-way, redo the rest later.
      if (!this.deps.ready()) return false;
      await this.patchSession(sid, { processed: true, notesAttempts: 0, notesError: null, notesNextAt: null, notesFailed: false });
      this.emit({ t: "processed", sessionId: sid, result });
    }

    const convs = await this.deps.conversations(sid);
    let syncFailed = false;
    for (const c of convs) {
      const cur = (await this.readSession(sid)) ?? NEW_SESSION;
      if (!c.finished || cur.synced.includes(c.id) || (cur.syncAttempts[c.id] ?? 0) >= MAX_ATTEMPTS) continue;
      if (!this.deps.ready()) return false;
      try {
        await this.deps.sync(c.id);
        await this.patchSession(sid, (m) => ({ synced: [...m.synced, c.id] }));
      } catch (e) {
        if (!this.deps.ready()) return false;
        console.warn("[outbox] copying a meeting to the Mac failed", c.id, msg(e));
        await this.patchSession(sid, (m) => ({ syncAttempts: { ...m.syncAttempts, [c.id]: (m.syncAttempts[c.id] ?? 0) + 1 } }));
        syncFailed = true;
      }
    }
    if (syncFailed) this.wakeAt(this.now() + 60_000); // try the copy again in a minute
    // Done when every conversation is on the Mac (or gave up) and no audio is left. A conversation
    // whose notes failed keeps the (audio-free) entry, so it's copied once the user retries it.
    const end = (await this.readSession(sid)) ?? NEW_SESSION;
    const settled = convs.every((c) => end.synced.includes(c.id) || (end.syncAttempts[c.id] ?? 0) >= MAX_ATTEMPTS);
    if (settled && !(await this.windows(sid)).length) {
      await this.locked(() => this.deps.fs.removeDir(dirOf(sid)));
      this.emit({ t: "changed" });
    }
    return true;
  }

  /** In a backoff wait that hasn't been cut short. */
  private waiting(w: WindowMeta): boolean {
    return !!w.nextAt && w.nextAt > this.now() && (w.lastErrorAt ?? 0) > this.resetAt;
  }

  private async preupload(sid: number, w: WindowMeta, key: string): Promise<void> {
    try {
      const audio = await openAtRest(key, await this.deps.fs.read(`${dirOf(sid)}/${w.index}.bin`));
      await this.deps.preupload!(new Blob([audio as Uint8Array<ArrayBuffer>], { type: w.mime }));
    } catch { /* it'll go up with its own turn */ }
  }

  private async sendWindow(sid: number, w: WindowMeta, key: string): Promise<Step> {
    for (;;) {
      if (!this.deps.ready()) return "lost";
      if (this.waiting(w)) { this.wakeAt(w.nextAt!); return "later"; }
      let audio: Uint8Array;
      try {
        audio = await openAtRest(key, await this.deps.fs.read(`${dirOf(sid)}/${w.index}.bin`));
      } catch {
        if (!(await this.deps.fs.list(dirOf(sid))).includes(`${w.index}.bin`)) {
          // Metadata without audio: a crash while deleting a window that was already transcribed.
          await this.locked(() => this.deps.fs.remove(`${dirOf(sid)}/${w.index}.json`));
          this.emit({ t: "changed" });
          return "sent";
        }
        return this.fail(sid, w, "This part of the recording couldn't be decrypted on this phone.");
      }
      try {
        const result = await this.deps.ingest(sid, new Blob([audio as Uint8Array<ArrayBuffer>], { type: w.mime }), w.index, w.filename, w.windowStartMs);
        // Transcribed: the audio goes now, and the session needs (re)processing.
        await this.locked(async () => {
          await this.removeWindowUnlocked(sid, w.index);
          await this.patchSessionUnlocked(sid, { processed: false });
        });
        this.emit({ t: "ingested", sessionId: sid, windowIndex: w.index, result });
        this.emit({ t: "changed" });
        return "sent";
      } catch (e) {
        if (!this.deps.ready()) return "lost"; // the Mac went away mid-request: not this window's fault
        const error = msg(e);
        const kind = classifyError(error);
        if (kind === "permanent") {
          w.attempts++;
          w.error = error;
          if (w.attempts >= MAX_ATTEMPTS) return this.fail(sid, w, error);
          await this.locked(() => this.writeJson(`${dirOf(sid)}/${w.index}.json`, w));
          await new Promise((r) => setTimeout(r, (this.deps.retryDelayMs ?? 2_000) * w.attempts));
          continue;
        }
        // Not the audio's fault: wait and try again, without using up its tries.
        const now = this.now();
        w.error = error;
        w.retries = (w.retries ?? 0) + 1;
        w.firstErrorAt ??= now;
        w.lastErrorAt = now;
        if (now - w.firstErrorAt > GIVE_UP_MS) return this.fail(sid, w, error);
        w.nextAt = now + transientDelay(w.retries - 1);
        await this.locked(() => this.writeJson(`${dirOf(sid)}/${w.index}.json`, w));
        if (kind === "not_ready") this.deps.onNotReady?.(error);
        this.emit({ t: "retrying", sessionId: sid, windowIndex: w.index, error, nextAt: w.nextAt });
        this.wakeAt(w.nextAt);
        return "later";
      }
    }
  }

  private async fail(sid: number, w: WindowMeta, error: string): Promise<Step> {
    w.error = error;
    w.failed = true;
    w.nextAt = null;
    await this.locked(() => this.writeJson(`${dirOf(sid)}/${w.index}.json`, w));
    this.emit({ t: "failed", sessionId: sid, windowIndex: w.index, error });
    this.emit({ t: "changed" });
    return "failed";
  }

  /** Drain again at `at` (the earliest wanted wins). */
  private wakeAt(at: number): void {
    if (this.wake && this.wake.at <= at) return;
    this.clearWake();
    const timer = setTimeout(() => { this.wake = null; void this.drain(); }, Math.max(0, at - this.now()));
    this.wake = { timer, at };
  }

  private clearWake(): void {
    if (this.wake) { clearTimeout(this.wake.timer); this.wake = null; }
  }

  /** After a crash: parts become windows, audio without metadata (already sent) and metadata without
   *  audio go. Call under the lock, for a session that isn't recording. */
  private async tidy(sid: number, key: string): Promise<void> {
    const dir = dirOf(sid);
    const names = await this.deps.fs.list(dir);
    const has = new Set(names);
    for (const name of names) {
      const m = /^part-(\d+)$/.exec(name);
      if (!m) continue;
      const index = Number(m[1]);
      const pdir = `${dir}/${name}`;
      // Its finished window was saved before the part could be removed: the window wins.
      if (has.has(`${index}.json`) && has.has(`${index}.bin`)) { await this.deps.fs.removeDir(pdir); continue; }
      const segs = (await this.deps.fs.list(pdir)).filter((n) => /^\d+\.seg$/.test(n)).sort((a, b) => parseInt(a) - parseInt(b));
      const pieces: Uint8Array[] = [];
      for (const seg of segs) {
        // A chunk cut off by the kill can't be opened; what came before it is still good audio.
        try { pieces.push(await openAtRest(key, await this.deps.fs.read(`${pdir}/${seg}`))); } catch { break; }
      }
      if (pieces.length) {
        const info = (await this.readJson<PartMeta>(`${pdir}/meta.json`)) ?? { mime: "audio/webm", windowStartMs: this.now() };
        const plain = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
        let o = 0;
        for (const p of pieces) { plain.set(p, o); o += p.length; }
        if (!has.has("session.json")) await this.writeJson(`${dir}/session.json`, NEW_SESSION);
        await this.deps.fs.write(`${dir}/${index}.bin`, await sealAtRest(key, plain));
        const w: WindowMeta = { index, filename: `window-${index}.${extFor(info.mime)}`, mime: info.mime, windowStartMs: info.windowStartMs, attempts: 0, error: null, failed: false };
        await this.writeJson(`${dir}/${index}.json`, w);
        has.add(`${index}.bin`).add(`${index}.json`).add("session.json");
      }
      await this.deps.fs.removeDir(pdir);
    }
    for (const name of names) {
      const m = /^(\d+)\.(bin|json)$/.exec(name);
      if (!m) continue;
      const other = `${m[1]}.${m[2] === "bin" ? "json" : "bin"}`;
      if (!has.has(other)) await this.deps.fs.remove(`${dir}/${name}`);
    }
  }

  // ---- storage ----

  private emit(e: OutboxEvent): void {
    for (const fn of [...this.listeners]) { try { fn(e); } catch { /* listener bug */ } }
  }

  /** Serialize metadata read-modify-writes (the recorder and the worker touch the same files). */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  private async sessionIds(): Promise<number[]> {
    return (await this.deps.fs.list(ROOT)).map(Number).filter((n) => Number.isInteger(n)).sort((a, b) => a - b);
  }

  private async windows(sid: number): Promise<WindowMeta[]> {
    const names = (await this.deps.fs.list(dirOf(sid))).filter((n) => /^\d+\.json$/.test(n));
    const metas = await Promise.all(names.map((n) => this.readJson<WindowMeta>(`${dirOf(sid)}/${n}`)));
    return metas.filter((m): m is WindowMeta => !!m).sort((a, b) => a.index - b.index);
  }

  private readSession(sid: number): Promise<SessionMeta | null> {
    return this.readJson<SessionMeta>(`${dirOf(sid)}/session.json`);
  }

  private patchSession(sid: number, patch: Partial<SessionMeta> | ((m: SessionMeta) => Partial<SessionMeta>)): Promise<void> {
    return this.locked(() => this.patchSessionUnlocked(sid, patch));
  }

  private async patchSessionUnlocked(sid: number, patch: Partial<SessionMeta> | ((m: SessionMeta) => Partial<SessionMeta>)): Promise<void> {
    const cur = (await this.readSession(sid)) ?? NEW_SESSION;
    await this.writeJson(`${dirOf(sid)}/session.json`, { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) });
  }

  private removeWindow(sid: number, index: number): Promise<void> {
    return this.locked(() => this.removeWindowUnlocked(sid, index));
  }

  private async removeWindowUnlocked(sid: number, index: number): Promise<void> {
    // Metadata first: a crash in between leaves audio without metadata, which recover() deletes —
    // never metadata without audio (a phantom window that "couldn't be transcribed").
    await this.deps.fs.remove(`${dirOf(sid)}/${index}.json`);
    await this.deps.fs.remove(`${dirOf(sid)}/${index}.bin`);
  }

  private async forFailed(fn: (sid: number, w: WindowMeta) => Promise<void>): Promise<void> {
    for (const sid of await this.sessionIds()) {
      for (const w of await this.windows(sid)) if (w.failed) await fn(sid, w);
    }
    this.emit({ t: "changed" });
  }

  private async readJson<T>(path: string): Promise<T | null> {
    try { return JSON.parse(fromUtf8(await this.deps.fs.read(path))) as T; } catch { return null; }
  }

  private writeJson(path: string, value: unknown): Promise<void> {
    return this.deps.fs.write(path, utf8(JSON.stringify(value)));
  }
}

// ---- Capacitor storage (app-private, excluded from backups) ----

const toB64 = (b: Uint8Array) => { const s = b64u(b).replace(/-/g, "+").replace(/_/g, "/"); return s + "===".slice((s.length + 3) % 4); };

export const capacitorQueueFs: QueueFs = {
  async write(path, data) {
    await Filesystem.writeFile({ path, data: toB64(data), directory: Directory.Data, recursive: true });
  },
  async read(path) {
    const r = await Filesystem.readFile({ path, directory: Directory.Data });
    return typeof r.data === "string" ? fromB64u(r.data) : new Uint8Array(await r.data.arrayBuffer());
  },
  async list(dir) {
    try { return (await Filesystem.readdir({ path: dir, directory: Directory.Data })).files.map((f) => f.name); }
    catch { return []; }
  },
  async remove(path) {
    try { await Filesystem.deleteFile({ path, directory: Directory.Data }); } catch { /* already gone */ }
  },
  async removeDir(dir) {
    try { await Filesystem.rmdir({ path: dir, directory: Directory.Data, recursive: true }); } catch { /* already gone */ }
  },
};
