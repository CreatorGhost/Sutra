import { PROCESS_EVENT } from "../local/extraction";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, Camera, Languages, Loader2, Mic, MonitorSpeaker, ShieldCheck, Square } from "lucide-react";
import { api, SETTINGS_CHANGED_EVENT } from "../local/sutra";
import { LANGS, type Lang } from "../providers";
import { pairingActive } from "../pairing/model";
import { clock } from "./format";
import { useLiveGaps, useLiveTurns, useNow, useRecorder, useRecorderLevel } from "./recorder";
import { LevelBars, LiveOrb, useToast } from "./ui";
import { useMac } from "../pairing/runtime";
import { desktop } from "../desktop/bridge";
import { computerName, RECORD_SHORTCUT, shortcutLabel } from "./platform";
import { LiveTranscript } from "./live/LiveTranscript";
import { AssistRail, type ChatSeed } from "./live/AssistRail";
import { LiveTools } from "./live/LiveTools";
import { LiveProjectChip, OPEN_PROJECT_PICKER, PROJECT_SHORTCUT, RecordButton } from "./live/RecordButton";
import { liveAssist, setLiveSettings, useLiveAssist, useLiveAvailability, useLiveSettings } from "./live/runtime";
import "./live/live.css";

/** English mode with an agent engine (or a paired computer): lines show as spoken during the meeting and
 *  are translated in one pass after the notes. */
function useTranslatedAfter(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const read = () => void api.getSettings().then((s) => {
      const lang = ((s["transcript_lang"] as Lang) || "english") as Lang;
      setOn(!!(LANGS[lang] ?? LANGS.english).translate && (!!desktop || pairingActive(s)));
    }).catch(() => setOn(false));
    read();
    window.addEventListener(SETTINGS_CHANGED_EVENT, read);
    return () => window.removeEventListener(SETTINGS_CHANGED_EVENT, read);
  }, []);
  return on;
}

/** The header's level meter — its own component, so only it re-renders ~8×/s. */
function LevelMeter() {
  const level = useRecorderLevel();
  return <span className="la-level" aria-hidden><LevelBars level={level} /></span>;
}

/** The recording screen. Idle: Record (with the project). Recording: a slim header (● time, level, source,
 *  project, Stop), the Live assist toggles, and two columns — the live transcript, and the Live assist rail
 *  ("Asked to you" cards and a chat about the meeting so far), a bottom sheet on narrow windows.
 *  Processing: what's being written. */
