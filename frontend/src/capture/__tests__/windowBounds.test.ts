// Per-recording window bounds (Live assist): the buffer cuts at the first quiet moment after `minSeconds`
// and at the latest at `maxSeconds`; the bounds can change mid-recording; the default stays 30–45 s; the
// meeting controller passes them to the capture core and stores the picked project on the session.
import { describe, it, expect, vi } from "vitest";
import {
  DEFAULT_WINDOW_BOUNDS, LIVE_ASSIST_WINDOW_BOUNDS, MIN_WINDOW_FLOOR_SECONDS, StereoWindowBuffer, boundsToFrames, type WindowBounds,
} from "../stereoCore";
import { MeetingController, type MeetingApi } from "../meetingCapture";
import type { CaptureProvider, CaptureStartOptions, CaptureWindow } from "../CaptureProvider";
import { fakeSpool } from "./fakeSpool";

const SR = 1000; // 1 kHz keeps the arrays small; 20 ms quiet blocks = 20 frames
function speech(loud: number, quiet = 0): Int16Array {
  const frames = Math.round((loud + quiet) * SR);
  const a = new Int16Array(frames * 2);
  for (let i = 0; i < loud * SR; i++) { a[i * 2] = i % 2 ? 8000 : -8000; a[i * 2 + 1] = i % 2 ? 4000 : -4000; }
  return a;
}
function concat(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function feed(buf: StereoWindowBuffer, pcm: Int16Array): void {
  for (let i = 0; i < pcm.length; i += 256) buf.push(pcm.subarray(i, i + 256));
}
const secs = (w: CaptureWindow) => w.pcm.length / 2 / SR;

describe("boundsToFrames", () => {
  it("turns seconds into frames and clamps to the buffer and the floor", () => {
    expect(boundsToFrames(LIVE_ASSIST_WINDOW_BOUNDS, SR, 45 * SR)).toEqual({ minFrames: 8 * SR, maxFrames: 20 * SR });
    expect(boundsToFrames(DEFAULT_WINDOW_BOUNDS, SR, 45 * SR)).toEqual({ minFrames: 30 * SR, maxFrames: 45 * SR });
    // A cap past the buffer's capacity is the capacity; a min past the cap is the cap.
    expect(boundsToFrames({ minSeconds: 90, maxSeconds: 120 }, SR, 45 * SR)).toEqual({ minFrames: 45 * SR, maxFrames: 45 * SR });
    // Never shorter than the floor.
    expect(boundsToFrames({ minSeconds: 1, maxSeconds: 1 }, SR, 45 * SR).maxFrames).toBe(MIN_WINDOW_FLOOR_SECONDS * SR);
    // Garbage falls back to the defaults.
    expect(boundsToFrames({ minSeconds: NaN, maxSeconds: -3 } as WindowBounds, SR, 45 * SR)).toEqual({ minFrames: 30 * SR, maxFrames: 45 * SR });
    expect(boundsToFrames(null, SR, 45 * SR)).toEqual({ minFrames: 30 * SR, maxFrames: 45 * SR });
  });
});

describe("StereoWindowBuffer — Live assist bounds (8–20 s)", () => {
  it("cuts at the first pause after 8 s, not the one before", () => {
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), 45 * SR, SR, { bounds: LIVE_ASSIST_WINDOW_BOUNDS });
    const pcm = concat(speech(5, 1), speech(5, 1), speech(15));
    feed(buf, pcm);
    expect(out.length).toBeGreaterThanOrEqual(1);
    // The pause at 5 s is too early; the one at 11 s ends the window once it has lasted 0.3 s.
    expect(secs(out[0])).toBeGreaterThanOrEqual(11.3);
    expect(secs(out[0])).toBeLessThan(12);
    buf.flush();
    expect(out.reduce((n, w) => n + w.pcm.length, 0)).toBe(pcm.length); // nothing lost or doubled
    expect(out.map((w) => w.index)).toEqual(out.map((_, i) => i));
  });

  it("falls back to the 20 s cap when nobody pauses", () => {
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), 45 * SR, SR, { bounds: LIVE_ASSIST_WINDOW_BOUNDS });
    feed(buf, speech(65));
    expect(out.map(secs)).toEqual([20, 20, 20]);
  });

  it("keeps 30–45 s without bounds (Live assist off)", () => {
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), 45 * SR, SR, { bounds: DEFAULT_WINDOW_BOUNDS });
    feed(buf, concat(speech(12, 1), speech(40)));
    expect(out.map(secs)).toEqual([45]); // the pause at 12 s is before 30 s
  });

  it("follows bounds that change mid-recording, without losing samples", () => {
    const out: CaptureWindow[] = [];
    let b: WindowBounds = DEFAULT_WINDOW_BOUNDS;
    const buf = new StereoWindowBuffer((w) => out.push(w), 45 * SR, SR, { bounds: () => b });
    const first = speech(25);
    feed(buf, first); // 25 s into a 30–45 s window: nothing cut yet
    expect(out).toHaveLength(0);
    b = LIVE_ASSIST_WINDOW_BOUNDS; // Live assist turned on: the window in progress is already past 20 s
    const rest = speech(30);
    feed(buf, rest);
    expect(secs(out[0])).toBe(20);
    expect(out.slice(1).every((w) => secs(w) <= 20)).toBe(true);
    buf.flush();
    expect(out.reduce((n, w) => n + w.pcm.length, 0)).toBe(first.length + rest.length);
  });

  it("hands out partials as before (crash safety) with short windows", () => {
    const parts: number[] = [];
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), 45 * SR, SR, { bounds: LIVE_ASSIST_WINDOW_BOUNDS, onPartial: (p) => parts.push(p.index) });
    feed(buf, speech(45));
    expect(out.map(secs)).toEqual([20, 20]);
    // One partial at ~10 s into each full window.
    expect(parts.filter((i) => i === 0)).toHaveLength(1);
    expect(parts.filter((i) => i === 1)).toHaveLength(1);
  });
});

