// Capture seam for online-meeting two-channel capture (ticket F2, approach #2:
// "one shared StereoCaptureCore + thin source adapters"). The CaptureProvider interface is the
// contract both shells implement; the factory selects the concrete provider from the SAME capability
// probe that gates the /meeting route — Electron when the preload bridge is present (native
// loopback), the browser path otherwise (getUserMedia + getDisplayMedia).
//
// Both providers acquire their two tracks (mic = "Me" → ch0, system/remotes → ch1) differently but
// hand them to the SAME StereoCaptureCore, which owns the Web Audio graph + the 30–45 s windowing.
//
// Resilience: a recording keeps going through device trouble. A saved mic that's gone falls back to
// the default one; a mic that disconnects mid-meeting (AirPods, USB) is re-acquired and hot-swapped
// into the running graph; lost call audio leaves a mic-only recording (one re-acquire is tried); a
// suspended AudioContext is resumed or rebuilt. Only when nothing at all can be heard does capture
// end — and the controller still saves what was captured.
//
// Audio leaves through onWindow / onPartial only; on the desktop the controller keeps it encrypted
// in the pending-audio spool until it's transcribed. Importing this module has zero side effects;
// constructing a provider never touches Web Audio — only start() does.
import { detectCaptureCapability, type CaptureCapability } from "../local/captureCapability";
import {
  CAPTURE_SAMPLE_RATE,
  StereoWindowBuffer,
  hasAudioTrack,
  resolveEchoPolicy,
  NO_AUDIO_TRACK_MESSAGE,
  type AudioOutputKind,
  type CapturePartial,
  type WindowBounds,
} from "./stereoCore";
import { describeMediaError, isMissingDevice } from "./mediaErrors";

/** A captured 30–45 s window of interleaved 2-channel PCM (mic→ch0 "Me", system→ch1 remotes). */
export interface CaptureWindow {
  /** Interleaved linear16 stereo PCM for this window. */
  pcm: Int16Array;
  sampleRate: number;
  channels: 2;
  /** Monotonic window index since start (0-based). */
  index: number;
}

export interface CaptureStartOptions {
  /** Preferred microphone deviceId; undefined → system default. */
  micDeviceId?: string;
  /** Callback invoked per completed window. */
  onWindow?: (w: CaptureWindow) => void;
  /** New samples of the window in progress, every ~10 s (crash safety: the desktop spools them). */
  onPartial?: (p: CapturePartial) => void;
  /** Where windows are cut (read as audio arrives, so it can change mid-recording). Default 30–45 s. */
  windowBounds?: () => WindowBounds;
  /** Callback for a fatal capture error (nothing left to capture, permission denied, no-audio-track). */
  onError?: (err: Error) => void;
  /** Something the user should know while recording continues (mic switched, call audio lost…). */
  onNotice?: (message: string) => void;
  /** Output device kind for the echo policy (spec §6). Defaults to "headphones" (the ideal,
   *  no-bleed case); the capture UI passes the detected value. */
  output?: AudioOutputKind;
  /** Optional input levels in [0,1] for the mic and the system channel, emitted ~10×/s. */
  onLevel?: (me: number, them: number) => void;
  /** Desktop: keep the display stream's video track (for screenshots) instead of dropping it. */
  keepVideo?: boolean;
  /** Desktop: the live streams once capture starts — the screen track only when `keepVideo`. */
  onStreams?: (mic: MediaStream, system: MediaStream, video: MediaStreamTrack | null) => void;
}

/** The single capture contract. Both ElectronCapture and BrowserCapture implement it. */
export interface CaptureProvider {
  /** Which runtime this provider targets — for diagnostics / UI copy. */
  readonly kind: "electron" | "browser";
  /** Begin two-channel capture. Resolves once streams are live; rejects if capture can't start. */
  start(options?: CaptureStartOptions): Promise<void>;
  /** Stop capture and release all audio resources. Idempotent. */
  stop(): Promise<void>;
}

/** Shown when capture ends because nothing at all can be heard any more (see StereoCaptureCore). */
export const STREAM_ENDED_MESSAGE = "Capture stream ended.";
export const MIC_LOST_MESSAGE =
  "The microphone was disconnected. Sutra is still recording the call audio and will switch to a microphone as soon as one is connected.";
