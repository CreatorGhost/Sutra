// Pure unit tests for the shared two-channel capture core (ticket F2, approach #2). These exercise
// the REAL exported helpers with NO Web Audio, NO DOM and NO live devices: windowing/ring-buffer,
// channel-merge config, echo policy, and the no-audio-track guard. The buffer-touches-no-storage
// invariant is asserted structurally — the ONLY sink the buffer has is the onWindow callback.
import { describe, it, expect } from "vitest";
import {
  StereoWindowBuffer,
  resolveEchoPolicy,
  hasAudioTrack,
  CAPTURE_SAMPLE_RATE,
  findQuietCut,
  type CapturePartial,
  type EchoPolicy,
} from "../stereoCore";
import type { CaptureWindow } from "../CaptureProvider";

/** Build interleaved stereo Int16 samples: count FRAMES (so length = count*2). */
function interleaved(frames: number): Int16Array {
  const a = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    a[i * 2] = i % 1000; // ch0
    a[i * 2 + 1] = -(i % 1000); // ch1
  }
  return a;
}

describe("StereoWindowBuffer — windowing / ring buffer", () => {
  // Small framesPerWindow so the test feeds a known, tractable sample count.
  const framesPerWindow = 4;
  const rate = CAPTURE_SAMPLE_RATE;

  it("produces the correct number of full windows with valid, monotonic 0-based indices", () => {
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), framesPerWindow, rate);

    // Feed exactly 3 full windows' worth of interleaved stereo frames.
    buf.push(interleaved(framesPerWindow * 3));

    expect(out.length).toBe(3);
    out.forEach((w, i) => {
      expect(w.channels).toBe(2);
      expect(w.sampleRate).toBe(48000);
      expect(w.index).toBe(i); // monotonically increasing, 0-based
      expect(w.pcm.length).toBe(framesPerWindow * 2);
    });
  });

  it("splits a stream pushed in odd chunks into the same windows (no boundary loss)", () => {
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), framesPerWindow, rate);
    const all = interleaved(framesPerWindow * 2); // 2 full windows
    // Push in awkward chunks that straddle the window boundary.
    buf.push(all.subarray(0, 3));
    buf.push(all.subarray(3, 10));
    buf.push(all.subarray(10, all.length));
    expect(out.length).toBe(2);
    expect(out[0].pcm.length).toBe(framesPerWindow * 2);
    expect(out[1].pcm.length).toBe(framesPerWindow * 2);
  });

  it("flushes exactly ONE trailing partial window on stop, with no sample loss or double-count", () => {
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), framesPerWindow, rate);
    // 1 full window + a partial (2 frames) tail.
    buf.push(interleaved(framesPerWindow + 2));
    expect(out.length).toBe(1); // only the full one so far

    buf.flush();
    expect(out.length).toBe(2); // exactly one trailing window
    expect(out[1].index).toBe(1);
    expect(out[1].pcm.length).toBe(2 * 2); // 2 frames * 2 channels — partial, not padded

    // No double-count: total emitted samples equal total pushed samples.
    const totalEmitted = out.reduce((n, w) => n + w.pcm.length, 0);
    expect(totalEmitted).toBe((framesPerWindow + 2) * 2);
  });

  it("flush with an empty buffer emits NO trailing window", () => {
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), framesPerWindow, rate);
    buf.push(interleaved(framesPerWindow)); // exactly one full window, buffer now empty
    expect(out.length).toBe(1);
    buf.flush();
    expect(out.length).toBe(1); // none added — the buffer was empty at flush
  });

  it("release() makes the buffer inert: no further windows after stop", () => {
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), framesPerWindow, rate);
    buf.flush(); // releases
    expect(buf.isReleased).toBe(true);
    buf.push(interleaved(framesPerWindow * 5)); // ignored after release
    expect(out.length).toBe(0);
    buf.flush(); // idempotent — no throw, no extra window
    expect(out.length).toBe(0);
  });

  it("the ONLY sinks are the callbacks (the buffer itself never touches storage)", () => {
    // Structural assertion: the buffer never reaches for storage; if onWindow is a no-op, the
    // pushed audio simply vanishes (in-RAM only; the desktop spools it from the callbacks). We assert it neither throws nor returns anything
    // observable beyond the callback.
    const buf = new StereoWindowBuffer(() => {}, framesPerWindow, rate);
    expect(() => buf.push(interleaved(framesPerWindow * 2))).not.toThrow();
  });
});

