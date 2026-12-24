// Pending audio: every piece of a recording that hasn't been transcribed yet, kept encrypted on this
// computer so a crash, a hung speech engine or a dead battery can't lose it — and deleted the moment
// its transcript is stored. Same encryption as recordingMedia.ts (AES-256-GCM, one key per install,
// sealed with the OS keychain via safeStorage when available), under userData/pending-audio/<session>/:
//   session.json             { sessionId, kind, createdAt, stopped }
//   p-<window>-<part>.enc    the window still being recorded, ~10 s at a time (raw stereo PCM)
//   e-<window>-<ch>.enc      a finished window part, ready to transcribe (WAV / Opus as sent)
//   e-<window>-<ch>.json     its metadata (attempts, last error, failed…)
//   w-<window>.done          transient: the window's parts are all written, its partials can go
// Every file is written to a temp name and renamed into place, so a half-written file never counts.
// A hard kill loses at most the last partial (~10 s). Pure Node (fs + crypto) → unit-tested with a
// temp folder; electron/audioSpoolIpc.ts wires it to the renderer.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PENDING_AUDIO_RETENTION_MS, parseSpoolId, spoolId,
  type SpoolEntryInput, type SpoolEntryMeta, type SpoolListing, type SpoolPartials, type SpoolSessionInfo,
} from "../src/shared/pendingAudio";

export const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
export const MAX_PARTIAL_BYTES = 16 * 1024 * 1024;
const PARTIAL = /^p-(\d{1,7})-(\d{1,5})\.enc$/;
const ENTRY = /^e-(\d{1,7})-([01x])\.json$/;
const DONE = /^w-(\d{1,7})\.done$/;

const posInt = (v: unknown, min = 0): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error("bad pending-audio reference");
  return n;
};

export class AudioSpoolStore {
  constructor(private readonly root: string, private readonly key: Buffer, private readonly now: () => number = Date.now) {}

  // ---- crypto + atomic files ----------------------------------------------------------------------

