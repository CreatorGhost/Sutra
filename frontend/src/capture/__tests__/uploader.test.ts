// The never-drop-a-window path: spool first, transcribe with retries, delete on success, keep (marked
// failed) on final failure, degrade to memory when the disk refuses. Fake spool + api, no Electron.
import { describe, expect, it, vi } from "vitest";
import { SPOOL_DEGRADED_MESSAGE, WindowUploader, busyIds, type SpoolEntryInput } from "../uploader";
import { fakeSpool } from "./fakeSpool";

const part = (ch: 0 | 1 | null = 0) => ({ blob: new Blob([new Uint8Array(10)], { type: "audio/wav" }), filename: "w.wav", startMs: 1, channel: ch });

describe("WindowUploader", () => {
  it("spools a window BEFORE transcribing it and deletes it once its transcript is stored", async () => {
    const s = fakeSpool();
    const order: string[] = [];
    (s.spool.commit as any).mockImplementationOnce(async (sid: number, index: number, list: SpoolEntryInput[]) => {
      order.push("spool");
      return list.map((_, i) => { const id = `x${i}`; s.entries.set(id, { ...list[i], sessionId: sid, windowIndex: index }); return id; });
    });
    const api = { ingestWindow: vi.fn(async () => { order.push("ingest"); return { turns: [{ id: 1 }] }; }) };
    const onTurns = vi.fn();
    const up = new WindowUploader({ api, spool: s.spool, onTurns, retryDelaysMs: [0, 0] });
    up.sendWindow(7, 0, [part(0), part(1)]);
    expect(await up.drain(1000)).toBe(true);
    expect(order).toEqual(["spool", "ingest", "ingest"]);
    expect(s.entries.size).toBe(0);
    expect(onTurns).toHaveBeenCalledTimes(2);
    expect((s.spool.commit as any).mock.calls[0][2][0].bytes).toBeInstanceOf(Uint8Array);
  });

  it("retries a failed transcription and succeeds without losing the part", async () => {
    const s = fakeSpool();
    const api = { ingestWindow: vi.fn().mockRejectedValueOnce(new Error("The speech engine stopped unexpectedly")).mockResolvedValue({ turns: [] }) };
    const up = new WindowUploader({ api, spool: s.spool, retryDelaysMs: [0, 0] });
    up.sendWindow(7, 0, [part()]);
    await up.drain(1000);
    expect(api.ingestWindow).toHaveBeenCalledTimes(2);
    expect(s.entries.size).toBe(0);
    expect(up.failed).toBe(0);
  });

  it("after every attempt fails, keeps the part in the spool marked failed with the reason", async () => {
    const s = fakeSpool();
    const api = { ingestWindow: vi.fn(async () => { throw Object.assign(new Error(""), { name: "TimeoutError" }); }) };
    const onFailed = vi.fn();
    const up = new WindowUploader({ api, spool: s.spool, onFailed, retryDelaysMs: [0, 0] });
    up.sendWindow(7, 2, [part(1)]);
    await up.drain(1000);
    expect(api.ingestWindow).toHaveBeenCalledTimes(3);
    const [e] = [...s.entries.values()];
    expect(e.failed).toBe(true);
    expect(e.attempts).toBe(3);
    expect(e.lastError).toBeTruthy();
    // …and which stretch failed, for the gap marker in the transcript.
    expect(onFailed).toHaveBeenCalledWith(1, e.lastError, expect.objectContaining({ startMs: 1, channel: 1 }));
    expect(busyIds.size).toBe(0);
  });

  it("a deleted meeting's audio is dropped instead of retried forever", async () => {
    const s = fakeSpool();
    const api = { ingestWindow: vi.fn(async () => { throw new Error("session not found"); }) };
    const up = new WindowUploader({ api, spool: s.spool, retryDelaysMs: [0, 0] });
    up.sendWindow(7, 0, [part()]);
    await up.drain(1000);
    expect(api.ingestWindow).toHaveBeenCalledTimes(1);
    expect(s.entries.size).toBe(0);
  });

  it("a full disk degrades to in-memory with one notice and still transcribes", async () => {
    const s = fakeSpool({ commit: vi.fn(async () => { throw new Error("ENOSPC: no space left on device"); }) });
    const api = { ingestWindow: vi.fn(async () => ({ turns: [] })) };
    const onNotice = vi.fn();
    const up = new WindowUploader({ api, spool: s.spool, onNotice, retryDelaysMs: [0] });
    up.sendWindow(7, 0, [part()]);
    up.sendWindow(7, 1, [part()]);
    await up.drain(1000);
    up.partial(7, 2, 0, 0, 48000, new Int16Array(4));
    expect(api.ingestWindow).toHaveBeenCalledTimes(2);
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith(SPOOL_DEGRADED_MESSAGE);
    expect(s.spool.partial).not.toHaveBeenCalled(); // no more disk writes once it's known broken
  });

  it("drain() gives up at the deadline without abandoning the work", async () => {
    let release!: () => void;
    const api = { ingestWindow: vi.fn(() => new Promise<any>((r) => { release = () => r({ turns: [] }); })) };
    const up = new WindowUploader({ api, retryDelaysMs: [] });
    up.sendWindow(7, 0, [part()]);
    expect(await up.drain(20)).toBe(false);
    await vi.waitFor(() => expect(api.ingestWindow).toHaveBeenCalled());
    release();
    expect(await up.settled()).toBe(1);
  });
});
