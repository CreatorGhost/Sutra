// The pending-audio spool against a real temp folder: encrypted at rest, atomic writes, crash recovery
// (interrupted commits, half-written files, windows cut short), cleanup and the retention sweep.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { AudioSpoolStore } from "../audioSpool";

const roots: string[] = [];
function store(now = () => Date.now()) {
  const root = mkdtempSync(join(tmpdir(), "sutra-spool-"));
  roots.push(root);
  return { root, s: new AudioSpoolStore(root, randomBytes(32), now) };
}
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

const wav = (n: number, fill = 7) => new Uint8Array(n).fill(fill);
const entry = (channel: 0 | 1 | null, bytes = wav(100)) => ({ channel, startMs: 1000, filename: "window-0-me.wav", mime: "audio/wav", sampleRate: 16000, durationMs: 30000, bytes });

describe("AudioSpoolStore", () => {
  it("keeps a window encrypted until it's removed, with what's needed to re-ingest it", () => {
    const { root, s } = store();
    s.begin(5, "meeting");
    const [a, b] = s.commit(5, 3, [entry(0, wav(64, 42)), entry(1)]);
    expect(a).toBe("5-3-0");
    expect(b).toBe("5-3-1");
    // On disk it's ciphertext, not the audio.
    expect(readFileSync(join(root, "5", "e-3-0.enc")).includes(Buffer.from(wav(64, 42)))).toBe(false);
    const r = s.read(a)!;
    expect(Array.from(r.bytes)).toEqual(Array.from(wav(64, 42)));
    expect(r.meta).toMatchObject({ sessionId: 5, windowIndex: 3, channel: 0, startMs: 1000, mime: "audio/wav", sampleRate: 16000, failed: false, attempts: 0 });
    s.remove([a]);
    expect(s.read(a)).toBeNull();
    expect(s.list().entries.map((e) => e.id)).toEqual(["5-3-1"]);
  });

  it("marks a part failed with its reason, and keeps it for a later retry", () => {
    const { s } = store();
    const [id] = s.commit(5, 0, [entry(null)]);
    s.update(id, { attempts: 3, lastError: "The speech engine stopped", failed: true });
    expect(s.list().entries[0]).toMatchObject({ id: "5-0-x", channel: null, attempts: 3, lastError: "The speech engine stopped", failed: true });
  });

  it("a window cut short by a crash is rebuilt from its ~10 s partials, in order", () => {
    const { s } = store();
    s.begin(9, "meeting");
    const p0 = new Int16Array([1, 2, 3, 4]), p1 = new Int16Array([5, 6, 7, 8]);
    s.partial(9, 2, 1, 5000, 48000, new Uint8Array(p1.buffer));
    s.partial(9, 2, 0, 5000, 48000, new Uint8Array(p0.buffer));
    const l = s.list();
    expect(l.orphans).toEqual([{ sessionId: 9, windowIndex: 2 }]);
    expect(l.sessions[0]).toMatchObject({ sessionId: 9, stopped: false });
    const r = s.readPartials(9, 2)!;
    expect(r).toMatchObject({ startMs: 5000, sampleRate: 48000 });
    expect(Array.from(new Int16Array(r.pcm.buffer, r.pcm.byteOffset, r.pcm.byteLength / 2))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("committing a window replaces its partials", () => {
    const { s } = store();
    s.partial(9, 0, 0, 0, 48000, new Uint8Array(8));
    s.commit(9, 0, [entry(0)]);
    expect(s.list().orphans).toEqual([]);
    expect(s.readPartials(9, 0)).toBeNull();
  });

  it("recovers from a crash in the middle of a commit and from half-written files", () => {
    const { root, s } = store();
    // Crash after the parts were written but before the partials were dropped (marker present).
    s.partial(4, 0, 0, 0, 48000, new Uint8Array(8));
    s.commit(4, 0, [entry(0)]);
    s.partial(4, 0, 0, 0, 48000, new Uint8Array(8)); // simulate the leftovers
    writeFileSync(join(root, "4", "w-0.done"), "");
    // Crash in the middle of a commit for window 1 (no marker): one part landed, the partials are the truth.
    s.partial(4, 1, 0, 0, 48000, new Uint8Array(8));
    writeFileSync(join(root, "4", "e-1-1.enc"), "garbage");
    writeFileSync(join(root, "4", "e-1-1.json"), JSON.stringify({ id: "4-1-1", sessionId: 4, windowIndex: 1 }));
    // A temp file and an audio file without its metadata.
    writeFileSync(join(root, "4", "e-2-0.enc.123.ab.tmp"), "x");
    writeFileSync(join(root, "4", "e-3-0.enc"), "x");
    const l = s.list();
    expect(l.entries.map((e) => e.id)).toEqual(["4-0-0"]);
    expect(l.orphans).toEqual([{ sessionId: 4, windowIndex: 1 }]);
    expect(readdirSync(join(root, "4")).filter((n) => n.endsWith(".tmp") || n === "e-3-0.enc" || n === "w-0.done")).toEqual([]);
  });

  it("an unreadable partial is skipped, not fatal", () => {
    const { root, s } = store();
    s.partial(4, 0, 0, 0, 48000, new Uint8Array(new Int16Array([1, 2]).buffer));
    writeFileSync(join(root, "4", "p-0-1.enc"), "cut short");
    expect(s.readPartials(4, 0)!.pcm.byteLength).toBe(4);
  });

  it("a stopped session with nothing left disappears; one cut short stays for recovery", () => {
    const { root, s } = store();
    const [id] = s.commit(6, 0, [entry(0)]);
    s.markStopped(6);
    expect(readdirSync(root)).toContain("6");
    s.remove([id]);
    expect(readdirSync(root)).not.toContain("6");
    s.begin(7, "mic");
    s.remove(["7-0-x"]);
    expect(s.list().sessions.map((x) => x.sessionId)).toEqual([7]);
  });

  it("sweeps pending audio older than the retention limit", () => {
    let t = 1_000_000;
    const { s } = store(() => t);
    s.commit(1, 0, [entry(0)]);
    t += 15 * 24 * 3600 * 1000;
    s.commit(2, 0, [entry(0)]);
    expect(s.sweep()).toEqual([1]);
    expect(s.list().sessions.map((x) => x.sessionId)).toEqual([2]);
  });

  it("rejects bad ids and oversized or empty audio", () => {
    const { s } = store();
    expect(() => s.read("../../etc")).toThrow();
    expect(() => s.commit(1, 0, [entry(0, new Uint8Array(0))])).toThrow();
    expect(() => s.partial(0, 0, 0, 0, 48000, new Uint8Array(4))).toThrow();
  });
});