export const CALL_AUDIO_LOST_MESSAGE = "Sutra stopped hearing the call audio — it's still recording your microphone.";
export const CALL_AUDIO_BACK_MESSAGE = "The call audio is back — Sutra is recording both sides again.";
export const AUDIO_RESTARTED_MESSAGE = "The audio system paused, so Sutra restarted it and kept recording.";
const micSwitchedMessage = (label: string) => `The microphone was disconnected — Sutra switched to ${label} and kept recording.`;
const micFallbackMessage = (label: string) => `Your chosen microphone isn't connected, so Sutra is using ${label}.`;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isLive = (t: MediaStreamTrack) => (t as { readyState?: string }).readyState !== "ended";
function micLabel(s: MediaStream): string {
  const l = s.getAudioTracks()[0]?.label?.trim();
  return l ? `“${l}”` : "the default microphone";
}

/** The worklet module served from public/, resolved against the document so it works from the dev
 *  server AND from file:// in the packaged desktop app (an absolute "/worklets/…" path resolves to the
 *  filesystem root there and fails to load). */
function workletUrl(): string {
  try { return new URL("worklets/pcm-encoder.js", document.baseURI).href; } catch { return "worklets/pcm-encoder.js"; }
}

/** Accumulates per-channel energy from the worklet's interleaved chunks and reports RMS ~10×/s. */
class LevelMeter {
  private sum0 = 0; private sum1 = 0; private n = 0; private last = 0;
  constructor(private readonly sink: (me: number, them: number) => void, private readonly everyMs = 100) {}
  push(pcm: Int16Array): void {
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      const a = pcm[i] / 32768, b = pcm[i + 1] / 32768;
      this.sum0 += a * a; this.sum1 += b * b;
    }
    this.n += pcm.length >> 1;
    const now = Date.now();
    if (now - this.last >= this.everyMs && this.n > 0) {
      this.sink(Math.sqrt(this.sum0 / this.n), Math.sqrt(this.sum1 / this.n));
      this.sum0 = this.sum1 = this.n = 0;
      this.last = now;
    }
  }
}

/** Where the core gets a fresh stream when one is lost (the source adapters know how). */
interface StreamSources {
  /** The default microphone, or null if none can be opened. */
  mic(): Promise<MediaStream | null>;
  /** The call audio again, or null when it can't be had without the user. */
  system(): Promise<MediaStream | null>;
}

interface CoreHooks {
  onWindow?: (w: CaptureWindow) => void;
  onPartial?: (p: CapturePartial) => void;
  windowBounds?: () => WindowBounds;
  onLevel?: (me: number, them: number) => void;
  onNotice?: (message: string) => void;
  /** Nothing can be captured any more (or the graph can't be rebuilt). */
  onFatal: (err: Error) => void;
}

type Side = "mic" | "sys";

/**
 * StereoCaptureCore — the shared Web Audio engine. Given an already-acquired mic stream and system
 * stream it builds AudioContext(48k) → ChannelMerger(2) → AudioWorklet(pcm-encoder) and routes the
 * worklet's interleaved linear16 stereo PCM into a StereoWindowBuffer.
 *
 * The window buffer outlives the graph: a lost mic is swapped for a new one, and a suspended context is
 * resumed or rebuilt, without cutting the window in progress. stop() is idempotent and releases everything.
 */
class StereoCaptureCore {
  private ctx: AudioContext | null = null;
  private merger: ChannelMergerNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private nodes: Record<Side, MediaStreamAudioSourceNode | null> = { mic: null, sys: null };
  private streams: Record<Side, MediaStream | null> = { mic: null, sys: null };
  private reacquiring: Record<Side, boolean> = { mic: false, sys: false };
  private sysRetried = false;
  private micLost = false;
  private buffer: StereoWindowBuffer | null = null;
  private meter: LevelMeter | null = null;
  private hooks: CoreHooks = { onFatal: () => {} };
  private rebuilding = false;
  private fatal = false;
  private stopped = false;
  private offDeviceChange: (() => void) | null = null;

  constructor(private readonly sources: StreamSources) {}

