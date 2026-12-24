// The recorder: ONE place that owns "are we recording?" for the whole app — the sidebar button, the
// live view, the tray and the pill all read/drive this. It picks the capture path from the runtime:
//   • desktop app / Chrome-Edge → meeting capture (your mic + the call's audio, two channels)
//   • phone / other browsers    → mic-only ambient capture (VAD-cut windows); on a phone paired with a
//                                  Mac, each window is saved (encrypted) first and sent when the Mac is reachable
// On the desktop every window is kept encrypted on this computer until it's transcribed (and retried when
// that fails), so a crash or a hung engine never loses the meeting — see src/capture/pendingAudio.ts.
// Level + live transcript are external stores (useRecorderLevel / useLiveTurns), not context state.
// Every state change is published to the Electron main process (pill + tray) when running on desktop,
// and window.__sutraRecorder lets the main process start/stop with a user gesture (see electron/main.ts).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { detectCaptureCapability } from "../local/captureCapability";
import { createCaptureProvider, SYSTEM_AUDIO_DENIED_MESSAGE } from "../capture/CaptureProvider";
import { DRAIN_DEADLINE_MS, PROJECT_DEADLINE_MS, MeetingController } from "../capture/meetingCapture";
import { desktopSpool } from "../capture/pendingAudio";
import { WindowUploader, liveSessions, type UploadPart } from "../capture/uploader";
import { errorText } from "../capture/mediaErrors";
import { CaptureController, pickMime } from "../lib/capture";
import { useWakeLock } from "../lib/useWakeLock";
import { api } from "../local/sutra";
import { NOTES_READY_EVENT } from "../local/extraction";
import { engineChoice } from "../providers";
import { STT_NOTICE_EVENT } from "../providers/localSttProvider";
import { desktop, type RecorderSnapshot } from "../desktop/bridge";
import { notifyDataChanged } from "./events";
import { friendlyError } from "./ui";
import { localSttReady } from "./Intelligence";
import { pairingActive } from "../pairing/model";
import { macConnection } from "../pairing/connection";
import { macReachability, outbox } from "../pairing/runtime";
import { computerName } from "./platform";
import { plainMessage, sentence } from "./messages";
import { pushAppNotice } from "./notices";
import { DEFAULT_WINDOW_BOUNDS, LIVE_ASSIST_WINDOW_BOUNDS } from "../capture/stereoCore";
import { choiceToSession, type ProjectChoice } from "../local/liveAssistProjects";
import { addLiveTurns, beginLive, endLive, getPillAsk, liveSettingsReady, setLiveProject, subscribeLiveSettings, subscribePillAsk, wantsFastWindows } from "./live/runtime";
import { getSuggestion, startSuggesting, subscribeSuggestion, takeSuggestion } from "./live/projectSuggest";
import { projectName as nameOfProject } from "./projects/model";

export type RecStatus = RecorderSnapshot["status"];

/** How a recording starts. `projectId`: a project id, null = no project, "auto" = Sutra decides after the
 *  notes; left out = the suggestion (see live/projectSuggest.ts). `kind`: "meeting" (mic + call audio),
 *  "mic" (microphone only) or "auto" (meeting when this device can, as before). */
export interface StartOptions { app?: string | null; projectId?: ProjectChoice; kind?: "auto" | "meeting" | "mic" }

/** Live assist and live translation want text fast: shorter windows (8–20 s instead of 30–45 s). */
const windowBounds = () => (wantsFastWindows() ? LIVE_ASSIST_WINDOW_BOUNDS : DEFAULT_WINDOW_BOUNDS);
/** The mic-only recorder's hard cap on the desktop (it already cuts at every pause). */
const micMaxSeconds = () => (wantsFastWindows() ? LIVE_ASSIST_WINDOW_BOUNDS.maxSeconds : 45);
async function projectLabel(choice: ProjectChoice): Promise<string | null> {
  if (choice === "auto") return null;
  if (choice === null) return "No project";
  const p = ((await api.listProjects().catch(() => [])) as any[]).find((x) => Number(x.id) === choice);
  return p ? nameOfProject(p) : null;
}

