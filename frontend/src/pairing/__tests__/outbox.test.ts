import { describe, expect, it, vi } from "vitest";
import { fromUtf8, newStorageKey, openAtRest, utf8 } from "../../shared/pairing/crypto";
import { sealAtRest } from "../../shared/pairing/crypto";
import { classifyError, GIVE_UP_MS, MAX_ATTEMPTS, NOTES_MAX_ATTEMPTS, Outbox, TRANSIENT_BACKOFF_MS, type OutboxDeps, type OutboxEvent } from "../outbox";
import { memoryFs } from "./fixtures";

const KEY = newStorageKey();
const audio = (s: string) => new Blob([utf8(s) as Uint8Array<ArrayBuffer>], { type: "audio/ogg" });
const meta = (i: number) => ({ filename: `window-${i}.ogg`, windowStartMs: 1000 * i });

function setup(over: Partial<OutboxDeps> = {}) {
  const fs = memoryFs();
  let ready = true;
  const ingested: { sid: number; index: number; text: string }[] = [];
  const deps: OutboxDeps = {
    fs,
    storageKey: async () => KEY,
    ready: () => ready,
    ingest: vi.fn(async (sid: number, blob: Blob, index: number) => {
      const text = fromUtf8(new Uint8Array(await blob.arrayBuffer()));
      ingested.push({ sid, index, text });
      return { turns: [{ text }] };
    }),
    process: vi.fn(async () => ({ extracted: [1] })),
    conversations: vi.fn(async (sid: number) => [{ id: sid * 10, finished: true }]),
    sync: vi.fn(async () => {}),
    retryDelayMs: 1,
    ...over,
  };
  const box = new Outbox(deps);
  const events: OutboxEvent[] = [];
  box.subscribe((e) => events.push(e));
  return { box, fs, deps, ingested, events, setReady: (v: boolean) => { ready = v; } };
}
const binFiles = (fs: ReturnType<typeof memoryFs>) => [...fs.files.keys()].filter((k) => k.endsWith(".bin")).sort();

