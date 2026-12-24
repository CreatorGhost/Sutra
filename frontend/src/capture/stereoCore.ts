// Shared two-channel capture core + PURE helpers (ticket F2, approach #2:
// "one shared StereoCaptureCore + thin source adapters"). Both BrowserCapture and ElectronCapture
// acquire their two MediaStreamTracks (mic = "Me" → ch0, system = remotes → ch1) differently, then
// hand them to the SAME core here, which owns the Web Audio graph, the in-RAM buffer and the
// windowing. The Web-Audio-free parts (windowing math, quiet-moment cuts, echo policy, the
// no-audio-track guard) are extracted as pure functions so they're unit-testable with no live
// devices and no DOM — see src/capture/__tests__.
//
// Audio leaves this buffer only through its callbacks: completed windows (onWindow) and, every ~10 s,
// the new samples of the window in progress (onPartial). On the desktop the controller writes both to
// the encrypted pending-audio spool (electron/audioSpool.ts) so a crash loses at most ~10 s; the spool
// deletes them as soon as they are transcribed. Nothing here touches storage itself.
import type { CaptureWindow } from "./CaptureProvider";

/** Common sample rate forced on the shared AudioContext so mic+system align with no resampling. */
export const CAPTURE_SAMPLE_RATE = 48000;
/** A window ends at the first quiet moment after this many seconds… */
export const MIN_WINDOW_SECONDS = 30;
/** …or at this hard cap when nobody pauses. Short windows = the transcript lags less and a crash
 *  loses less; cutting at a pause keeps a sentence from being split across two windows. */
export const MAX_WINDOW_SECONDS = 45;
/** Kept for callers that think in one window length: the hard cap. */
export const WINDOW_SECONDS = MAX_WINDOW_SECONDS;

/** Where a recording cuts its windows: at the first quiet moment after `minSeconds`, at the latest at
 *  `maxSeconds`. Chosen per recording (and changeable while it runs): Live assist wants text fast. */
export interface WindowBounds { minSeconds: number; maxSeconds: number }
/** The default: few, long windows (less engine overhead, fewer split sentences). */
export const DEFAULT_WINDOW_BOUNDS: WindowBounds = { minSeconds: MIN_WINDOW_SECONDS, maxSeconds: MAX_WINDOW_SECONDS };
/** Live assist on: a line reaches the screen (and the question detector) within ~10-25 s of being said. */
export const LIVE_ASSIST_WINDOW_BOUNDS: WindowBounds = { minSeconds: 8, maxSeconds: 20 };
/** No window is shorter than this (engine overhead, too little context for the speaker separation)… */
export const MIN_WINDOW_FLOOR_SECONDS = 4;

/**
 * PURE: bounds → frame counts for a buffer that can hold at most `capacityFrames`. Clamped so that
 * MIN_WINDOW_FLOOR_SECONDS ≤ max ≤ capacity and min ≤ max; garbage (NaN, negative) falls back to the
 * default bounds.
 */
export function boundsToFrames(b: Partial<WindowBounds> | null | undefined, sampleRate: number, capacityFrames: number): { minFrames: number; maxFrames: number } {
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
  const floor = Math.min(capacityFrames, Math.round(MIN_WINDOW_FLOOR_SECONDS * sampleRate));
  const maxFrames = Math.max(floor, Math.min(capacityFrames, Math.round(num(b?.maxSeconds, MAX_WINDOW_SECONDS) * sampleRate)));
  const minFrames = Math.max(1, Math.min(maxFrames, Math.round(num(b?.minSeconds, MIN_WINDOW_SECONDS) * sampleRate)));
  return { minFrames, maxFrames };
}
/** Frames (per channel) in a full (hard-capped) window at the capture rate. */
export const FRAMES_PER_WINDOW = CAPTURE_SAMPLE_RATE * MAX_WINDOW_SECONDS;
/** How often the window in progress is handed out as a partial (crash-safety granularity). */
export const PARTIAL_SECONDS = 10;
/** Both channels below this RMS (like channels.voicedSeconds's 0.012) for QUIET_RUN_SECONDS = a pause. */
export const QUIET_LEVEL = 0.012;
export const QUIET_RUN_SECONDS = 0.3;
/** Block size the quiet detector looks at. */
const QUIET_BLOCK_SECONDS = 0.02;

// ---------------------------------------------------------------------------
// Pure: echo / bleed policy (spec §6)
// ---------------------------------------------------------------------------

export type AudioOutputKind = "headphones" | "speakers";

/** Resolved capture constraints derived from the output device. Pure helper output. */
export interface EchoPolicy {
  /** Mic getUserMedia constraint. Headphones = no acoustic bleed → AEC off for a pristine "Me".
   *  Speakers = mic would re-record remotes → AEC on. */
  micEchoCancellation: boolean;
  /** On the system-capture track: kill the local acoustic source so speakers don't double-capture. */
  suppressLocalAudioPlayback: boolean;
}