  /** Wire the graph and start emitting windows. The two streams must already be live. */
  async run(micStream: MediaStream, sysStream: MediaStream, hooks: CoreHooks): Promise<void> {
    this.hooks = hooks;
    this.streams = { mic: micStream, sys: sysStream };
    this.buffer = new StereoWindowBuffer((w) => hooks.onWindow?.(w), undefined, undefined, { onPartial: hooks.onPartial, bounds: hooks.windowBounds });
    this.meter = hooks.onLevel ? new LevelMeter(hooks.onLevel) : null;
    await this.buildGraph();
    this.watch("mic", micStream);
    this.watch("sys", sysStream);
    // A device unplugged (or plugged back in) while recording.
    const md = navigator?.mediaDevices as (MediaDevices & EventTarget) | undefined;
    if (md && typeof md.addEventListener === "function") {
      const h = () => void this.checkDevices();
      md.addEventListener("devicechange", h);
      this.offDeviceChange = () => md.removeEventListener?.("devicechange", h);
    }
  }

  private async buildGraph(): Promise<void> {
    const ctx = new AudioContext({ sampleRate: CAPTURE_SAMPLE_RATE });
    this.ctx = ctx;
    await ctx.audioWorklet.addModule(workletUrl());
    const merger = ctx.createChannelMerger(2);
    const worklet = new AudioWorkletNode(ctx, "pcm-encoder", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 2,
      channelCountMode: "explicit",
    });
    worklet.port.onmessage = (e: MessageEvent) => {
      if (this.ctx !== ctx) return; // a replaced graph's last messages
      // The worklet posts the interleaved Int16 buffer; wrap and feed the window buffer.
      const chunk = new Int16Array(e.data as ArrayBuffer);
      this.meter?.push(chunk);
      this.buffer?.push(chunk);
    };
    merger.connect(worklet);
    this.merger = merger;
    this.worklet = worklet;
    // mic → channel 0 ("Me"), system → channel 1 (remotes). Never a single mixed channel.
    this.connect("mic");
    this.connect("sys");
    // Sleep, an audio-route change or the OS can suspend the context: resume it, or rebuild.
    ctx.onstatechange = () => void this.onContextState(ctx);
  }

  /** (Re)connect one side's stream into the merger; an absent side is silence on its channel. */
  private connect(side: Side): void {
    try { this.nodes[side]?.disconnect(); } catch { /* already gone */ }
    this.nodes[side] = null;
    const ctx = this.ctx, merger = this.merger, stream = this.streams[side];
    if (!ctx || !merger || !stream || !stream.getAudioTracks().some(isLive)) return;
    const node = ctx.createMediaStreamSource(stream);
    node.connect(merger, 0, side === "mic" ? 0 : 1);
    this.nodes[side] = node;
  }

  private watch(side: Side, stream: MediaStream): void {
    for (const t of stream.getAudioTracks()) {
      // Our own stop() also ends tracks — not an error (trackEnded checks `stopped`).
      t.addEventListener("ended", () => void this.trackEnded(side, stream), { once: true });
    }
  }

  private attach(side: Side, stream: MediaStream): void {
    this.streams[side] = stream;
    this.connect(side);
    this.watch(side, stream);
  }

  /** One side's stream is gone: keep recording the other, and try to get it back. */
  private async trackEnded(side: Side, stream: MediaStream): Promise<void> {
    if (this.stopped || this.streams[side] !== stream) return; // stale stream, or our own stop
    this.streams[side] = null;
    try { this.nodes[side]?.disconnect(); } catch { /* ignore */ }
    this.nodes[side] = null;
    stopAll(stream.getTracks());
    if (side === "mic") await this.reacquireMic();
    else await this.reacquireSystem();
    this.checkNothingLeft();
  }

  private async reacquireMic(): Promise<void> {
    if (this.reacquiring.mic || this.stopped) return;
    this.reacquiring.mic = true;
    try {
      // The OS often needs a moment to settle on the new default input after a disconnect.
      for (const wait of [0, 1000, 3000]) {
        if (wait) await sleep(wait);
        if (this.stopped) return;
        const s = await this.sources.mic().catch(() => null);
        if (!s || !s.getAudioTracks().length) continue;
        if (this.stopped) { stopAll(s.getTracks()); return; }
        this.attach("mic", s);
        this.micLost = false;
        this.hooks.onNotice?.(micSwitchedMessage(micLabel(s)));
        return;
      }
      if (!this.micLost) { this.micLost = true; if (this.streams.sys) this.hooks.onNotice?.(MIC_LOST_MESSAGE); }
    } finally {
      this.reacquiring.mic = false;
    }
  }

  private async reacquireSystem(): Promise<void> {
    if (this.stopped) return;
    if (this.streams.mic) this.hooks.onNotice?.(CALL_AUDIO_LOST_MESSAGE);
    if (this.sysRetried || this.reacquiring.sys) return;
    this.sysRetried = true; // once: asking again and again could pop up pickers / permission prompts
    this.reacquiring.sys = true;
    try {
      await sleep(500);
      if (this.stopped) return;
      const s = await this.sources.system().catch(() => null);
      if (!s) return;
      if (this.stopped) { stopAll(s.getTracks()); return; }
      this.attach("sys", s);
      this.hooks.onNotice?.(CALL_AUDIO_BACK_MESSAGE);
    } finally {
      this.reacquiring.sys = false;
    }
  }

  /** Only when neither side can be captured (and nothing is being re-acquired) does capture end. */
  private checkNothingLeft(): void {
    if (this.stopped || this.fatal) return;
    if (this.streams.mic || this.streams.sys || this.reacquiring.mic || this.reacquiring.sys) return;
    this.fatal = true;
    this.hooks.onFatal(new Error(STREAM_ENDED_MESSAGE));
  }

  /** devicechange: notice a mic that vanished without an `ended` event, or pick one up again. */
  private async checkDevices(): Promise<void> {
    if (this.stopped) return;
    const mic = this.streams.mic;
    if (!mic) {
      if (this.micLost) { await this.reacquireMic(); this.checkNothingLeft(); }
      return;
    }
    const track = mic.getAudioTracks()[0];
    if (!track) return;
    if (!isLive(track)) return void this.trackEnded("mic", mic);
    const id = track.getSettings?.().deviceId;
    if (!id || id === "default" || id === "communications") return; // follows the OS default anyway
    const devices = await navigator.mediaDevices?.enumerateDevices?.().catch(() => null);
    if (devices && devices.length && !devices.some((d) => d.kind === "audioinput" && d.deviceId === id)) {
      await this.trackEnded("mic", mic);
    }
  }

  private async onContextState(ctx: AudioContext): Promise<void> {
    if (this.stopped || ctx !== this.ctx) return;
    const st = ctx.state as string; // "interrupted" exists on some platforms
    if (st === "running") return;
    if (st !== "closed") {
      try { await ctx.resume(); } catch { /* rebuild below */ }
      await sleep(1000);
      if (this.stopped || ctx !== this.ctx || (ctx.state as string) === "running") return;
    }
    await this.rebuild();
  }

  /** Throw the graph away and build a new one around the same streams and window buffer. */
  private async rebuild(): Promise<void> {
    if (this.rebuilding || this.stopped) return;
    this.rebuilding = true;
    try {
      await this.teardownGraph();
      if (this.stopped) return;
      await this.buildGraph();
      this.hooks.onNotice?.(AUDIO_RESTARTED_MESSAGE);
    } catch (e) {
      if (!this.stopped && !this.fatal) { this.fatal = true; this.hooks.onFatal(new Error(describeMediaError(e, "The audio system stopped and couldn't be restarted."))); }
    } finally {
      this.rebuilding = false;
    }
  }

  private async teardownGraph(): Promise<void> {
    const ctx = this.ctx;
    this.ctx = null;
    try { this.worklet?.port.close(); } catch { /* ignore */ }
    for (const n of [this.worklet, this.merger, this.nodes.mic, this.nodes.sys]) {
      try { n?.disconnect(); } catch { /* ignore */ }
    }
    this.worklet = null;
    this.merger = null;
    this.nodes = { mic: null, sys: null };
    if (ctx && ctx.state !== "closed") {
      try { await ctx.close(); } catch { /* ignore */ }
    }
  }

  /** Idempotent teardown: flush the tail window, stop tracks, close the context, release the buffer. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.offDeviceChange?.();
    this.offDeviceChange = null;
    try {
      this.buffer?.flush();
    } finally {
      this.buffer = null;
      for (const s of [this.streams.mic, this.streams.sys]) if (s) stopAll(s.getTracks());
      this.streams = { mic: null, sys: null };
      await this.teardownGraph();
    }
  }
}

/** Stop every track in a list, swallowing errors — used to clean up after a failed start(). */
function stopAll(tracks: readonly MediaStreamTrack[]): void {
  for (const t of tracks) {
    try {
      t.stop();
    } catch {
      /* ignore */
    }
  }
}