describe("audio queue", () => {
  it("writes each window sealed before anything else, and keeps it while the Mac is away", async () => {
    const { box, fs, deps, setReady } = setup();
    setReady(false);
    box.begin(1);
    await box.enqueue(1, 0, audio("first words"), meta(0));
    await box.drain();
    expect(deps.ingest).not.toHaveBeenCalled();
    const sealed = fs.files.get("sutra-queue/1/0.bin")!;
    expect(fromUtf8(sealed)).not.toContain("first words");
    expect(fromUtf8(await openAtRest(KEY, sealed))).toBe("first words");
    expect(JSON.parse(fromUtf8(fs.files.get("sutra-queue/1/0.json")!))).toMatchObject({ filename: "window-0.ogg", mime: "audio/ogg", windowStartMs: 0 });
    expect(await box.stats()).toEqual({ recordings: 1, windows: 1, failed: 0, notesFailed: 0 });
  });

  it("sends windows in order and deletes each one once it's transcribed", async () => {
    const { box, fs, ingested, events, setReady } = setup();
    setReady(false);
    box.begin(1);
    for (const i of [2, 0, 1]) await box.enqueue(1, i, audio(`w${i}`), meta(i));
    setReady(true);
    await box.drain();
    expect(ingested.map((x) => x.index)).toEqual([0, 1, 2]);
    expect(ingested.map((x) => x.text)).toEqual(["w0", "w1", "w2"]);
    expect(binFiles(fs)).toEqual([]);
    expect(events.filter((e) => e.t === "ingested").map((e: any) => e.result.turns[0].text)).toEqual(["w0", "w1", "w2"]);
  });

  it("keeps a window when the Mac drops mid-send, without counting it as a failure", async () => {
    const s = setup();
    s.deps.ingest = vi.fn(async () => { s.setReady(false); throw new Error("Lost the connection to your Mac."); });
    s.box.begin(1);
    await s.box.enqueue(1, 0, audio("w0"), meta(0));
    await s.box.drain();
    expect(binFiles(s.fs)).toEqual(["sutra-queue/1/0.bin"]);
    expect(JSON.parse(fromUtf8(s.fs.files.get("sutra-queue/1/0.json")!))).toMatchObject({ attempts: 0, failed: false });
  });

  it("gives up on a window the Mac can't read after a few tries, without blocking the rest", async () => {
    const s = setup();
    const ok = s.deps.ingest;
    s.deps.ingest = vi.fn(async (sid: number, blob: Blob, index: number, f: string, t: number) => {
      if (index === 0) throw new Error("Couldn't decode this audio.");
      return ok(sid, blob, index, f, t);
    });
    s.box.begin(1);
    await s.box.enqueue(1, 0, audio("bad"), meta(0));
    await s.box.enqueue(1, 1, audio("good"), meta(1));
    await s.box.drain();
    expect(s.ingested.map((x) => x.index)).toEqual([1]);
    expect((s.deps.ingest as any).mock.calls.filter((c: any[]) => c[2] === 0)).toHaveLength(MAX_ATTEMPTS);
    expect(s.events.find((e) => e.t === "failed")).toMatchObject({ sessionId: 1, windowIndex: 0, error: "Couldn't decode this audio." });
    expect(await s.box.stats()).toMatchObject({ windows: 0, failed: 1 });

    // Retry: it works this time and the audio is deleted.
    s.deps.ingest = ok;
    await s.box.retryFailed();
    await s.box.drain();
    expect(s.ingested.map((x) => x.index)).toEqual([1, 0]);
    expect(binFiles(s.fs)).toEqual([]);
  });

  it("can discard windows that failed", async () => {
    const s = setup({ ingest: vi.fn(async () => { throw new Error("bad audio"); }) });
    s.box.begin(1);
    await s.box.enqueue(1, 0, audio("bad"), meta(0));
    await s.box.drain();
    expect((await s.box.stats()).failed).toBe(1);
    await s.box.discardFailed();
    expect(binFiles(s.fs)).toEqual([]);
  });

  it("writes the notes after the last window, copies the meeting to the Mac, then forgets the recording", async () => {
    const s = setup();
    s.box.begin(7);
    await s.box.enqueue(7, 0, audio("a"), meta(0));
    await s.box.drain();
    expect(s.deps.process).not.toHaveBeenCalled(); // still recording
    await s.box.enqueue(7, 1, audio("b"), meta(1));
    await s.box.closeSession(7);
    await s.box.drain();
    expect(s.deps.process).toHaveBeenCalledTimes(1);
    expect(s.deps.process).toHaveBeenCalledWith(7);
    expect(s.deps.sync).toHaveBeenCalledWith(70);
    expect(s.events.some((e) => e.t === "processed" && e.sessionId === 7)).toBe(true);
    expect([...s.fs.files.keys()]).toEqual([]);
    expect(await s.box.isWaiting(7)).toBe(false);
  });

  it("waits for the Mac to write notes, and re-sends a meeting the Mac didn't take", async () => {
    const s = setup();
    s.setReady(false);
    s.box.begin(3);
    await s.box.enqueue(3, 0, audio("a"), meta(0));
    await s.box.closeSession(3);
    await s.box.drain();
    expect(await s.box.isWaiting(3)).toBe(true);
    expect(s.deps.process).not.toHaveBeenCalled();

    let fail = true;
    s.deps.sync = vi.fn(async () => { if (fail) throw new Error("Mac said no"); });
    s.setReady(true);
    await s.box.drain();
    expect(s.deps.process).toHaveBeenCalledTimes(1);
    expect(await s.box.isWaiting(3)).toBe(false); // notes are written…
    expect(s.fs.files.has("sutra-queue/3/session.json")).toBe(true); // …but the copy to the Mac is still owed
    fail = false;
    await s.box.drain();
    expect(s.deps.process).toHaveBeenCalledTimes(1);
    expect(s.deps.sync).toHaveBeenCalledTimes(2);
    expect([...s.fs.files.keys()]).toEqual([]);
  });

  it("only copies conversations that got their notes, and keeps the entry for the rest", async () => {
    const s = setup({ conversations: vi.fn(async () => [{ id: 1, finished: true }, { id: 2, finished: false }]) });
    s.box.begin(5);
    await s.box.enqueue(5, 0, audio("a"), meta(0));
    await s.box.closeSession(5);
    await s.box.drain();
    expect(s.deps.sync).toHaveBeenCalledTimes(1);
    expect(s.deps.sync).toHaveBeenCalledWith(1);
    expect([...s.fs.files.keys()]).toEqual(["sutra-queue/5/session.json"]); // no audio left
  });

  it("closes recordings cut short by the app being killed, but not the live one", async () => {
    const s = setup();
    s.setReady(false);
    await s.box.enqueue(1, 0, audio("orphan"), meta(0));
    s.box.begin(2);
    await s.box.enqueue(2, 0, audio("live"), meta(0));
    expect(await s.box.recover()).toEqual([1]);
    s.setReady(true);
    await s.box.drain();
    expect(s.deps.process).toHaveBeenCalledTimes(1);
    expect(s.deps.process).toHaveBeenCalledWith(1);
  });

  it("forgets everything on unpair", async () => {
    const s = setup();
    s.setReady(false);
    await s.box.enqueue(1, 0, audio("a"), meta(0));
    await s.box.clear();
    expect([...s.fs.files.keys()]).toEqual([]);
    expect(await s.box.stats()).toEqual({ recordings: 0, windows: 0, failed: 0, notesFailed: 0 });
  });

  it("refuses to queue without a pairing key (audio is never kept unencrypted)", async () => {
    const s = setup({ storageKey: async () => null });
    await expect(s.box.enqueue(1, 0, audio("a"), meta(0))).rejects.toThrow(/isn't paired/);
    expect(s.fs.files.size).toBe(0);
  });
});

describe("what a failure means", () => {
  it("tells bad audio from a computer that isn't ready from everything else", () => {
    expect(classifyError("Your Mac couldn't read this recording's audio format.")).toBe("permanent");
    expect(classifyError("That recording has no audio in it.")).toBe("permanent");
    expect(classifyError("session not found")).toBe("permanent");
    expect(classifyError("On your Mac: Choose a speech model in Settings → Transcription.")).toBe("not_ready");
    expect(classifyError("Sutra isn't fully running on your Mac right now. Open Sutra on your Mac and try again.")).toBe("not_ready");
    expect(classifyError("Sutra on your Mac restarted while working on this. Try again.")).toBe("transient");
    expect(classifyError("Your Mac took too long to answer.")).toBe("transient");
    expect(classifyError("Too many uploads in progress.")).toBe("transient");
    expect(classifyError("That recording didn't finish uploading to your Mac. Send it again.")).toBe("transient");
  });
});

describe("retrying without losing audio", () => {
  function clocked(over: Partial<OutboxDeps> = {}) {
    let t = 1_000_000;
    const s = setup({ now: () => t, ...over });
    return { ...s, advance: (ms: number) => { t += ms; } };
  }

  it("backs off on failures that aren't the audio's fault, without using up its tries", async () => {
    let fail = true;
    const s = clocked();
    const ok = s.deps.ingest;
    s.deps.ingest = vi.fn(async (...a: Parameters<OutboxDeps["ingest"]>) => { if (fail) throw new Error("Your Mac took too long to answer."); return ok(...a); });
    s.box.begin(1);
    await s.box.enqueue(1, 0, audio("w0"), meta(0));
    await s.box.drain();
    for (let i = 0; i < 5; i++) { s.advance(TRANSIENT_BACKOFF_MS[i]); await s.box.drain(); }
    expect(s.deps.ingest).toHaveBeenCalledTimes(6); // once now, then once per wait — never in a tight loop
    const m = JSON.parse(fromUtf8(s.fs.files.get("sutra-queue/1/0.json")!));
    expect(m).toMatchObject({ attempts: 0, failed: false, retries: 6 });
    expect(m.nextAt).toBe(1_000_000 + TRANSIENT_BACKOFF_MS.slice(0, 5).reduce((a, b) => a + b, 0) + TRANSIENT_BACKOFF_MS[4]);
    await s.box.drain(); // still waiting: nothing sent
    expect(s.deps.ingest).toHaveBeenCalledTimes(6);
    expect(s.events.some((e) => e.t === "retrying")).toBe(true);
    expect(s.events.some((e) => e.t === "failed")).toBe(false);

    // The computer came back (a new link): don't wait out the backoff.
    fail = false;
    await s.box.nudge();
    expect(s.ingested.map((x) => x.text)).toEqual(["w0"]);
    expect(binFiles(s.fs)).toEqual([]);
  });

  it("gives up only after a day of failures that aren't the audio's fault", async () => {
    const s = clocked({ ingest: vi.fn(async () => { throw new Error("Lost the relay."); }) });
    s.box.begin(1);
    await s.box.enqueue(1, 0, audio("w0"), meta(0));
    await s.box.drain();
    s.advance(GIVE_UP_MS);
    await s.box.drain();
    expect((await s.box.stats()).failed).toBe(0);
    s.advance(TRANSIENT_BACKOFF_MS.at(-1)!);
    await s.box.drain();
    expect(await s.box.stats()).toMatchObject({ windows: 0, failed: 1 });
    expect(binFiles(s.fs)).toEqual(["sutra-queue/1/0.bin"]); // kept for Retry / Delete
  });

  it("stops sending when the computer's speech engine isn't ready, and tells the connection", async () => {
    const onNotReady = vi.fn();
    const s = clocked({ onNotReady, ingest: vi.fn(async () => { throw new Error("On your Mac: The speech model is still downloading."); }) });
    s.box.begin(1);
    await s.box.enqueue(1, 0, audio("w0"), meta(0));
    await s.box.enqueue(1, 1, audio("w1"), meta(1));
    await s.box.drain();
    expect(onNotReady).toHaveBeenCalledWith("On your Mac: The speech model is still downloading.");
    expect(s.deps.ingest).toHaveBeenCalledTimes(1); // window 1 waits its turn
    expect((await s.box.stats()).failed).toBe(0);
  });

  it("uploads the next window while this one is transcribed", async () => {
    const pre: string[] = [];
    const s = setup({ preupload: vi.fn(async (b: Blob) => { pre.push(fromUtf8(new Uint8Array(await b.arrayBuffer()))); }) });
    s.setReady(false);
    s.box.begin(1);
    for (const i of [0, 1, 2]) await s.box.enqueue(1, i, audio(`w${i}`), meta(i));
    s.setReady(true);
    await s.box.drain();
    expect(pre).toEqual(["w1", "w2"]);
    expect(s.ingested.map((x) => x.text)).toEqual(["w0", "w1", "w2"]);
  });

  it("retries notes with backoff, then shows them as failed until the user retries", async () => {
    let fail = true;
    const s = clocked({ process: vi.fn(async () => { if (fail) throw new Error("No AI engine is signed in."); return {}; }) });
    s.box.begin(1);
    await s.box.enqueue(1, 0, audio("a"), meta(0));
    await s.box.closeSession(1);
    await s.box.drain();
    await s.box.drain(); // inside the backoff: not tried again
    expect(s.deps.process).toHaveBeenCalledTimes(1);
    for (let i = 1; i < NOTES_MAX_ATTEMPTS; i++) { s.advance(10 * 60_000); await s.box.drain(); }
    expect(s.deps.process).toHaveBeenCalledTimes(NOTES_MAX_ATTEMPTS);
    expect(await s.box.stats()).toMatchObject({ notesFailed: 1, recordings: 1, windows: 0 });
    expect(s.events.find((e) => e.t === "notesFailed")).toMatchObject({ sessionId: 1, error: "No AI engine is signed in." });
    s.advance(60 * 60_000);
    await s.box.drain();
    expect(s.deps.process).toHaveBeenCalledTimes(NOTES_MAX_ATTEMPTS); // waits for Retry

    fail = false;
    await s.box.retryNotes();
    expect(s.deps.process).toHaveBeenCalledTimes(NOTES_MAX_ATTEMPTS + 1);
    expect([...s.fs.files.keys()]).toEqual([]);
  });

  it("doesn't write notes until an AI engine is ready on the computer", async () => {
    let engine = false;
    const s = setup({ notesReady: () => engine });
    s.box.begin(1);
    await s.box.enqueue(1, 0, audio("a"), meta(0));
    await s.box.closeSession(1);
    await s.box.drain();
    expect(s.ingested).toHaveLength(1);
    expect(s.deps.process).not.toHaveBeenCalled();
    engine = true;
    await s.box.drain();
    expect(s.deps.process).toHaveBeenCalledTimes(1);
  });
});

describe("crashes and app kills", () => {
  it("deletes a sent window's metadata before its audio, and tidies either leftover on start", async () => {
    const s = setup();
    s.setReady(false);
    const removed: string[] = [];
    const rm = s.fs.remove;
    s.fs.remove = async (p) => { removed.push(p); await rm(p); };
    s.box.begin(1);
    await s.box.enqueue(1, 0, audio("w0"), meta(0));
    s.setReady(true);
    await s.box.drain();
    expect(removed).toEqual(["sutra-queue/1/0.json", "sutra-queue/1/0.bin"]);

    // Leftovers of a crash: audio without metadata (sent already), metadata without audio (older app).
    const t = setup();
    t.setReady(false);
    await t.box.enqueue(2, 0, audio("keep"), meta(0));
    t.fs.files.set("sutra-queue/2/1.bin", await sealAtRest(KEY, utf8("orphan")));
    t.fs.files.set("sutra-queue/2/2.json", utf8(JSON.stringify({ index: 2, filename: "w", mime: "audio/ogg", windowStartMs: 0, attempts: 0, error: null, failed: false })));
    await t.box.recover();
    expect([...t.fs.files.keys()].sort()).toEqual(["sutra-queue/2/0.bin", "sutra-queue/2/0.json", "sutra-queue/2/session.json"]);
  });

  it("drops metadata whose audio is gone instead of calling it a failed window", async () => {
    const s = setup();
    s.box.begin(1);
    s.setReady(false);
    await s.box.enqueue(1, 0, audio("w0"), meta(0));
    s.fs.files.delete("sutra-queue/1/0.bin");
    s.setReady(true);
    await s.box.drain();
    expect(s.deps.ingest).not.toHaveBeenCalled();
    expect(await s.box.stats()).toMatchObject({ windows: 0, failed: 0 });
    expect(s.events.some((e) => e.t === "failed")).toBe(false);
  });

  it("saves the live window chunk by chunk, sealed, and replaces it with the finished window", async () => {
    const s = setup();
    s.setReady(false);
    s.box.begin(4);
    const spool = s.box.liveSpool()!;
    spool.append(0, audio("he"), { mime: "audio/ogg", windowStartMs: 5 });
    spool.append(0, audio("llo"), { mime: "audio/ogg", windowStartMs: 5 });
    await s.box.enqueue(4, 0, audio("hello"), meta(0));
    expect([...s.fs.files.keys()].filter((k) => k.includes("part-"))).toEqual([]);
    // A silent window's chunks are dropped.
    spool.append(1, audio("hum"), { mime: "audio/ogg", windowStartMs: 9 });
    spool.discard(1);
    await s.box.closeSession(4);
    expect([...s.fs.files.keys()].filter((k) => k.includes("part-"))).toEqual([]);
    expect(s.box.liveSpool()).toBeNull(); // nothing is recording now
  });

  it("turns the window an app kill interrupted into a window it can still send", async () => {
    const s = setup();
    s.setReady(false);
    s.box.begin(9);
    await s.box.enqueue(9, 0, audio("first"), meta(0));
    const spool = s.box.liveSpool()!;
    spool.append(1, audio("cut "), { mime: "audio/webm;codecs=opus", windowStartMs: 4242 });
    spool.append(1, audio("short"), { mime: "audio/webm;codecs=opus", windowStartMs: 4242 });
    await (s.box as any).spoolChains.get(9);
    const seg = [...s.fs.files.entries()].find(([k]) => k.endsWith("/0.seg"))!;
    expect(fromUtf8(seg[1])).not.toContain("cut"); // sealed on disk

    // The app is killed here. Next launch: a fresh queue over the same files.
    const after = new Outbox({ ...s.deps });
    expect(await after.recover()).toEqual([9]);
    expect(JSON.parse(fromUtf8(s.fs.files.get("sutra-queue/9/1.json")!))).toMatchObject({ filename: "window-1.webm", mime: "audio/webm;codecs=opus", windowStartMs: 4242 });
    s.setReady(true);
    await after.drain();
    expect(s.ingested.map((x) => [x.index, x.text])).toEqual([[0, "first"], [1, "cut short"]]);
    expect(s.deps.process).toHaveBeenCalledWith(9);
  });

  it("closes (and forgets) a recording killed before it kept a single window", async () => {
    const s = setup();
    s.box.begin(3);
    s.box.liveSpool()!.discard(0);
    s.fs.files.set("sutra-queue/3/part-0/meta.json", utf8("{}"));
    const after = new Outbox({ ...s.deps });
    expect(await after.recover()).toEqual([3]);
    expect([...s.fs.files.keys()]).toEqual([]);
  });
});