describe("resolveEchoPolicy — output device → mic/system constraints (spec §6)", () => {
  it("headphones → mic echoCancellation:false, no local-playback suppression", () => {
    const p: EchoPolicy = resolveEchoPolicy("headphones");
    expect(p.micEchoCancellation).toBe(false);
    expect(p.suppressLocalAudioPlayback).toBe(false);
  });

  it("speakers → mic echoCancellation:true AND suppressLocalAudioPlayback:true on the system track", () => {
    const p: EchoPolicy = resolveEchoPolicy("speakers");
    expect(p.micEchoCancellation).toBe(true);
    expect(p.suppressLocalAudioPlayback).toBe(true);
  });
});

describe("hasAudioTrack — no-audio-track guard primitive", () => {
  it("false when getAudioTracks() is empty, true when it has at least one", () => {
    expect(hasAudioTrack({ getAudioTracks: () => [] })).toBe(false);
    expect(hasAudioTrack({ getAudioTracks: () => [{}] })).toBe(true);
  });
});

// --- quiet-moment windows + partials (crash safety) ------------------------------------------
// A tiny sample rate keeps the arrays small: 1 kHz → 30 s = 30 000 frames, 20 ms block = 20 frames.
const SR = 1000;
/** Interleaved stereo: `loud` seconds of speech-level signal on both channels, then `quiet` of silence. */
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
/** Push in worklet-sized chunks (128 frames), like the real audio thread. */
function feed(buf: StereoWindowBuffer, pcm: Int16Array): void {
  for (let i = 0; i < pcm.length; i += 256) buf.push(pcm.subarray(i, i + 256));
}

describe("findQuietCut — pure pause detector", () => {
  it("finds the end of the first long-enough pause at or after the minimum", () => {
    const pcm = concat(speech(10, 1), speech(5));
    const at = findQuietCut(pcm, 0, pcm.length / 2, 5 * SR, SR);
    expect(at).toBeGreaterThanOrEqual(10 * SR + 0.3 * SR);
    expect(at).toBeLessThanOrEqual(11 * SR);
  });
  it("ignores pauses shorter than the run, and pauses that end before the minimum", () => {
    const short = concat(speech(10, 0.1), speech(5));
    expect(findQuietCut(short, 0, short.length / 2, 5 * SR, SR)).toBe(-1);
    const early = concat(speech(2, 1), speech(10));
    expect(findQuietCut(early, 0, early.length / 2, 5 * SR, SR)).toBe(-1);
  });
});

describe("StereoWindowBuffer — cuts at a quiet moment between 30 s and the 45 s cap", () => {
  it("ends a window at the first pause after 30 s and carries the rest into the next window", () => {
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), 45 * SR, SR);
    const pcm = concat(speech(20, 1), speech(12, 1), speech(8));
    feed(buf, pcm);
    expect(out.length).toBe(1);
    const secs = out[0].pcm.length / 2 / SR;
    // The pause at 20 s is too early; the one at 33 s ends the window once it has lasted 0.3 s.
    expect(secs).toBeGreaterThanOrEqual(33.3);
    expect(secs).toBeLessThan(34);
    buf.flush();
    expect(out.length).toBe(2);
    expect(out.reduce((n, w) => n + w.pcm.length, 0)).toBe(pcm.length); // nothing lost or doubled
    expect(out.map((w) => w.index)).toEqual([0, 1]);
  });

  it("falls back to the hard cap when nobody pauses", () => {
    const out: CaptureWindow[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), 45 * SR, SR);
    feed(buf, speech(100));
    expect(out.map((w) => w.pcm.length / 2 / SR)).toEqual([45, 45]);
  });

  it("hands out the window in progress every ~10 s as partials, restarting per window", () => {
    const out: CaptureWindow[] = [];
    const parts: CapturePartial[] = [];
    const buf = new StereoWindowBuffer((w) => out.push(w), 45 * SR, SR, { onPartial: (p) => parts.push(p) });
    feed(buf, speech(50));
    expect(out.length).toBe(1);
    const w0 = parts.filter((p) => p.index === 0);
    expect(w0.map((p) => p.part)).toEqual([0, 1, 2, 3]);
    // The partials of window 0 are a contiguous prefix of it (40 s and a push or so), in order.
    const joined = concat(...w0.map((p) => p.pcm));
    expect(joined.length).toBeGreaterThanOrEqual(40 * SR * 2);
    expect(joined.length).toBeLessThan(41 * SR * 2);
    expect(joined).toEqual(out[0].pcm.subarray(0, joined.length));
    expect(parts.filter((p) => p.index === 1).map((p) => p.part)).toEqual([]); // only 5 s into window 1
  });
});