/** Build mic getUserMedia constraints from the start options + echo policy. */
function micConstraints(options?: CaptureStartOptions, deviceId = options?.micDeviceId): MediaStreamConstraints {
  const policy = resolveEchoPolicy(options?.output ?? "headphones");
  const audio: MediaTrackConstraints = {
    echoCancellation: policy.micEchoCancellation,
    noiseSuppression: true,
    autoGainControl: true,
  };
  if (deviceId) audio.deviceId = { exact: deviceId };
  return { audio };
}

/** Open the mic: the saved one, or — when it isn't connected — the default one, saying which. */
async function openMic(md: MediaDevices, options?: CaptureStartOptions): Promise<MediaStream> {
  try {
    return await md.getUserMedia(micConstraints(options));
  } catch (e) {
    if (options?.micDeviceId && isMissingDevice(e)) {
      let s: MediaStream;
      try { s = await md.getUserMedia(micConstraints(options, undefined)); } catch (e2) { throw new Error(describeMediaError(e2)); }
      options.onNotice?.(micFallbackMessage(micLabel(s)));
      return s;
    }
    throw new Error(describeMediaError(e));
  }
}

/** What differs between the two shells: how the call audio is asked for and how refusal reads. */
interface DisplayRequest {
  constraints(options?: CaptureStartOptions): DisplayMediaStreamOptions;
  /** Map a getDisplayMedia rejection to the error to surface. */
  mapError(e: any): Error;
}

