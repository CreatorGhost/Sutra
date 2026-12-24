// Launch recovery and manual retry against the REAL spool store (temp folder, no Electron): a meeting
// cut short by a crash is transcribed — including the window still being recorded, rebuilt from its
// partials — then closed and written up; failures stay pending with a reason; deleted meetings are dropped.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { AudioSpoolStore } from "../../../electron/audioSpool";
import { desktopSpool, discardPending, listPending, recoverPendingAudio, retryPending, type SpoolBridge } from "../pendingAudio";
import { liveSessions } from "../uploader";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); liveSessions.clear(); });

/** The real store behind the same async surface the preload bridge exposes. */
function bridgeOver(): { store: AudioSpoolStore; bridge: SpoolBridge } {
  const root = mkdtempSync(join(tmpdir(), "sutra-pending-"));
  roots.push(root);
  const store = new AudioSpoolStore(root, randomBytes(32));
  const bridge: SpoolBridge = {
    begin: async (sid, kind) => store.begin(sid, kind),
    partial: async (sid, w, part, startMs, rate, pcm) => store.partial(sid, w, part, startMs, rate, pcm),
    commit: async (sid, w, entries) => store.commit(sid, w, entries),
    update: async (id, patch) => { store.update(id, patch); },
    remove: async (ids) => store.remove(ids),
    markStopped: async (sid) => store.markStopped(sid),
    dropSession: async (sid) => store.dropSession(sid),
    list: async (sid) => store.list(sid),
    read: async (id) => { const r = store.read(id); return r && { meta: r.meta, bytes: new Uint8Array(r.bytes) }; },
    readPartials: async (sid, w) => store.readPartials(sid, w),
  };
  return { store, bridge };
}

function api(over: Record<string, any> = {}) {
  return {
    ingestWindow: vi.fn(async () => ({ turns: [{ id: 1 }] })),
    closeSession: vi.fn(async () => ({})),
    processSession: vi.fn(async () => ({ failed: 0 })),
    ...over,
  };
}

/** `seconds` of a tone on the given channels, interleaved stereo at 48 kHz. */
function tone(channels: (0 | 1)[], seconds = 1): Int16Array {
  const frames = 48000 * seconds;
  const pcm = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48000) * 8000);
    for (const c of channels) pcm[i * 2 + c] = v;
  }
  return pcm;
}
const wavEntry = (channel: 0 | 1 | null) => ({ channel, startMs: 1000, filename: `w-${channel}.wav`, mime: "audio/wav", sampleRate: 16000, durationMs: 1000, bytes: new Uint8Array(64).fill(3) });

describe("recoverPendingAudio — after a crash mid-meeting", () => {
  it("transcribes finished windows AND the one still being recorded, then closes the meeting and writes its notes", async () => {
    const { bridge, store } = bridgeOver();
    const spool = desktopSpool(bridge)!;
    await spool.begin(42, { kind: "meeting" });
    await spool.commit(42, 0, [wavEntry(0), wavEntry(1)]);
    // Window 1 was in progress: two ~10 s partials (only the call talking).
    const pcm = tone([1], 2);
    await spool.partial(42, 1, 0, 5000, 48000, pcm.subarray(0, pcm.length / 2));
    await spool.partial(42, 1, 1, 5000, 48000, pcm.subarray(pcm.length / 2));
    const a = api();

    const r = await recoverPendingAudio({ api: a, spool: bridge, retryDelaysMs: [0] });

    expect(a.ingestWindow).toHaveBeenCalledTimes(3);
    const calls = (a.ingestWindow.mock.calls as any[]).map((c) => [c[0], c[2], c[5]]);
    expect(calls).toContainEqual([42, 0, { channel: 0 }]);
    expect(calls).toContainEqual([42, 0, { channel: 1 }]);
    expect(calls).toContainEqual([42, 1, { channel: 1 }]); // rebuilt from the partials, split like a live window
    const rebuilt = (a.ingestWindow.mock.calls as any[]).find((c) => c[2] === 1);
    expect(rebuilt[4]).toBe(5000); // keeps when it was spoken
    expect(a.closeSession).toHaveBeenCalledWith(42);
    expect(a.processSession).toHaveBeenCalledWith(42);
    expect(r).toMatchObject({ sessions: [42], recovered: [42], transcribed: 3, failed: 0 });
    expect(store.list()).toEqual({ sessions: [], entries: [], orphans: [] }); // nothing left on disk
  });

  it("a part that still fails stays pending with its reason; the notes are written from the rest", async () => {
    const { bridge } = bridgeOver();
    const spool = desktopSpool(bridge)!;
    await spool.commit(7, 0, [wavEntry(0)]);
    await spool.commit(7, 1, [wavEntry(1)]);
    const a = api({ ingestWindow: vi.fn(async (_s: number, _b: Blob, i: number) => { if (i === 1) throw new Error("engine timed out"); return { turns: [] }; }) });
    const r = await recoverPendingAudio({ api: a, spool: bridge, retryDelaysMs: [0, 0] });
    expect(r.failed).toBe(1);
    expect(a.processSession).toHaveBeenCalledWith(7);
    const left = await listPending(undefined, { spool: bridge });
    expect(left).toEqual([expect.objectContaining({ sessionId: 7, windowIndex: 1, channel: 1, failed: true, reason: "engine timed out" })]);
  });

  it("drops the audio of a meeting that was deleted", async () => {
    const { bridge, store } = bridgeOver();
    await desktopSpool(bridge)!.commit(3, 0, [wavEntry(null)]);
    const a = api({ ingestWindow: vi.fn(async () => { throw new Error("session not found"); }) });
    await recoverPendingAudio({ api: a, spool: bridge, retryDelaysMs: [0] });
    expect(store.list().sessions).toEqual([]);
    expect(a.processSession).not.toHaveBeenCalled();
  });

  it("leaves a recording that's still running alone", async () => {
    const { bridge } = bridgeOver();
    await desktopSpool(bridge)!.commit(11, 0, [wavEntry(0)]);
    liveSessions.add(11);
    const a = api();
    await recoverPendingAudio({ api: a, spool: bridge });
    expect(a.ingestWindow).not.toHaveBeenCalled();
    expect(await listPending(undefined, { spool: bridge })).toEqual([]);
  });
});

describe("retryPending / discardPending", () => {
  it("retrying a finished meeting's failed part re-runs its notes so they pick up the text", async () => {
    const { bridge } = bridgeOver();
    const spool = desktopSpool(bridge)!;
    const [id] = await spool.commit(5, 4, [wavEntry(1)]);
    await spool.update(id, { failed: true, lastError: "x", attempts: 3 });
    await spool.markStopped(5);
    const a = api();
    const r = await retryPending(5, { api: a, spool: bridge, retryDelaysMs: [0] });
    expect(r.transcribed).toBe(1);
    expect(a.closeSession).not.toHaveBeenCalled(); // it was stopped normally
    expect(a.processSession).toHaveBeenCalledWith(5);
    expect(await listPending(5, { spool: bridge })).toEqual([]);
  });

  it("discarding removes parts for good", async () => {
    const { bridge } = bridgeOver();
    const [id] = await desktopSpool(bridge)!.commit(5, 0, [wavEntry(0)]);
    await discardPending([id], { spool: bridge });
    expect(await listPending(undefined, { spool: bridge })).toEqual([]);
  });
});