export function LiveView() {
  const nav = useNavigate();
  const loc = useLocation();
  const { state: rec, stop, cancelStart, switchScreen } = useRecorder();
  const turns = useLiveTurns();
  const gaps = useLiveGaps();
  const now = useNow(rec.status === "recording");
  const mac = useMac();
  const viaMac = !!mac.pairing && mac.status.state !== "revoked";
  const host = computerName(mac.pairing?.hostName);
  const translatedAfter = useTranslatedAfter();
  const snap = useLiveAssist();
  const live = useLiveSettings();
  const avail = useLiveAvailability();
  const [toast, showToast] = useToast();
  const [seed, setSeed] = useState<ChatSeed | null>(null);
  // The pill's chevron ("Record · Acme ⌄") opens the project selector here.
  useEffect(() => {
    if (!new URLSearchParams(loc.search).get("pick")) return;
    nav("/live", { replace: true });
    setTimeout(() => window.dispatchEvent(new CustomEvent(OPEN_PROJECT_PICKER)), 50);
  }, [loc.search, nav]);
  // Screenshots on and more than one screen: show which is captured (starts on the call's screen) and let
  // the user switch.
  type Screens = Awaited<ReturnType<NonNullable<typeof desktop>["capture"]["screens"]>>;
  const [screens, setScreens] = useState<Screens | null>(null);
  const [switching, setSwitching] = useState(false);
  // What processing is doing now ("Reading the screenshots", "Writing the notes" …).
  const [step, setStep] = useState<string | null>(null);
  useEffect(() => {
    const on = (e: Event) => setStep((e as CustomEvent).detail?.step ?? null);
    window.addEventListener(PROCESS_EVENT, on);
    return () => window.removeEventListener(PROCESS_EVENT, on);
  }, []);
  useEffect(() => { if (rec.status !== "processing") setStep(null); }, [rec.status]);
  const loadScreens = async () => {
    const on = (await desktop?.prefs.get().catch(() => null))?.captureScreen;
    const s = on ? await desktop!.capture.screens().catch(() => null) : null;
    setScreens(s && s.screens.length > 1 ? s : null);
  };
  useEffect(() => {
    if (rec.capture !== "recording" || !desktop) { setScreens(null); return; }
    void loadScreens();
  }, [rec.capture]);
  const pick = async (id: number) => {
    setSwitching(true);
    try { await switchScreen(id); await loadScreens(); } catch { /* keep the current screen */ } finally { setSwitching(false); }
  };
  // When the notes are ready, open them.
  const prevStatus = useRef(rec.status);
  useEffect(() => {
    if (prevStatus.current === "processing" && rec.status === "idle" && rec.lastConversationId) nav(`/m/${rec.lastConversationId}`, { replace: true });
    prevStatus.current = rec.status;
  }, [rec.status, rec.lastConversationId, nav]);

  const recording = rec.status === "recording";
  const capturing = recording || rec.status === "starting";
  const privacy = viaMac ? `Audio stays encrypted on your phone only until ${host} transcribes it.`
    : desktop ? "Audio is kept encrypted on this computer only until it's transcribed, then deleted."
    : "Audio is transcribed as you go and never stored.";

  if (capturing) {
    const railShown = avail.state !== "phone";
    const assistOn = live.assist && avail.state !== "none";
    const unreachable = recording && viaMac && mac.status.state !== "online";
    return (
      <div className="la">
        <div className="pane-top drag la-head">
          <button className="icon-btn ghost sm back-btn" onClick={() => nav("/")} aria-label="Back"><ArrowLeft size={18} /></button>
          {rec.status === "starting" ? (
            <span className="la-rec starting" role="status"><Loader2 size={14} className="spin" aria-hidden /> Starting…</span>
          ) : (
            <span className="la-rec" role="timer" aria-label={`Recording, ${rec.startedAt ? clock(now - rec.startedAt) : "0:00"}`}>
              <span className="live-dot" aria-hidden />{rec.startedAt ? clock(now - rec.startedAt) : "0:00"}
            </span>
          )}
          {recording && <LevelMeter />}
          <span className="la-src" title={rec.mode === "meeting" ? "Your microphone and the call's audio" : "Your microphone"}>
            {rec.mode === "meeting" ? <MonitorSpeaker size={13} aria-hidden /> : <Mic size={13} aria-hidden />}
            {rec.mode === "meeting" ? `Mic + call${rec.app ? ` · ${rec.app}` : ""}` : "Microphone"}
          </span>
          <LiveProjectChip />
          <span className="grow" />
          {rec.status === "starting" ? (
            <button className="btn sm" onClick={cancelStart}>Cancel</button>
          ) : (
            <button className="btn stop" onClick={() => void stop()} title={`Stop (${shortcutLabel(RECORD_SHORTCUT)})`}><Square size={11} fill="currentColor" /> Stop</button>
          )}
        </div>
        <LiveTools onToast={showToast} />
        {screens && (
          <div className="shot-screens" role="radiogroup" aria-label="Screenshots from" style={{ margin: "8px 16px 0", justifyContent: "flex-start" }}>
            <span className="faint"><Camera size={14} /> Screenshots from</span>
            {screens.screens.map((d, i) => (
              <button key={d.id} role="radio" aria-checked={d.id === screens.current} disabled={switching}
                className={`btn sm${d.id === screens.current ? " on" : ""}`} onClick={() => d.id !== screens.current && void pick(d.id)} title={d.label}>
                Screen {i + 1}<span className="faint"> · {d.label}</span>
              </button>
            ))}
          </div>
        )}
        <div className={`la-body${railShown ? "" : " solo"}`}>
          <div className="la-main">
            <div className="la-main-inner">
              {unreachable && <p className="la-empty" style={{ padding: "12px" }}>{host.charAt(0).toUpperCase() + host.slice(1)} isn't reachable — this recording is saved on your phone and will be transcribed when it is.</p>}
              {translatedAfter && !live.translate && turns.length > 0 && (
                <p className="faint live-hint"><Languages size={14} aria-hidden /> Lines appear as spoken. Sutra translates the transcript to English after the meeting, once the notes are written.</p>
              )}
              <LiveTranscript turns={turns} gaps={gaps} startedAt={rec.startedAt} recording={recording}
                translations={snap.translations} show={live.translate ? live.show : "original"}
                onAsk={(quote) => { if (!assistOn) void setLiveSettings({ assist: true }); setSeed({ n: Date.now(), quote }); }}
                onTranslate={(t) => liveAssist.translateNow([t])}
                onCopied={() => showToast("Copied")}
                empty={!unreachable && (
                  <p className="la-empty">{recording ? <>The transcript appears here as you talk{live.assist || live.translate ? " — every few seconds." : " — in chunks of about half a minute."}</> : "Getting ready…"}</p>
                )} />
              <p className="la-foot"><ShieldCheck size={14} aria-hidden /> {privacy}</p>
            </div>
          </div>
          {railShown && (
            <AssistRail snap={snap} on={assistOn} availability={avail} startedAt={rec.startedAt} seed={seed}
              onTurnOn={() => void setLiveSettings({ assist: true })} onCopied={showToast} />
          )}
        </div>
        {toast}
      </div>
    );
  }

  return (
    <div className="live">
      <div className="pane-top drag">
        <button className="icon-btn ghost sm back-btn" onClick={() => nav("/")} aria-label="Back"><ArrowLeft size={18} /></button>
      </div>
      <div className="live-head">
        {rec.status === "processing" ? (
          <>
            <LiveOrb state="busy"><Loader2 size={26} className="spin" /></LiveOrb>
            <p className="hero-title">{step ? `${step}…` : "Writing your notes…"}</p>
            <p className="hero-text">{step ? "Then the summary, decisions and action items." : "Transcribing the last few seconds and pulling out the summary, decisions and action items."}</p>
          </>
        ) : (
          <>
            <LiveOrb state="ready"><Mic size={26} /></LiveOrb>
            <p className="hero-title">Ready when you are</p>
            <p className="hero-text">
              {rec.mode === "mic" ? "Sutra listens through your microphone." : "Sutra records your mic and the meeting's audio — no bot joins the call."}
            </p>
            <RecordButton label="Start recording" />
            <p className="faint la-idle-kbd">
              or press <kbd>{shortcutLabel(RECORD_SHORTCUT)}</kbd> anywhere in Sutra · <kbd>{shortcutLabel(PROJECT_SHORTCUT)}</kbd> picks the project
            </p>
          </>
        )}
      </div>
      <div className="live-body">
        {turns.length > 0 && translatedAfter && (
          <p className="faint live-hint"><Languages size={14} aria-hidden /> Lines appear as spoken. Sutra translates the transcript to English after the meeting, once the notes are written.</p>
        )}
        <div className="la-main" style={{ overflow: "visible", padding: 0 }}>
          <LiveTranscript turns={turns} gaps={gaps} startedAt={rec.startedAt} recording={false}
            translations={snap.translations} show={live.translate ? live.show : "original"}
            onTranslate={(t) => liveAssist.translateNow([t])} onCopied={() => showToast("Copied")} />
        </div>
        <p className="la-foot"><ShieldCheck size={14} aria-hidden /> {privacy}</p>
      </div>
      {toast}
    </div>
  );
}