/** Shared start/stop for both shells. */
abstract class StereoCaptureBase implements CaptureProvider {
  abstract readonly kind: "electron" | "browser";
  protected abstract readonly display: DisplayRequest;
  protected abstract readonly unavailableMessage: string;
  private core: StereoCaptureCore | null = null;
  private video: MediaStreamTrack[] = [];

  async start(options?: CaptureStartOptions): Promise<void> {
    const acquired: MediaStreamTrack[] = [];
    try {
      const md = navigator?.mediaDevices;
      if (!md?.getUserMedia || !md.getDisplayMedia) throw new Error(this.unavailableMessage);
      const micStream = await openMic(md, options);
      acquired.push(...micStream.getTracks());

      const sysStream = await md.getDisplayMedia(this.display.constraints(options)).catch((e) => { throw this.display.mapError(e); });
      acquired.push(...sysStream.getTracks());

      // Hard guard: a display stream with no audio track means the user skipped the checkbox — never
      // proceed with a one-channel window; stop the acquired tracks and prompt a re-share.
      if (!hasAudioTrack(sysStream)) {
        stopAll(acquired);
        const err = new Error(NO_AUDIO_TRACK_MESSAGE);
        if (options?.onError) return void options.onError(err);
        throw err;
      }
      // The video track is dropped (audio only) unless screenshots are on.
      if (options?.keepVideo) this.video = sysStream.getVideoTracks();
      else for (const v of sysStream.getVideoTracks()) v.stop();
      options?.onStreams?.(micStream, sysStream, this.video[0] ?? null);

      const sources: StreamSources = {
        mic: () => md.getUserMedia(micConstraints(options, undefined)),
        system: async () => {
          const s = await md.getDisplayMedia(this.display.constraints(options));
          for (const v of s.getVideoTracks()) v.stop(); // screenshots keep the first screen's track
          if (hasAudioTrack(s)) return s;
          stopAll(s.getTracks());
          return null;
        },
      };
      this.core = new StereoCaptureCore(sources);
      await this.core.run(micStream, sysStream, {
        onWindow: options?.onWindow, onPartial: options?.onPartial, windowBounds: options?.windowBounds, onLevel: options?.onLevel, onNotice: options?.onNotice,
        onFatal: (err) => options?.onError?.(err),
      });
    } catch (err) {
      stopAll(acquired);
      this.core = null;
      this.video = [];
      const e = err instanceof Error && err.message ? err : new Error(describeMediaError(err));
      if (options?.onError && e.message !== NO_AUDIO_TRACK_MESSAGE) {
        return void options.onError(e);
      }
      throw e;
    }
  }

