// Meeting capture controller — framework-agnostic lifecycle for one two-channel recording:
//   start → (each 30–45 s window) spool + transcribe → stop: drain (with a deadline) → close → notes.
// The React recorder (src/app/recorder.tsx) wires it to state via callbacks; unit tests drive it
// directly with a mocked provider + api (no DOM, no Web Audio, no DB).
//
// Channel strategy ("split", the default): each window's stereo PCM is split into your mic (ch0) and the
// meeting audio (ch1); each channel with actual speech is downsampled to 16 kHz mono and transcribed on
// its own, tagged with its channel. That gives exact "Me" vs remote attribution with ANY speech provider
// (the default OpenAI STT ignores stereo) and skips paying for a silent channel. "stereo" keeps the
// older behaviour: one 2-channel WAV with the provider asked to split channels itself.
//
// Audio on the desktop is kept encrypted in the pending-audio spool from the moment it's captured (the
// window in progress every ~10 s, each finished window before it's transcribed) and deleted once its
// transcript is stored — see uploader.ts. A failed window is retried, then kept for a later retry;
// it is never dropped. Elsewhere (browser) it lives in memory only, with the same retries.

import { MeetingMedia, type MediaSink } from "./meetingMedia";
import { STREAM_ENDED_MESSAGE, type CaptureProvider, type CaptureWindow, type CaptureStartOptions } from "./CaptureProvider";
import { DEFAULT_WINDOW_BOUNDS, type AudioOutputKind, type WindowBounds } from "./stereoCore";
import { windowToWavBlob } from "./wav";
import { MIN_VOICED_SECONDS, STT_SAMPLE_RATE, deinterleave, downsample, gateEcho, voicedSeconds } from "./channels";
import type { IngestChannelOpts } from "../local/ingest";
import { NOTHING_TO_RECORD_MESSAGE, errorText } from "./mediaErrors";
import { WindowUploader, liveSessions, type AudioSpool, type UploadPart } from "./uploader";

/** The slice of `api` this controller needs — injected so tests can mock it without the DB. */
export interface MeetingApi {
  createSession(device?: string, kind?: "meeting" | "ambient", sourceApp?: string | null, project?: number | null): Promise<{ id: number }>;
  ingestWindow(
    sid: number,
    blob: Blob,
    index: number,
    filename?: string,
    windowStartMs?: number,
    channelOpts?: boolean | IngestChannelOpts,
  ): Promise<{ turns?: any[] } | undefined>;
  closeSession(sid: number): Promise<unknown>;
  processSession(sid: number, projectId?: number | null): Promise<any>;
}

/** Reactive surface the controller reports through. */
export interface MeetingCallbacks {
  onError?: (message: string | null) => void;
  /** Live in-flight upload count (increments on send, decrements on settle). */
  onInflight?: (n: number) => void;
  /** Count of windows emitted so far (one per completed capture window). */
  onWindows?: (n: number) => void;
  /** New turns appended from a window's transcription. */
  onTurns?: (turns: any[]) => void;
  /** Capture lifecycle: idle ↔ capturing, plus processing + ended-recovery. */
  onPhase?: (phase: MeetingPhase) => void;
  /** Input levels in [0,1] for the mic ("me") and the meeting audio ("them"), ~10×/s. */
  onLevel?: (me: number, them: number) => void;
  /** The session finished processing (result of api.processSession, plus the session id). */
  onProcessed?: (result: any, sessionId: number) => void | Promise<void>;
  /** Asked once capture has stopped, before the notes are written: the project this meeting is for
   *  (null = none, undefined = let Sutra decide). Waited on for at most `projectDeadlineMs`. */
  chooseProject?: () => Promise<number | null | undefined>;
  /** Recording continues, but something changed the user should know (mic switched, call audio lost…). */
  onNotice?: (message: string) => void;
  /** Parts that failed every transcription attempt (kept in the spool for a later retry); `part` is the
   *  stretch that just failed. */
  onFailedParts?: (n: number, reason: string, part?: UploadPart) => void;
}

export type MeetingPhase = "idle" | "capturing" | "processing" | "ended";
export type ChannelMode = "split" | "stereo";