  private enc(plain: Uint8Array): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([c.update(plain), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]);
  }
  private dec(box: Buffer): Buffer {
    const d = createDecipheriv("aes-256-gcm", this.key, box.subarray(0, 12));
    d.setAuthTag(box.subarray(12, 28));
    return Buffer.concat([d.update(box.subarray(28)), d.final()]);
  }

  /** Temp file + rename: a crash mid-write leaves a .tmp (swept), never a truncated real file. */
  private writeAtomic(file: string, data: Uint8Array | string): void {
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, data, { mode: 0o600 });
    try {
      renameSync(tmp, file);
    } catch (e) {
      // Windows: the target can be briefly held open (antivirus, indexer) — replace it the slow way.
      try { rmSync(file, { force: true }); renameSync(tmp, file); }
      catch { rmSync(tmp, { force: true }); throw e; }
    }
  }

  private dir(session: unknown, create = false): string {
    const d = join(this.root, String(posInt(session, 1)));
    if (create) mkdirSync(d, { recursive: true });
    return d;
  }

  private names(d: string): string[] {
    try { return readdirSync(d); } catch { return []; }
  }

  private readJson<T>(file: string): T | null {
    try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return null; }
  }

  // ---- sessions -------------------------------------------------------------------------------------

  private session(sid: number): SpoolSessionInfo | null {
    const s = this.readJson<SpoolSessionInfo>(join(this.dir(sid), "session.json"));
    return s && s.sessionId === sid ? s : null;
  }

  private ensureSession(sid: number, kind: "meeting" | "mic" = "meeting"): SpoolSessionInfo {
    const d = this.dir(sid, true);
    const s = this.session(sid);
    if (s) return s;
    const fresh: SpoolSessionInfo = { sessionId: sid, kind, createdAt: this.now(), stopped: false };
    this.writeAtomic(join(d, "session.json"), JSON.stringify(fresh));
    return fresh;
  }

  begin(session: unknown, kind: unknown): void {
    this.ensureSession(posInt(session, 1), kind === "mic" ? "mic" : "meeting");
  }

  markStopped(session: unknown): void {
    const sid = posInt(session, 1);
    if (!existsSync(this.dir(sid))) return;
    const s = this.ensureSession(sid);
    if (!s.stopped) this.writeAtomic(join(this.dir(sid), "session.json"), JSON.stringify({ ...s, stopped: true }));
    this.cleanup(sid);
  }

  dropSession(session: unknown): void {
    rmSync(this.dir(session), { recursive: true, force: true });
  }

  /** A stopped session with nothing left to transcribe needs no folder. */
  private cleanup(sid: number): void {
    const d = this.dir(sid);
    const s = this.session(sid);
    if (!s?.stopped) return;
    if (this.names(d).some((n) => PARTIAL.test(n) || ENTRY.test(n) || /^e-.*\.enc$/.test(n))) return;
    rmSync(d, { recursive: true, force: true });
  }

  // ---- writing --------------------------------------------------------------------------------------

  partial(session: unknown, window: unknown, part: unknown, startMs: unknown, sampleRate: unknown, pcm: Uint8Array): void {
    if (!(pcm instanceof Uint8Array) || !pcm.length || pcm.length > MAX_PARTIAL_BYTES) throw new Error("bad audio");
    const sid = posInt(session, 1), w = posInt(window), p = posInt(part);
    this.ensureSession(sid);
    const head = Buffer.from(JSON.stringify({ startMs: Number(startMs) || 0, sampleRate: posInt(sampleRate, 1) }));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(head.length);
    this.writeAtomic(join(this.dir(sid), `p-${w}-${p}.enc`), this.enc(Buffer.concat([len, head, pcm])));
  }

  /** A finished window: write its parts, then drop its partials. Returns the parts' ids, in order. */
  commit(session: unknown, window: unknown, entries: SpoolEntryInput[]): string[] {
    const sid = posInt(session, 1), w = posInt(window);
    if (!Array.isArray(entries) || entries.length > 4) throw new Error("bad window");
    const d = this.dir(sid, true);
    this.ensureSession(sid);
    const ids: string[] = [];
    for (const e of entries) {
      const bytes = e?.bytes;
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_ENTRY_BYTES) throw new Error("bad audio");
      const channel = e.channel === 0 || e.channel === 1 ? e.channel : null;
      const id = spoolId(sid, w, channel);
      const meta: SpoolEntryMeta = {
        id, sessionId: sid, windowIndex: w, channel, multichannel: e.multichannel === true || undefined,
        startMs: Number(e.startMs) || 0, filename: safeName(e.filename, `window-${w}`), mime: safeMime(e.mime),
        sampleRate: Number(e.sampleRate) > 0 ? Number(e.sampleRate) : null, durationMs: Math.max(0, Number(e.durationMs) || 0),
        createdAt: this.now(), attempts: 0, lastError: null, failed: false,
      };
      const base = join(d, `e-${w}-${channel ?? "x"}`);
      // Audio first, metadata last: an entry only exists once both are in place.
      this.writeAtomic(`${base}.enc`, this.enc(bytes));
      this.writeAtomic(`${base}.json`, JSON.stringify(meta));
      ids.push(id);
    }
    // Every part is down; from here the partials are redundant (the marker survives a crash in between).
    this.writeAtomic(join(d, `w-${w}.done`), "");
    this.dropPartials(sid, w);
    rmSync(join(d, `w-${w}.done`), { force: true });
    return ids;
  }

  private dropPartials(sid: number, w: number): void {
    const d = this.dir(sid);
    for (const n of this.names(d)) {
      const m = PARTIAL.exec(n);
      if (m && Number(m[1]) === w) rmSync(join(d, n), { force: true });
    }
  }

  update(id: unknown, patch: { attempts?: unknown; lastError?: unknown; failed?: unknown }): SpoolEntryMeta | null {
    const ref = parseSpoolId(id);
    if (!ref) throw new Error("bad pending-audio id");
    const file = join(this.dir(ref.sessionId), `e-${ref.windowIndex}-${ref.channel ?? "x"}.json`);
    const meta = this.readJson<SpoolEntryMeta>(file);
    if (!meta) return null;
    if (patch.attempts !== undefined) meta.attempts = Math.max(0, Math.round(Number(patch.attempts) || 0));
    if (patch.lastError !== undefined) meta.lastError = patch.lastError == null ? null : String(patch.lastError).slice(0, 500);
    if (patch.failed !== undefined) meta.failed = patch.failed === true;
    this.writeAtomic(file, JSON.stringify(meta));
    return meta;
  }

  remove(ids: unknown): void {
    const touched = new Set<number>();
    for (const id of Array.isArray(ids) ? ids : [ids]) {
      const ref = parseSpoolId(id);
      if (!ref) continue;
      const base = join(this.dir(ref.sessionId), `e-${ref.windowIndex}-${ref.channel ?? "x"}`);
      // Metadata first: a half-removed entry is then just an orphan .enc the next listing clears.
      rmSync(`${base}.json`, { force: true });
      rmSync(`${base}.enc`, { force: true });
      touched.add(ref.sessionId);
    }
    for (const sid of touched) this.cleanup(sid);
  }

  // ---- reading --------------------------------------------------------------------------------------

  read(id: unknown): { meta: SpoolEntryMeta; bytes: Buffer } | null {
    const ref = parseSpoolId(id);
    if (!ref) throw new Error("bad pending-audio id");
    const base = join(this.dir(ref.sessionId), `e-${ref.windowIndex}-${ref.channel ?? "x"}`);
    const meta = this.readJson<SpoolEntryMeta>(`${base}.json`);
    if (!meta) return null;
    try { return { meta, bytes: this.dec(readFileSync(`${base}.enc`)) }; } catch { return null; }
  }

  /** The window still being recorded when the app died, put back together from its partials. */
  readPartials(session: unknown, window: unknown): SpoolPartials | null {
    const sid = posInt(session, 1), w = posInt(window);
    const d = this.dir(sid);
    const parts = this.names(d)
      .map((n) => ({ n, m: PARTIAL.exec(n) }))
      .filter((x) => x.m && Number(x.m[1]) === w)
      .sort((a, b) => Number(a.m![2]) - Number(b.m![2]));
    let startMs = 0, sampleRate = 0;
    const pcm: Buffer[] = [];
    for (const { n } of parts) {
      try {
        const plain = this.dec(readFileSync(join(d, n)));
        const hl = plain.readUInt32BE(0);
        const head = JSON.parse(plain.subarray(4, 4 + hl).toString("utf8"));
        if (!sampleRate) { startMs = Number(head.startMs) || 0; sampleRate = Number(head.sampleRate) || 0; }
        let body = plain.subarray(4 + hl);
        if (body.length % 4) body = body.subarray(0, body.length - (body.length % 4)); // whole stereo frames only
        pcm.push(body);
      } catch { /* unreadable part (cut short / wrong key): skip it, keep the rest */ }
    }
    if (!sampleRate || !pcm.length) return null;
    const all = Buffer.concat(pcm);
    return { startMs, sampleRate, pcm: new Uint8Array(all.buffer, all.byteOffset, all.byteLength) };
  }

  /** Bring one session folder to a consistent state after a crash: finish interrupted commits, drop
   *  half-written leftovers. */
  private repair(sid: number): void {
    const d = this.dir(sid);
    const names = this.names(d);
    for (const n of names) {
      if (n.endsWith(".tmp")) { rmSync(join(d, n), { force: true }); continue; }
      const done = DONE.exec(n);
      if (done) { this.dropPartials(sid, Number(done[1])); rmSync(join(d, n), { force: true }); }
    }
    const now = this.names(d);
    const partialWindows = new Set(now.map((n) => PARTIAL.exec(n)).filter(Boolean).map((m) => Number(m![1])));
    for (const n of now) {
      const enc = /^e-(\d{1,7})-([01x])\.enc$/.exec(n);
      const json = ENTRY.exec(n);
      if (enc && !now.includes(n.replace(/\.enc$/, ".json"))) rmSync(join(d, n), { force: true });
      if (json) {
        const ok = now.includes(n.replace(/\.json$/, ".enc")) && this.readJson(join(d, n));
        // A commit interrupted before its marker: the partials are the whole truth for that window.
        if (!ok || partialWindows.has(Number(json[1]))) {
          rmSync(join(d, n), { force: true });
          rmSync(join(d, n.replace(/\.json$/, ".enc")), { force: true });
        }
      }
    }
  }

  list(session?: unknown): SpoolListing {
    const out: SpoolListing = { sessions: [], entries: [], orphans: [] };
    const only = session == null ? null : posInt(session, 1);
    for (const n of this.names(this.root)) {
      if (!/^\d+$/.test(n)) continue;
      const sid = Number(n);
      if (!(sid > 0) || (only != null && sid !== only)) continue;
      try { this.repair(sid); } catch { /* best effort */ }
      const d = this.dir(sid);
      if (!existsSync(d)) continue;
      const s = this.session(sid) ?? { sessionId: sid, kind: "meeting" as const, createdAt: safeMtime(d), stopped: false };
      out.sessions.push(s);
      const windows = new Set<number>();
      for (const f of this.names(d)) {
        const p = PARTIAL.exec(f);
        if (p) windows.add(Number(p[1]));
        if (ENTRY.test(f)) { const m = this.readJson<SpoolEntryMeta>(join(d, f)); if (m) out.entries.push(m); }
      }
      for (const w of [...windows].sort((a, b) => a - b)) out.orphans.push({ sessionId: sid, windowIndex: w });
    }
    out.entries.sort((a, b) => a.sessionId - b.sessionId || a.windowIndex - b.windowIndex || String(a.channel).localeCompare(String(b.channel)));
    return out;
  }

  /** Delete pending audio older than `maxAgeMs` (never transcribed — e.g. the model was removed). */
  sweep(maxAgeMs = PENDING_AUDIO_RETENTION_MS): number[] {
    const gone: number[] = [];
    for (const n of this.names(this.root)) {
      if (!/^\d+$/.test(n)) continue;
      const d = join(this.root, n);
      const s = this.readJson<SpoolSessionInfo>(join(d, "session.json"));
      const created = s?.createdAt ?? safeMtime(d);
      if (this.now() - created > maxAgeMs) { rmSync(d, { recursive: true, force: true }); gone.push(Number(n)); }
    }
    return gone;
  }
}

function safeMtime(p: string): number {
  try { return statSync(p).mtimeMs; } catch { return 0; }
}
function safeName(v: unknown, fallback: string): string {
  const s = String(v ?? "").replace(/[^\w.-]/g, "").slice(0, 80);
  return s || fallback;
}
function safeMime(v: unknown): string {
  const s = String(v ?? "");
  return /^audio\/[\w.+-]+(;\s*codecs=[\w.+-]+)?$/.test(s) ? s : "audio/wav";
}