  async stop(): Promise<void> {
    const core = this.core;
    this.core = null;
    for (const v of this.video) v.stop();
    this.video = [];
    await core?.stop();
  }
}

/** PURE: why the call audio couldn't be captured, for this platform. macOS: Screen & System Audio
 *  Recording is off. Windows: there was no display to capture the call's sound from (a locked screen, a
 *  remote desktop session). The recorder then records the mic only. */
export function systemAudioDeniedMessage(platform: string | null | undefined): string {
  if (platform === "win32") return "Sutra couldn't capture the call's audio: Windows had no display to capture it from (for example a locked screen or a remote desktop session). Recording continues with your microphone.";
  if (platform && platform !== "darwin") return "Sutra couldn't capture the call's audio on this computer. Recording continues with your microphone.";
  return "Sutra isn't allowed to hear the call. Turn Sutra on in System Settings → Privacy & Security → Screen & System Audio Recording.";
}

/** Shown when the call audio is refused (see systemAudioDeniedMessage); compared by identity in recorder.tsx. */
export const SYSTEM_AUDIO_DENIED_MESSAGE = systemAudioDeniedMessage((globalThis as { sutraDesktop?: { platform?: string } }).sutraDesktop?.platform);

/**
 * Desktop shell: the system loopback source is granted by the Electron main process
 * (setDisplayMediaRequestHandler({ audio: 'loopback' })) — the renderer still calls getDisplayMedia,
 * which the handler intercepts and fulfils with the loopback track (no screen-picker). The mic comes
 * from getUserMedia. Both feed the shared StereoCaptureCore.
 */
export class ElectronCapture extends StereoCaptureBase {
  readonly kind = "electron" as const;
  protected readonly unavailableMessage = "Audio capture is unavailable in this runtime.";
  protected readonly display: DisplayRequest = {
    // A video track is requested per spec (display-media requires it) and dropped unless screenshots are on.
    constraints: (options) => ({
      video: true,
      audio: { suppressLocalAudioPlayback: resolveEchoPolicy(options?.output ?? "headphones").suppressLocalAudioPlayback } as MediaTrackConstraints,
    }),
    mapError: (e) => {
      if (e?.name === "NotAllowedError" || e?.name === "AbortError" || e?.name === "NotFoundError") return new Error(SYSTEM_AUDIO_DENIED_MESSAGE);
      return e instanceof Error && e.message ? e : new Error(describeMediaError(e, "Sutra couldn't start hearing the call."));
    },
  };
}

/**
 * Web shell (Chrome/Edge PWA): mic via getUserMedia + system/tab audio via getDisplayMedia, merged
 * to 2-channel PCM through the shared StereoCaptureCore. The no-audio-track guard catches a skipped
 * "share audio" checkbox before any one-channel window is produced.
 */
export class BrowserCapture extends StereoCaptureBase {
  readonly kind = "browser" as const;
  protected readonly unavailableMessage = "This browser can't capture meeting audio. Use the desktop app or Chrome/Edge.";
  protected readonly display: DisplayRequest = {
    constraints: (options) => ({
      video: true,
      audio: {
        // systemAudio:'include' asks Chrome to offer the system/tab audio checkbox.
        systemAudio: "include",
        suppressLocalAudioPlayback: resolveEchoPolicy(options?.output ?? "headphones").suppressLocalAudioPlayback,
      } as MediaTrackConstraints,
    }),
    mapError: (e) => (e instanceof Error && e.message ? e : new Error(describeMediaError(e, "Sharing the meeting audio didn't start."))),
  };
}

/**
 * Select the capture provider for the current runtime from the shared capability contract:
 * Electron renderer → ElectronCapture, everything else → BrowserCapture. Importing/calling this in a
 * plain browser or jsdom test env does NOT crash — constructing a provider never touches Web Audio;
 * only start() does. An optional capability can be injected (tests / to reuse the gate's probe).
 */
export function createCaptureProvider(capability?: CaptureCapability): CaptureProvider {
  const cap = capability ?? detectCaptureCapability();
  return cap.isElectron ? new ElectronCapture() : new BrowserCapture();
}