export interface MeetingControllerOptions extends MeetingCallbacks {
  provider: CaptureProvider;
  api: MeetingApi;
  /** Desktop, "Take screenshots during meetings": where screenshots + audio go until confirmed. */
  media?: MediaSink | null;
  /** Selected mic deviceId (undefined → system default). */
  micDeviceId?: string;
  /** Output kind (headphones/speakers) → echo policy. */
  output?: AudioOutputKind;
  /** The project picked before recording (id, null = no project); undefined = Auto. Stored on the session. */
  project?: number | null;
  /** The detected meeting app ("Google Chrome", "Zoom"), stored on the session for the notes header. */
  sourceApp?: string | null;
  /** See file header. Defaults to "split". */
  channelMode?: ChannelMode;
  /** Desktop: where audio is kept (encrypted) until it's transcribed. None → memory only. */
  spool?: AudioSpool | null;
  /** Waits between transcription attempts (tests pass zeros). */
  retryDelaysMs?: readonly number[];
  /** Stop waits this long for the last windows before writing the notes; the rest finish in the
   *  background (still spooled) and the notes are refreshed when they're done. */
  drainDeadlineMs?: number;
  /** The project question never holds the notes back longer than this. */
  projectDeadlineMs?: number;
  /** Where windows are cut (default 30–45 s; Live assist uses 8–20 s). Changeable later with
   *  setWindowBounds(). More windows = more spool entries and engine calls, each the same as before. */
  windowBounds?: WindowBounds;
}

export const DRAIN_DEADLINE_MS = 60_000;
export const PROJECT_DEADLINE_MS = 15_000;

/** A finished window → the parts to transcribe (per voiced channel, or one stereo WAV). PURE apart from
 *  Blob; shared with launch-time recovery so a recovered window is split exactly like a live one. */
export function windowParts(w: CaptureWindow, startMs: number, mode: ChannelMode = "split"): UploadPart[] {
  const durationMs = Math.round(((w.pcm.length / w.channels) / w.sampleRate) * 1000);
  if (mode === "stereo") {
    return [{ blob: windowToWavBlob(w.pcm, w.sampleRate, w.channels), filename: `window-${w.index}.wav`, startMs, channel: null, multichannel: true, sampleRate: w.sampleRate, durationMs }];
  }
  const parts: UploadPart[] = [];
  const call = deinterleave(w.pcm, 1);
  for (const channel of [0, 1] as const) {
    // Your mic: minus the call it heard through the speakers (see gateEcho).
    const mono = channel === 0 ? gateEcho(deinterleave(w.pcm, 0), call, w.sampleRate) : call;
    if (voicedSeconds(mono, w.sampleRate) < MIN_VOICED_SECONDS) continue; // silence on this side
    const pcm16k = downsample(mono, w.sampleRate, STT_SAMPLE_RATE);
    parts.push({
      blob: windowToWavBlob(pcm16k, STT_SAMPLE_RATE, 1), filename: `window-${w.index}-${channel === 0 ? "me" : "them"}.wav`,
      startMs, channel, sampleRate: STT_SAMPLE_RATE, durationMs,
    });
  }
  return parts;
}

/** The re-share prompt message for the missed "share audio" checkbox (re-exported for the UI/tests). */
export { NO_AUDIO_TRACK_MESSAGE } from "./stereoCore";
export { STREAM_ENDED_MESSAGE };
/** Call-audio level that counts as someone talking, and the pause before it that makes it a new turn. */
const VOICE_LEVEL = 0.015, VOICE_GAP_MS = 1500; // raw RMS, like channels.voicedSeconds's 0.012

/**
 * Drives one meeting-capture lifecycle. Construct, call start(); each completed CaptureWindow is
 * transcribed (per channel by default); stop() drains in-flight uploads then closes + processes the
 * session. Idempotent stop()/teardown().
 */
export class MeetingController {
  private readonly provider: CaptureProvider;
  private readonly api: MeetingApi;
  private readonly cb: MeetingCallbacks;
  private readonly opts: MeetingControllerOptions;

  private sid: number | null = null;
  private windows = 0;
  private uploader: WindowUploader | null = null;
  private capturing = false;
  private stopping = false;
  /** Wall-clock start of the capture and the running audio offset, so each window's turns get the
   *  real time they were SPOKEN (not the time the window finished). */
  private media: MeetingMedia | null = null;
  private startedAt = 0;
  private offsetMs = 0;
  private bounds: WindowBounds;

  constructor(opts: MeetingControllerOptions) {
    this.provider = opts.provider;
    this.api = opts.api;
    this.cb = opts;
    this.opts = opts;
    this.bounds = opts.windowBounds ?? DEFAULT_WINDOW_BOUNDS;
  }

  get sessionId(): number | null {
    return this.sid;
  }

  /** The window bounds in force (the capture core reads them as audio arrives). */
  get windowBounds(): WindowBounds {
    return this.bounds;
  }