export interface RecorderState {
  /** Derived (see withStatus): "recording"/"starting" while capturing, else "processing" while any
   *  stopped recording is still being written up, else "idle". */
  status: RecStatus;
  /** The microphone/call capture itself. A new one can start while earlier ones are still saving. */
  capture: "idle" | "starting" | "recording";
  /** Stopped recordings still being transcribed / written into notes in the background. */
  saving: number;
  startedAt: number | null;
  /** The meeting app being recorded ("Google Chrome"), when known. */
  app: string | null;
  mode: "meeting" | "mic" | null;
  inflight: number;
  /** Parts of the current recording that failed every transcription attempt. On the desktop they're
   *  kept (encrypted) and retried later — see src/capture/pendingAudio.ts. */
  failedParts: number;
  error: string | null;
  /** Something worth saying that isn't an error (e.g. the recording is waiting on the phone for the Mac). */
  notice: string | null;
  sessionId: number | null;
  /** The conversation the most recent recording produced. */
  lastConversationId: number | null;
  /** A stopped meeting is waiting to be told which project it was for before its notes are written. */
  askProject: boolean;
  /** "starting" has taken longer than STARTING_SLOW_MS (a permission prompt, a hung device…). */
  slowStart: boolean;
  /** The current (or last) recording's project: an id, null = no project, "auto" = Sutra decides. */
  project: ProjectChoice;
  /** Its name ("No project" for null), null for Auto. */
  projectName: string | null;
}

interface Recorder {
  state: RecorderState;
  start(opts?: StartOptions): Promise<void>;
  /** The same as start(): the shared entry point for Record buttons on any screen (live/RecordButton). */
  startRecording(opts?: StartOptions): Promise<void>;
  /** Change the recording's project while it runs (Live assist rescopes at once; the notes follow). */
  setProject(choice: ProjectChoice): Promise<void>;
  stop(): Promise<void>;
  /** Clears both the error and the notice. */
  clearError(): void;
  /** Dismiss just one of them. */
  dismiss(kind: "error" | "notice"): void;
  /** Give up on a recording that's still starting. */
  cancelStart(): void;
  /** Answer askProject: a project id, null for none, undefined to let Sutra decide. */
  answerProject(projectId: number | null | undefined): void;
  /** Desktop, screenshots on: take them from this display from now on. */
  switchScreen(displayId: number): Promise<void>;
}

interface ActiveSession { stop(): Promise<void>; teardown(): void; useScreen?(track: MediaStreamTrack): Promise<void>; setFast?(on: boolean): void }

const INITIAL: RecorderState = {
  status: "idle", capture: "idle", saving: 0, startedAt: null, app: null, mode: null, inflight: 0, failedParts: 0,
  error: null, notice: null, sessionId: null, lastConversationId: null, askProject: false, slowStart: false,
  project: "auto", projectName: null,
};

/** After this long in "starting", say so and offer Cancel. */
export const STARTING_SLOW_MS = 15_000;

/** The call audio couldn't be captured, so only the mic is recorded — and what to do about it. */
export function micOnlyMessage(platform: string | null | undefined): string {
  if (platform === "darwin") return "Recording your mic only, without the call audio or screenshots: Sutra isn't allowed to record the screen. Turn Sutra on in System Settings → Privacy & Security → Screen & System Audio Recording to capture everyone.";
  if (platform === "win32") return "Recording your mic only, without the call audio: Windows had no display for Sutra to capture the call from (a locked screen or a remote desktop session can do this). The recording continues with your microphone.";
  return "Recording your mic only, without the call audio: Sutra couldn't capture the call's sound on this computer. The recording continues with your microphone.";
}
export const MIC_ONLY = micOnlyMessage(desktop?.platform);
/** The paired computer's name, else "your computer" (phone only). */
const hostLabel = () => computerName(macConnection().snapshot().pairing?.hostName);
export const savedForComputer = (computer = hostLabel()) => `Saved on your phone — it'll be transcribed when ${computer} is reachable.`;
/** @deprecated use savedForComputer() — kept for callers that compare against it. */
export const SAVED_FOR_MAC = "Saved on your phone — it'll be transcribed when your computer is reachable.";
const PART_FAILED = "Part of this recording couldn't be transcribed. It's kept on your phone — retry it in Settings → Your computer.";
/** CaptureController's message when the mic drops out (src/lib/capture.ts). */
const MIC_INTERRUPTED = /^Microphone interrupted\b/;
const MIC_BACK = "The microphone is back — recording continues.";
/** Record was pressed on a phone whose computer can't be reached right now. */
export function offlineNotice(message: string | null | undefined, computer: string): string {
  const why = (message ?? "").trim() || `${computer.charAt(0).toUpperCase()}${computer.slice(1)} isn't reachable right now.`;
  return /kept (here|on (this|your) phone)/i.test(why) ? why : `${why} Recordings are kept on this phone and sent when ${computer} is back.`;
}
/** Desktop: a part that failed every attempt is still in the pending-audio spool. */
const PART_KEPT = "Part of this recording couldn't be transcribed yet. It's kept, encrypted, on this computer and will be tried again.";
/** Elsewhere there's no spool: say plainly that the part is gone. */
const PART_LOST = "Part of this recording couldn't be transcribed, so its text is missing from the notes.";