function makeProvider() {
  let opts: CaptureStartOptions | undefined;
  const provider: CaptureProvider = { kind: "browser", start: vi.fn(async (o?: CaptureStartOptions) => { opts = o; }), stop: vi.fn(async () => {}) };
  return { provider, get opts() { return opts; } };
}
function makeApi(): MeetingApi {
  return {
    createSession: vi.fn(async () => ({ id: 7 })),
    ingestWindow: vi.fn(async () => ({ turns: [] })),
    closeSession: vi.fn(async () => ({})),
    processSession: vi.fn(async () => ({ failed: 0 })),
  };
}

describe("MeetingController — window bounds and the picked project", () => {
  it("passes the bounds to the capture core, and setWindowBounds changes them mid-recording", async () => {
    const p = makeProvider();
    const ctrl = new MeetingController({ provider: p.provider, api: makeApi(), windowBounds: LIVE_ASSIST_WINDOW_BOUNDS });
    await ctrl.start();
    expect(p.opts?.windowBounds?.()).toEqual(LIVE_ASSIST_WINDOW_BOUNDS);
    ctrl.setWindowBounds(DEFAULT_WINDOW_BOUNDS);
    expect(p.opts?.windowBounds?.()).toEqual(DEFAULT_WINDOW_BOUNDS);
  });

  it("defaults to 30–45 s", async () => {
    const p = makeProvider();
    await new MeetingController({ provider: p.provider, api: makeApi() }).start();
    expect(p.opts?.windowBounds?.()).toEqual(DEFAULT_WINDOW_BOUNDS);
  });

  it("stores the picked project on the session (and leaves Auto out)", async () => {
    const a = makeApi(), b = makeApi(), c = makeApi();
    await new MeetingController({ provider: makeProvider().provider, api: a, project: 5, sourceApp: "Zoom" }).start();
    await new MeetingController({ provider: makeProvider().provider, api: b, project: null }).start();
    await new MeetingController({ provider: makeProvider().provider, api: c }).start();
    expect(a.createSession).toHaveBeenCalledWith("browser", "meeting", "Zoom", 5);
    expect(b.createSession).toHaveBeenCalledWith("browser", "meeting", null, null);
    expect(c.createSession).toHaveBeenCalledWith("browser", "meeting", null);
  });

  it("many short windows: each is spooled, transcribed and cleared, and stop drains them all", async () => {
    const p = makeProvider();
    const api = makeApi();
    const s = fakeSpool();
    const ctrl = new MeetingController({ provider: p.provider, api, spool: s.spool, retryDelaysMs: [0, 0], windowBounds: LIVE_ASSIST_WINDOW_BOUNDS });
    await ctrl.start();
    // 30 short windows, the call speaking in each (a 1 s tone on channel 1).
    const tone = () => { const f = 48000, a = new Int16Array(f * 2); for (let i = 0; i < f; i++) a[i * 2 + 1] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48000) * 8000); return a; };
    for (let i = 0; i < 30; i++) p.opts?.onWindow?.({ pcm: tone(), sampleRate: 48000, channels: 2, index: i });
    await ctrl.stop();
    expect(api.ingestWindow).toHaveBeenCalledTimes(30);
    expect(api.processSession).toHaveBeenCalledTimes(1);
    expect(s.committed.map((c) => c.index)).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(s.entries.size).toBe(0); // every part transcribed → deleted from the spool
  });
});