  /** Cut windows differently from now on (Live assist turned on/off mid-recording). The window in
   *  progress ends at the new cap if it is already past it. */
  setWindowBounds(b: WindowBounds): void {
    this.bounds = b;
  }

  /** Begin capture: open a session, then start the provider once with the wired options. */
  async start(): Promise<void> {
    if (this.capturing) return;
    this.cb.onError?.(null);
    this.windows = 0;
    this.offsetMs = 0;
    this.cb.onWindows?.(0);
    try {
      const s = this.opts.project === undefined
        ? await this.api.createSession(this.provider.kind, "meeting", this.opts.sourceApp ?? null)
        : await this.api.createSession(this.provider.kind, "meeting", this.opts.sourceApp ?? null, this.opts.project);
      this.sid = s.id;
      this.startedAt = Date.now();
      const uploader = this.newUploader();
      this.uploader = uploader;
      liveSessions.add(s.id);
      await this.opts.spool?.begin(s.id, { kind: "meeting" }).catch(() => {}); // a broken spool degrades on first write
      const sink = this.opts.media;
      const startOpts: CaptureStartOptions = {
        micDeviceId: this.opts.micDeviceId,
        output: this.opts.output,
        onWindow: (w) => this.handleWindow(w),
        windowBounds: () => this.bounds,
        // The window in progress, so a crash loses at most ~10 s. Its start = the capture start + offset.
        onPartial: (p) => { if (this.sid != null) uploader.partial(this.sid, p.index, p.part, this.startedAt + this.offsetMs, p.sampleRate, p.pcm); },
        onNotice: (m) => this.cb.onNotice?.(m),
        onError: (err) => this.handleCaptureError(err),
        onLevel: (me: number, them: number) => { this.cb.onLevel?.(me, them); this.watchVoice(them); },
        ...(sink ? {
          keepVideo: true,
          onStreams: (mic: MediaStream, sys: MediaStream, video: MediaStreamTrack | null) => {
            if (this.sid == null) return;
            this.media = new MeetingMedia(this.sid, sink, (m) => this.cb.onError?.(m));
            void this.media.start(video, [mic, sys]);
          },
        } : {}),
      };
      await this.provider.start(startOpts);
      if (this.sid == null) return; // a synchronous onError during start already unwound us
      this.capturing = true;
      this.cb.onPhase?.("capturing");
    } catch (err: any) {
      // A failed start (permission denial, runtime guard) must leave NO open session and stay usable.
      await this.discardSession();
      this.capturing = false;
      this.cb.onPhase?.("idle");
      this.cb.onError?.(errMessage(err));
    }
  }

  private newUploader(): WindowUploader {
    return new WindowUploader({
      api: this.api,
      spool: this.opts.spool,
      retryDelaysMs: this.opts.retryDelaysMs,
      onTurns: (t) => this.cb.onTurns?.(t),
      onInflight: (n) => this.cb.onInflight?.(n),
      onFailed: (n, reason, part) => this.cb.onFailedParts?.(n, reason, part),
      onNotice: (m) => this.cb.onNotice?.(m),
    });
  }

  /** Spool + transcribe a completed window (per voiced channel by default). */
  private handleWindow(w: CaptureWindow): void {
    this.windows += 1;
    this.cb.onWindows?.(this.windows);
    const windowStartMs = this.startedAt + this.offsetMs;
    this.offsetMs += Math.round(((w.pcm.length / w.channels) / w.sampleRate) * 1000);
    const sid = this.sid;
    if (sid == null || !this.uploader) return; // torn down (its partials stay spooled for recovery)
    // A silent window still commits (with no parts) so its spooled partials are dropped.
    this.uploader.sendWindow(sid, w.index, windowParts(w, windowStartMs, this.opts.channelMode ?? "split"));
  }

  /** Surface a fatal capture error from the provider and unwind to a usable state. */
  private handleCaptureError(err: Error): void {
    const msg = errMessage(err);
    if (msg === STREAM_ENDED_MESSAGE) {
      // Nothing at all can be heard any more (the provider already tried to recover the devices):
      // keep what we have, write the notes, offer a Restart.
      this.cb.onError?.(`${NOTHING_TO_RECORD_MESSAGE} What was recorded is being saved.`);
      void this.finishSession("ended");
    } else {
      this.cb.onError?.(msg);
      // No-audio-track / permission error before/at start: tear down, return to idle, no dangling session.
      this.capturing = false;
      void this.discardSession();
      this.cb.onPhase?.("idle");
    }
  }