/**
 * Echo policy from the detected output device (spec §6). PURE — no live devices.
 *   headphones → mic echoCancellation:false (no bleed; pristine Me), no local-playback suppression.
 *   speakers   → mic echoCancellation:true  AND suppressLocalAudioPlayback:true on the system track.
 */
export function resolveEchoPolicy(output: AudioOutputKind): EchoPolicy {
  if (output === "headphones") {
    return { micEchoCancellation: false, suppressLocalAudioPlayback: false };
  }
  return { micEchoCancellation: true, suppressLocalAudioPlayback: true };
}

// ---------------------------------------------------------------------------
// Pure: no-audio-track guard (spec §7 step 2)
// ---------------------------------------------------------------------------

/** A re-share-prompt message used when the display stream carries no audio track (the user skipped
 *  the "share audio"/"share tab audio" checkbox). Surfaced via onError; capture must NOT proceed
 *  with a one-channel window. */
export const NO_AUDIO_TRACK_MESSAGE =
  "No meeting audio was shared. Re-share and tick the “Share tab audio” / “Share system audio” box so we capture the other participants.";

/** Minimal shape of the bits of a MediaStream this guard inspects (so it's testable without DOM). */
export interface AudioTrackSource {
  getAudioTracks(): readonly unknown[];
}

/** True when the display stream actually carries at least one audio track. Pure. */
export function hasAudioTrack(stream: AudioTrackSource): boolean {
  return stream.getAudioTracks().length > 0;
}

// ---------------------------------------------------------------------------
// Pure: quiet-moment detection
// ---------------------------------------------------------------------------

/** RMS of one channel of interleaved stereo over frames [from, to). */
function channelRms(pcm: Int16Array, channel: 0 | 1, from: number, to: number): number {
  let sum = 0;
  for (let f = from; f < to; f++) { const v = pcm[f * 2 + channel] / 32768; sum += v * v; }
  return to > from ? Math.sqrt(sum / (to - from)) : 0;
}

/**
 * The frame to cut a window at: the end of the first run of `runFrames` quiet frames (both channels
 * under `level`, checked in `blockFrames` blocks) that ends at or after `minFrames`, looking only at
 * frames [fromFrame, toFrame). -1 when there's no such pause yet. PURE.
 */