export const withStatus = (s: RecorderState): RecorderState =>
  ({ ...s, status: s.capture !== "idle" ? s.capture : s.saving > 0 ? "processing" : "idle" });

// ---- fast-changing values live outside the context, so the app doesn't re-render 8×/s ------------

function store<T>(initial: T) {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(v: T) { if (Object.is(v, value)) return; value = v; for (const f of subs) f(); },
    subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; },
  };
}
const levelStore = store(0);
const turnsStore = store<any[]>([]);

/** A stretch of the current recording that couldn't be transcribed (a gap in the live transcript). */
export interface LiveGap { sessionId: number; startMs: number; durationMs: number; reason: string; channel: 0 | 1 | null }
const gapsStore = store<LiveGap[]>([]);
/** Gaps in the current recording's transcript, as parts fail every attempt. */
export function useLiveGaps(): LiveGap[] {
  return useSyncExternalStore(gapsStore.subscribe, gapsStore.get, gapsStore.get);
}
const addGap = (sessionId: number, part: Pick<UploadPart, "startMs" | "durationMs" | "channel">, reason: string) =>
  gapsStore.set([...gapsStore.get(), { sessionId, startMs: part.startMs, durationMs: part.durationMs ?? 0, reason, channel: part.channel ?? null }]);

/** Live input level of the current recording (0..1), ~8 updates a second. */
export function useRecorderLevel(): number {
  return useSyncExternalStore(levelStore.subscribe, levelStore.get, levelStore.get);
}
/** The current recording's transcript so far, as each window lands. */
export function useLiveTurns(): any[] {
  return useSyncExternalStore(turnsStore.subscribe, turnsStore.get, turnsStore.get);
}
const addTurns = (t: any[]) => { if (t.length) turnsStore.set([...turnsStore.get(), ...t]); };

const Ctx = createContext<Recorder | null>(null);

export function useRecorder(): Recorder {
  const r = useContext(Ctx);
  if (!r) throw new Error("useRecorder outside RecorderProvider");
  return r;
}