  /** The call's audio coming back after a pause = someone (else) started talking: a screenshot then
   *  catches the call app highlighting who. Levels arrive ~10×/s. */
  private quietSince = 0;
  private watchVoice(them: number): void {
    const now = Date.now();
    if (them < VOICE_LEVEL) { if (!this.quietSince) this.quietSince = now; return; }
    if (this.quietSince && now - this.quietSince >= VOICE_GAP_MS) this.media?.voiceStarted();
    this.quietSince = 0;
  }

  /** Screenshots from another screen (a fresh screen track); ignored when screenshots are off. */
  async useScreen(track: MediaStreamTrack): Promise<void> {
    if (this.media) await this.media.useScreen(track);
    else track.stop();
  }

  /** User stop: stop the provider, drain all in-flight uploads, close + process, return to idle. */
  async stop(): Promise<void> {
    await this.finishSession("idle");
  }

  /** Drain (with a deadline) → close → process, then settle on finalPhase. Idempotent. */
  private async finishSession(finalPhase: "idle" | "ended"): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.capturing = false;
    // Ask right away, while the last audio is still being transcribed — but never let the question
    // hold the notes back for long: unanswered → Sutra decides.
    const project = this.sid != null && this.cb.chooseProject
      ? withDeadline(this.cb.chooseProject().catch(() => undefined), this.opts.projectDeadlineMs ?? PROJECT_DEADLINE_MS, undefined)
      : Promise.resolve(undefined);
    try {
      await this.provider.stop(); // flushes the tail window through handleWindow
      await this.media?.stop();   // every screenshot + audio chunk saved before the notes pass reads them
    } catch {
      /* ignore — still drain + process below */
    }
    const sid = this.sid;
    const uploader = this.uploader;
    if (sid == null) {
      this.cb.onPhase?.(finalPhase);
      this.stopping = false;
      return;
    }
    this.cb.onPhase?.("processing");
    let projectId: number | null | undefined;
    let drained = true;
    try {
      // Whatever isn't transcribed by the deadline stays spooled and finishes in the background.
      drained = uploader ? await uploader.drain(this.opts.drainDeadlineMs ?? DRAIN_DEADLINE_MS) : true;
      await this.api.closeSession(sid);
      await this.opts.spool?.markStopped(sid).catch(() => {});
      projectId = await project;
      const r: any = await (projectId === undefined ? this.api.processSession(sid) : this.api.processSession(sid, projectId));
      if (r?.failed > 0) {
        this.cb.onError?.(`Processed with issues — ${r.failed} part(s) failed${r.lastError ? ": " + r.lastError : ""}.`);
      }
      await this.cb.onProcessed?.(r, sid);
    } catch (e: any) {
      this.cb.onError?.(errMessage(e));
    } finally {
      liveSessions.delete(sid);
      this.uploader = null;
      this.sid = null;
      this.media = null;
      this.cb.onPhase?.(finalPhase);
      this.stopping = false;
    }
    if (!drained && uploader) void this.refreshLater(sid, uploader, projectId);
  }

  /** The windows that missed the drain deadline finished: fold their text into the notes. */
  private async refreshLater(sid: number, uploader: WindowUploader, projectId: number | null | undefined): Promise<void> {
    try {
      if (!(await uploader.settled())) return;
      const r = await (projectId === undefined ? this.api.processSession(sid) : this.api.processSession(sid, projectId));
      await this.cb.onProcessed?.(r, sid);
    } catch (e) {
      console.warn("[sutra] refreshing the notes after late transcription failed", sid, e);
    }
  }

  /** Close a session opened but never used (failed start / pre-window error). Never processes. */
  private async discardSession(): Promise<void> {
    const sid = this.sid;
    this.sid = null;
    this.uploader = null;
    if (sid != null) liveSessions.delete(sid);
    if (this.media) { await this.media.stop().catch(() => {}); this.media = null; }
    if (sid != null) {
      await this.opts.spool?.markStopped(sid).catch(() => {}); // nothing to recover: lets the spool tidy up
      try {
        await this.api.closeSession(sid);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire-and-forget teardown: stop the provider so no MediaStream/AudioContext is orphaned. Does NOT
   *  process. Idempotent. */
  teardown(): void {
    if (this.stopping) return;
    void this.provider.stop().catch(() => {});
    void this.media?.stop().catch(() => {});
    this.capturing = false;
  }

  get isCapturing(): boolean {
    return this.capturing;
  }

}

function errMessage(err: unknown): string {
  return errorText(err);
}

/** `p`, or `fallback` once `ms` have passed. */
function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((r) => { timer = setTimeout(() => r(fallback), ms); })]).finally(() => clearTimeout(timer));
}