export function findQuietCut(
  pcm: Int16Array, fromFrame: number, toFrame: number, minFrames: number,
  sampleRate = CAPTURE_SAMPLE_RATE, level = QUIET_LEVEL, runSeconds = QUIET_RUN_SECONDS,
): number {
  const block = Math.max(1, Math.round(sampleRate * QUIET_BLOCK_SECONDS));
  const need = Math.max(1, Math.ceil((sampleRate * runSeconds) / block));
  let run = 0;
  for (let f = Math.max(0, fromFrame); f + block <= toFrame; f += block) {
    const quiet = channelRms(pcm, 0, f, f + block) < level && channelRms(pcm, 1, f, f + block) < level;
    run = quiet ? run + 1 : 0;
    if (run >= need && f + block >= minFrames) return f + block;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Pure: window buffer
// ---------------------------------------------------------------------------

/** New samples of the window in progress (see PARTIAL_SECONDS). `part` counts from 0 per window. */
export interface CapturePartial { index: number; part: number; pcm: Int16Array; sampleRate: number }

export interface WindowBufferOptions {
  /** Shortest window before a quiet moment may end it. Clamped to the hard cap. */
  minFrames?: number;
  /** Emit the window in progress every this many frames (0/undefined with no onPartial = never). */
  partialFrames?: number;
  onPartial?: (p: CapturePartial) => void;
  /** Per-recording window bounds in seconds (overrides minFrames). A function is read as samples arrive,
   *  so the bounds can change while recording (Live assist turned on or off); the buffer's capacity
   *  (framesPerWindow) is always the outer limit. */
  bounds?: WindowBounds | (() => WindowBounds);
}

/**
 * In-RAM buffer that accumulates interleaved stereo Int16 samples and emits a CaptureWindow at the
 * first quiet moment past minFrames, or at the hard cap (framesPerWindow). PURE: no Web Audio, no
 * storage — it only buffers numbers and calls the supplied sinks.
 *
 * Source adapters feed it with push(); the worklet's interleaved linear16 output goes straight here.
 */
export class StereoWindowBuffer {
  private readonly capacity: number; // interleaved samples the buffer can hold (frames * 2) = the outer cap
  private readonly minFrames: number;
  private readonly fixed: { minFrames: number; maxFrames: number };
  private readonly partialFrames: number;
  private readonly sampleRate: number;
  private buf: Int16Array;
  private len = 0;
  private index = 0;
  private released = false;
  /** Frame the quiet scan resumes from, and the frame up to which partials were already handed out. */
  private scanFrom = 0;
  private scannedTo = 0;
  private partialAt = 0;
  private part = 0;

  constructor(
    private readonly emit: (w: CaptureWindow) => void,
    framesPerWindow = FRAMES_PER_WINDOW,
    sampleRate = CAPTURE_SAMPLE_RATE,
    private readonly opts: WindowBufferOptions = {},
  ) {
    this.capacity = framesPerWindow * 2;
    this.sampleRate = sampleRate;
    this.minFrames = Math.min(framesPerWindow, opts.minFrames ?? sampleRate * MIN_WINDOW_SECONDS);
    this.fixed = { minFrames: this.minFrames, maxFrames: framesPerWindow };
    this.partialFrames = opts.onPartial ? Math.max(1, opts.partialFrames ?? sampleRate * PARTIAL_SECONDS) : 0;
    this.buf = new Int16Array(this.capacity);
  }

  /** The bounds in force now, in frames. A throwing bounds getter falls back to the fixed ones. */
  private limits(): { minFrames: number; maxFrames: number } {
    const b = this.opts.bounds;
    if (!b) return this.fixed;
    try { return boundsToFrames(typeof b === "function" ? b() : b, this.sampleRate, this.capacity >> 1); }
    catch { return this.fixed; }
  }

  /** Append interleaved stereo Int16 samples; emit windows as they complete. */
  push(samples: Int16Array): void {
    if (this.released) return;
    let off = 0;
    while (off < samples.length) {
      const lim = this.limits();
      const cap = lim.maxFrames * 2;
      // The cap shrank under the window in progress (Live assist turned on): end it now.
      if (this.len >= cap) { this.cut(cap >> 1); continue; }
      const take = Math.min(cap - this.len, samples.length - off);
      this.buf.set(samples.subarray(off, off + take), this.len);
      this.len += take;
      off += take;
      if (this.len === cap) { this.cut(cap >> 1); continue; }
      this.maybeCutAtQuiet(lim);
      this.maybePartial();
    }
  }

  private maybeCutAtQuiet(lim: { minFrames: number; maxFrames: number }): void {
    const frames = this.len >> 1;
    const minFrames = lim.minFrames;
    if (minFrames >= lim.maxFrames || frames < minFrames) return;
    // Look again only once another detector block has arrived (pushes are ~128 frames each).
    if (frames - this.scannedTo < Math.round(this.sampleRate * QUIET_BLOCK_SECONDS)) return;
    this.scannedTo = frames;
    const runFrames = Math.ceil(this.sampleRate * QUIET_RUN_SECONDS);
    const from = Math.max(this.scanFrom, minFrames - runFrames);
    const at = findQuietCut(this.buf, from, frames, minFrames, this.sampleRate);
    if (at > 0) { this.cut(at); return; }
    // Resume next time a little before the end, so a pause straddling two pushes is still seen.
    this.scanFrom = Math.max(from, frames - runFrames);
  }

  private maybePartial(): void {
    if (!this.partialFrames) return;
    const frames = this.len >> 1;
    if (frames - this.partialAt < this.partialFrames) return;
    const pcm = this.buf.slice(this.partialAt * 2, frames * 2);
    this.partialAt = frames;
    this.opts.onPartial?.({ index: this.index, part: this.part++, pcm, sampleRate: this.sampleRate });
  }

  /** Emit frames [0, atFrame) as a window; keep the rest as the start of the next one. */
  private cut(atFrame: number): void {
    const end = atFrame * 2;
    // Copy out so the emitted window is owned by the consumer and our buffer can be reused.
    const pcm = this.buf.slice(0, end);
    this.buf.copyWithin(0, end, this.len);
    this.len -= end;
    this.scanFrom = 0;
    this.scannedTo = 0;
    this.partialAt = 0; // the carried-over samples haven't been handed out as part of the NEXT window
    this.part = 0;
    this.emit({ pcm, sampleRate: this.sampleRate, channels: 2, index: this.index++ });
  }

  /**
   * Flush the partial tail as exactly ONE trailing window (or none if empty), then release.
   * Guarantees no sample loss and no double-count: a full window already flushed leaves len===0 →
   * no extra window. Idempotent — a second flush after release does nothing.
   */
  flush(): void {
    if (this.released) return;
    if (this.len > 0) {
      const pcm = this.buf.slice(0, this.len);
      this.len = 0;
      this.emit({ pcm, sampleRate: this.sampleRate, channels: 2, index: this.index++ });
    }
    this.release();
  }

  /** Drop the buffer and stop accepting samples. Idempotent. */
  release(): void {
    this.released = true;
    this.len = 0;
    this.buf = new Int16Array(0);
  }

  get isReleased(): boolean {
    return this.released;
  }
}