export function RecorderProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<RecorderState>(INITIAL);
  const stateRef = useRef(state);
  stateRef.current = state;
  const patch = useCallback((p: Partial<RecorderState> | ((s: RecorderState) => Partial<RecorderState>)) => {
    setState((s) => withStatus({ ...s, ...(typeof p === "function" ? p(s) : p) }));
  }, []);
  const session = useRef<ActiveSession | null>(null);
  /** Sessions this recorder started (for the notes-ready event). */
  const mine = useRef(new Set<number>());
  /** Notes already written, and project answers that came in after Sutra went ahead without them. */
  const notesWritten = useRef(new Set<number>());
  const lateProject = useRef(new Map<number, number | null>());

  const applyProject = useCallback(async (sid: number, projectId: number | null) => {
    const cid = await api.conversationForSession(sid).catch(() => null);
    if (cid == null) return;
    await api.setConversationProject(cid, projectId).catch((e) => console.warn("[sutra] late project answer not applied", e));
    notifyDataChanged();
  }, []);

  const finished = useCallback(async (sid: number) => {
    const cid = await api.conversationForSession(sid).catch(() => null);
    patch({ lastConversationId: cid });
    notesWritten.current.add(sid);
    const late = lateProject.current.get(sid);
    if (late !== undefined) { lateProject.current.delete(sid); await applyProject(sid, late); }
    notifyDataChanged();
  }, [patch, applyProject]);

  const projectAnswer = useRef<((v: number | null | undefined) => void) | null>(null);
  // Asked only when there are projects. The notes wait for the answer at most PROJECT_DEADLINE_MS;
  // after that Sutra decides and the question stays up a while — a late answer is applied to the notes.
  const chooseProject = useCallback(async (sid: number | null): Promise<number | null | undefined> => {
    // A project (or "No project") was picked before or during the recording: nothing to ask — the notes
    // read it from the session. Only Auto keeps the question.
    if (sid != null && (await api.sessionProject(sid).catch(() => undefined)) !== undefined) return undefined;
    if (!(await api.listProjects().catch(() => [])).length) return undefined;
    projectAnswer.current?.(undefined);
    return new Promise((resolve) => {
      let waiting = true;
      const answer = (v: number | null | undefined) => {
        clearTimeout(timer);
        clearTimeout(hide);
        if (projectAnswer.current === answer) { projectAnswer.current = null; patch({ askProject: false }); }
        if (waiting) { waiting = false; resolve(v); return; }
        if (v === undefined || sid == null) return;
        if (notesWritten.current.has(sid)) void applyProject(sid, v);
        else lateProject.current.set(sid, v);
      };
      const timer = setTimeout(() => { waiting = false; resolve(undefined); }, PROJECT_DEADLINE_MS);
      const hide = setTimeout(() => answer(undefined), 5 * 60_000);
      projectAnswer.current = answer;
      patch({ askProject: true });
    });
  }, [patch, applyProject]);
  const answerProject = useCallback((v: number | null | undefined) => projectAnswer.current?.(v), []);
  const switchScreen = useCallback(async (displayId: number) => {
    const s = session.current;
    if (!s?.useScreen || !desktop) return;
    await desktop.capture.use(displayId);
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const track = stream.getVideoTracks()[0];
    if (track) await s.useScreen(track);
  }, []);
  const level = useRef(0);

  // Keep the screen (and, on Android, the mic service) alive while recording. (Desktop: the main
  // process also holds a power-save blocker, since the window is usually hidden during a call.)
  useWakeLock(state.capture === "recording");

  // Notes are written before the minutes etc.: show them as soon as they exist.
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId: number; conversationId: number }>).detail;
      if (!d || !mine.current.has(d.sessionId)) return;
      patch({ lastConversationId: d.conversationId });
      notifyDataChanged();
    };
    window.addEventListener(NOTES_READY_EVENT, on);
    return () => window.removeEventListener(NOTES_READY_EVENT, on);
  }, [patch]);

  // The local speech engine had to skip something (e.g. speaker separation): say so, once.
  useEffect(() => {
    const on = (e: Event) => { const m = (e as CustomEvent<{ message?: string }>).detail?.message; if (m) patch({ notice: m }); };
    window.addEventListener(STT_NOTICE_EVENT, on);
    return () => window.removeEventListener(STT_NOTICE_EVENT, on);
  }, [patch]);

  const startMeeting = useCallback(async (app: string | null, screenshots: boolean, alive: () => boolean, project: ProjectChoice = "auto", projectName: string | null = null) => {
    const settings = await api.getSettings();
    const cap = detectCaptureCapability();
    // Once stopped, this recording saves in the background and must not touch the next one's live state.
    let live = true;
    let denied = false; // macOS refused screen & call audio: start() falls back to the mic
    const spool = desktopSpool();
    const me: ActiveSession = {
      stop: () => ctrl.stop(), teardown: () => ctrl.teardown(), useScreen: (t) => ctrl.useScreen(t),
      setFast: (on) => ctrl.setWindowBounds(on ? LIVE_ASSIST_WINDOW_BOUNDS : DEFAULT_WINDOW_BOUNDS),
    };
    const ctrl: MeetingController = new MeetingController({
      provider: createCaptureProvider(cap),
      api,
      spool,
      micDeviceId: (settings["mic_device_id"] as string) || undefined,
      output: settings["audio_output"] === "speakers" ? "speakers" : "headphones",
      sourceApp: app,
      project: choiceToSession(project),
      windowBounds: windowBounds(),
      media: screenshots ? desktop?.media ?? null : null,
      onError: (m) => { if (m === SYSTEM_AUDIO_DENIED_MESSAGE) denied = true; else if (m) patch({ error: friendlyError(m) }); },
      onNotice: (m) => { if (live) patch({ notice: m }); },
      onFailedParts: (n, reason, part) => {
        if (live && part && ctrl.sessionId != null) addGap(ctrl.sessionId, part, reason);
        patch(live ? { failedParts: n, notice: spool ? PART_KEPT : PART_LOST } : { notice: spool ? PART_KEPT : PART_LOST });
      },
      onInflight: (n) => { if (live) patch({ inflight: n }); },
      onTurns: (t) => { if (live) { addTurns(t); addLiveTurns(t); } },
      onLevel: (me, them) => { if (live) level.current = Math.max(me, them); },
      onPhase: (phase) => {
        if (phase === "capturing") {
          if (!alive()) return; // cancelled while starting: start() tears this one down
          if (ctrl.sessionId != null) mine.current.add(ctrl.sessionId);
          const at = Date.now();
          patch({ capture: "recording", startedAt: at, sessionId: ctrl.sessionId });
          if (ctrl.sessionId != null) beginLive(ctrl.sessionId, at, { id: typeof project === "number" ? project : null, name: typeof project === "number" ? projectName : null });
          return;
        }
        if (!live) { patch((s) => ({ saving: Math.max(0, s.saving - 1) })); return; } // background save finished
        endLive();
        live = false;
        if (session.current === me) session.current = null;
        // Capture is released before "processing", so Record is free again right away.
        patch((s) => ({ capture: "idle", sessionId: null, inflight: 0, saving: s.saving + (phase === "processing" ? 1 : 0) }));
      },
      onProcessed: (_r, sid) => finished(sid),
      chooseProject: () => chooseProject(ctrl.sessionId),
    });
    session.current = me;
    await ctrl.start();
    return !denied;
  }, [patch, finished, chooseProject]);

  const startMic = useCallback(async (alive: () => boolean = () => true, project: ProjectChoice = "auto", projectName: string | null = null) => {
    const s = await api.createSession("mic", "ambient", null, choiceToSession(project));
    mine.current.add(s.id);
    const mime = pickMime();
    const ext = mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "m4a" : "webm";
    const uploads: Promise<unknown>[] = [];
    let inflight = 0;
    let lastCut = Date.now();
    let live = true; // false once stopped: the rest saves in the background
    // Paired with a Mac: windows go to the phone's encrypted queue, and the Mac's transcript comes back
    // through it whenever the Mac is reachable.
    const queue = !desktop && pairingActive(await api.getSettings()) ? outbox() : null;
    // Where each window starts (for a gap marker when the computer can't transcribe it).
    const windowsAt = new Map<number, { startMs: number; durationMs: number }>();
    if (queue) {
      // Say now, not after the meeting, that the computer can't take this recording yet.
      const reach = macReachability();
      if (reach && !reach.online && reach.reason !== "connecting") patch({ notice: offlineNotice(reach.message, hostLabel()) });
    }
    // Hidden coupling: begin() must come right before the CaptureController below (the queue's window
    // spool source reads the session begun last).
    queue?.begin(s.id);
    const unsubscribe = queue?.subscribe((e) => {
      if (e.t === "retrying" && e.sessionId === s.id) {
        if (live) patch({ notice: `Couldn't send part of this recording to ${hostLabel()} yet — it's kept on this phone and will be sent again.` });
        return;
      }
      if ((e.t !== "ingested" && e.t !== "failed") || e.sessionId !== s.id) return;
      --inflight;
      if (live) patch({ inflight });
      if (e.t === "failed") {
        const at = windowsAt.get(e.windowIndex);
        if (live && at) addGap(s.id, { ...at, channel: null }, e.error);
        patch({ error: PART_FAILED });
      } else if (live && e.result?.turns?.length) addTurns(e.result.turns);
    });
    // Everywhere else: each window is kept (desktop: encrypted on disk) until it's transcribed, and
    // retried when that fails — same path as meeting capture.
    const spool = queue ? null : desktopSpool();
    const uploader = queue ? null : new WindowUploader({
      api, spool,
      onTurns: (t) => { if (live) { addTurns(t); addLiveTurns(t); } },
      onInflight: (n) => { if (live) patch({ inflight: n }); },
      onFailed: (n, reason, part) => {
        if (live) addGap(s.id, part, reason);
        patch(live ? { failedParts: n, notice: spool ? PART_KEPT : PART_LOST } : { notice: spool ? PART_KEPT : PART_LOST });
      },
      onNotice: (m) => { if (live) patch({ notice: m }); },
    });
    if (spool) { liveSessions.add(s.id); await spool.begin(s.id, { kind: "mic" }).catch(() => {}); }
    const ctrl = new CaptureController({
      // Desktop: shorter windows, so a crash or a failed window costs less (the phone keeps its default);
      // shorter still with Live assist on, for this recording.
      ...(desktop ? { maxSeconds: micMaxSeconds() } : {}),
      onWindow: (blob, idx) => {
        const windowStartMs = lastCut;
        lastCut = Date.now();
        windowsAt.set(idx, { startMs: windowStartMs, durationMs: lastCut - windowStartMs });
        if (queue) {
          ++inflight;
          if (live) patch({ inflight });
          uploads.push(queue.enqueue(s.id, idx, blob, { filename: `window-${idx}.${ext}`, windowStartMs })
            .catch((e) => { --inflight; patch(live ? { error: friendlyError(e), inflight } : { error: friendlyError(e) }); }));
          return;
        }
        // The MediaRecorder blob is spooled as-is; the local engine decodes it when transcribing.
        uploader!.sendWindow(s.id, idx, [{ blob, filename: `window-${idx}.${ext}`, startMs: windowStartMs, channel: null, durationMs: lastCut - windowStartMs }]);
      },
      onLevel: (rms) => { if (live) level.current = rms; },
      onError: (m) => patch({ error: friendlyError(m || "The microphone stopped unexpectedly.") }),
      // The mic came back: the "Microphone interrupted" error is over.
      onMicRecovered: () => patch((st) => (st.error && MIC_INTERRUPTED.test(st.error) ? { error: null, notice: MIC_BACK } : {})),
    });
    let stopped = false;
    session.current = {
      teardown: () => { unsubscribe?.(); void ctrl.stop(); },
      stop: async () => {
        if (stopped) return;
        stopped = true;
        await ctrl.stop();
        // Capture is over: free Record now and finish this one in the background.
        live = false;
        endLive();
        session.current = null;
        patch((st) => ({ capture: "idle", sessionId: null, inflight: 0, saving: st.saving + 1 }));
        let drained = true;
        try {
          if (uploader) drained = await uploader.drain(DRAIN_DEADLINE_MS);
          else await Promise.allSettled(uploads);
          await api.closeSession(s.id);
          await spool?.markStopped(s.id).catch(() => {});
          if (queue) {
            // The queue's worker writes the notes once everything has reached the Mac.
            await queue.closeSession(s.id);
            await queue.drain();
            if (await queue.isWaiting(s.id)) patch({ notice: savedForComputer(), lastConversationId: null });
            else await finished(s.id);
          } else {
            const r: any = await api.processSession(s.id);
            if (r?.failed > 0) patch({ error: `Processed with issues — ${r.failed} part(s) failed${r.lastError ? ": " + r.lastError : ""}.` });
            await finished(s.id);
          }
        } catch (e) {
          patch({ error: friendlyError(e) });
        } finally {
          unsubscribe?.();
          liveSessions.delete(s.id);
          patch((st) => ({ saving: Math.max(0, st.saving - 1) }));
        }
        // Windows that missed the deadline are still being transcribed (and still spooled): refresh the notes after.
        if (!drained && uploader) {
          void uploader.settled().then(() => api.processSession(s.id)).then(() => finished(s.id))
            .catch((e) => console.warn("[sutra] refreshing the notes after late transcription failed", e));
        }
      },
    };
    const abandon = async () => {
      unsubscribe?.();
      session.current = null;
      liveSessions.delete(s.id);
      await api.closeSession(s.id).catch(() => {});
      await spool?.markStopped(s.id).catch(() => {});
      await queue?.closeSession(s.id).catch(() => {});
    };
    try {
      await ctrl.start();
    } catch (e) {
      await abandon();
      throw e;
    }
    // Cancelled while the mic was starting: let it go without writing notes.
    if (!alive()) { await ctrl.stop().catch(() => {}); await abandon(); return; }
    const at = Date.now();
    patch({ capture: "recording", startedAt: at, sessionId: s.id });
    // Live assist follows this recording, unless its audio goes to a paired computer.
    if (!queue) beginLive(s.id, at, { id: typeof project === "number" ? project : null, name: typeof project === "number" ? projectName : null });
  }, [patch, finished]);

  /** Bumped by every start and by cancelStart(): a start that sees another number was cancelled. */
  const startToken = useRef(0);
  const start = useCallback(async (opts?: StartOptions) => {
    if (stateRef.current.capture !== "idle") return;
    const meeting = detectCaptureCapability().supported && opts?.kind !== "mic";
    const app = opts?.app ?? null;
    const token = ++startToken.current;
    const alive = () => startToken.current === token;
    turnsStore.set([]);
    gapsStore.set([]);
    patch((s) => ({ ...INITIAL, capture: "starting", app, mode: meeting ? "meeting" : "mic", lastConversationId: s.lastConversationId, saving: s.saving }));
    try {
      // The project, picked before the first second: the one asked for, else the suggestion (a project the
      // meeting names, the one used lately, or Auto). Live assist settings decide the window length.
      let project: ProjectChoice = "auto";
      try { project = opts?.projectId !== undefined ? opts.projectId : await takeSuggestion(app); } catch { project = "auto"; }
      const projectName = await projectLabel(project).catch(() => null);
      if (typeof project === "number" && projectName == null) project = "auto"; // deleted meanwhile
      await liveSettingsReady().catch(() => null);
      if (alive()) patch({ project, projectName });
      const settings = await api.getSettings();
      const notReady = await localSttReady(settings);
      if (notReady) throw new Error(notReady);
      // Local transcription: load the model now, while capture starts, so the first window is fast.
      const choice = engineChoice(settings);
      if (desktop && choice.stt === "local") {
        void desktop.stt.warm?.({ model: choice.sttModel, language: String(settings["transcript_lang"] || "english") }).catch(() => {});
      }
      // "Take screenshots during meetings" (Settings → General): screenshots + audio until confirmed.
      const screenshots = meeting && !!(await desktop?.prefs.get().catch(() => null))?.captureScreen;
      if (!alive()) return;
      if (!meeting) await startMic(alive, project, projectName);
      else if (!(await startMeeting(app, screenshots, alive, project, projectName))) {
        if (!alive()) { session.current?.teardown(); session.current = null; return; }
        // Screen & System Audio Recording refused: record the mic anyway and say what's missing.
        await startMic(alive, project, projectName);
        if (alive()) patch({ mode: "mic", notice: MIC_ONLY });
      }
      // Cancelled while the meeting capture was starting: drop it (nothing was recorded).
      if (!alive() && session.current) { session.current.teardown(); session.current = null; }
    } catch (e) {
      if (!alive()) return; // cancelled: its failure isn't news
      session.current = null;
      patch({ capture: "idle", error: friendlyError(errorText(e, "Recording couldn't start. Try again.")) });
    }
  }, [patch, startMeeting, startMic]);

  const cancelStart = useCallback(() => {
    if (stateRef.current.capture !== "starting") return;
    startToken.current++;
    session.current?.teardown();
    session.current = null;
    patch({ capture: "idle", sessionId: null, startedAt: null, slowStart: false, notice: null });
  }, [patch]);

  // "Starting…" that doesn't end (a permission prompt left open, a device that never answers): say so.
  useEffect(() => {
    if (state.capture !== "starting") { if (stateRef.current.slowStart) patch({ slowStart: false }); return; }
    const t = setTimeout(() => patch({ slowStart: true }), STARTING_SLOW_MS);
    return () => clearTimeout(t);
  }, [state.capture, patch]);

  const stop = useCallback(async () => {
    const s = session.current;
    if (!s || stateRef.current.capture !== "recording") return;
    await s.stop();
  }, []);

  // A project picked (or changed) while recording: stored on the session — the notes read it, and the
  // question after the meeting isn't asked — and Live assist rescopes its retrieval at once.
  const setProject = useCallback(async (choice: ProjectChoice) => {
    const sid = stateRef.current.sessionId;
    const name = await projectLabel(choice).catch(() => null);
    patch({ project: choice, projectName: name });
    setLiveProject({ id: typeof choice === "number" ? choice : null, name: typeof choice === "number" ? name : null });
    if (sid != null) await api.setSessionProject(sid, choiceToSession(choice));
  }, [patch]);

  // Live assist (or live translation) switched on or off mid-recording: cut windows accordingly.
  useEffect(() => subscribeLiveSettings(() => { try { session.current?.setFast?.(wantsFastWindows()); } catch { /* the recording goes on */ } }), []);

  // The project the next recording defaults to (for the Record buttons and the pill's "Record · Acme").
  useEffect(() => { startSuggesting(); }, []);

  const clearError = useCallback(() => patch({ error: null, notice: null }), [patch]);
  const dismiss = useCallback((kind: "error" | "notice") => patch(kind === "error" ? { error: null } : { notice: null }), [patch]);

  // Phone paired with a computer: notes it couldn't write after several tries wait for Retry — say so
  // wherever the user is, not only in Settings.
  useEffect(() => {
    if (desktop) return;
    return outbox().subscribe((e) => {
      if (e.t !== "notesFailed") return;
      const computer = hostLabel();
      pushAppNotice({
        id: `notes-failed-${e.sessionId}`, kind: "error",
        text: `${computer.charAt(0).toUpperCase()}${computer.slice(1)} couldn't write the notes for a recording: ${sentence(plainMessage(e.error))} The transcript is safe on this phone.`,
        action: { label: "Retry", run: () => void outbox().retryNotes() },
      });
    });
  }, []);

  // Never orphan a live MediaStream / AudioContext if the provider unmounts.
  useEffect(() => () => session.current?.teardown(), []);

  // Desktop: let the main process drive us (pill / tray), with a user gesture for getDisplayMedia.
  useEffect(() => {
    (window as any).__sutraRecorder = {
      start: (o?: StartOptions) => start(o),
      stop: () => stop(),
    };
    return () => { delete (window as any).__sutraRecorder; };
  }, [start, stop]);

  // Desktop: publish the snapshot the pill + tray render — on every state change, and with the level
  // ~8×/s while recording (rounded, so small jitter isn't sent). The level never goes through React state.
  const publish = useCallback((lvl: number) => {
    const s = stateRef.current;
    const sug = getSuggestion();
    desktop?.recorder.publish({
      status: s.status, startedAt: s.startedAt, app: s.app, level: lvl,
      conversationId: s.lastConversationId, error: s.error, askProject: s.askProject,
      ask: getPillAsk(),
      suggestion: sug.choice === "auto" ? null : { id: sug.choice, name: sug.name ?? "No project" },
      project: s.capture !== "idle" ? s.projectName : null,
    });
  }, []);
  const publishKey = `${state.askProject}|${state.status}|${state.startedAt}|${state.app}|${state.lastConversationId}|${state.error}|${state.projectName}`;
  useEffect(() => {
    publish(levelStore.get());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publishKey]);
  // A question for the pill, or a new default project: tell the pill now.
  useEffect(() => {
    const again = () => publish(levelStore.get());
    const a = subscribePillAsk(again), b = subscribeSuggestion(again);
    return () => { a(); b(); };
  }, [publish]);
  useEffect(() => {
    if (state.capture !== "recording") { level.current = 0; levelStore.set(0); return; }
    let sent = -1;
    const t = setInterval(() => {
      const v = level.current;
      levelStore.set(v);
      const q = Math.round(v * 200);
      if (q !== sent) { sent = q; publish(v); }
    }, 125);
    return () => clearInterval(t);
  }, [state.capture, publish]);

  const value = useMemo(() => ({ state, start, startRecording: start, setProject, stop, clearError, dismiss, cancelStart, answerProject, switchScreen }),
    [state, start, setProject, stop, clearError, dismiss, cancelStart, answerProject, switchScreen]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Re-render every second while recording, for clocks. */
export function useNow(active: boolean, everyMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [active, everyMs]);
  return now;
}
