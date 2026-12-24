// The pill: a tiny always-on-top window at the top-centre of the screen (see electron/main.ts).
//   detected   → [app icon] Google Chrome in call      (● Record)  ×
//   recording  → ● 12:04  ▂▅▇▅▂  Google Chrome          (■ Stop)  ↗  ⊘
//   processing → ◌ Writing notes…                          (● Record)  ⊘
//   done       → ✓ Notes ready                           (Open)
//   asked      → ● Asked: Priya: can you share the deck? / Say: I'll send it after the call   (Copy) ×
//                (Live assist, while Sutra's window is behind the call; ~20 s, then back to recording)
//   detected also offers the project: (● Record · Acme)(⌄) — the chevron opens Sutra's project selector.
// ⊘ hides the pill until the next recording (tray → "Show recording pill" brings it back).
// On a MacBook's notched screen it's an island that grows out of the camera instead (NotchIsland).
// It renders from state pushed by the main process and sends actions back; it owns no data itself.
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, Copy, EyeOff, FileText, Loader2, MessageSquareText, Square, X } from "lucide-react";
import { desktop, type PillState } from "../desktop/bridge";
import { clock } from "./format";
import { AppIcon, LevelBars } from "./ui";
import { PILL_ASK_INITIAL, pillAskReducer, type PillAskCard } from "./live/pillAsk";
import "./live/live.css";

type Act = "record" | "stop" | "dismiss" | "open" | "hide" | "pick";
const act = (a: Act) => desktop?.pill.action(a);

/** Live assist: the "Asked to you" card the pill shows (for ~20 s, or until dismissed). */
function usePillAsk(ask: PillAskCard | null | undefined): [PillAskCard | null, () => void] {
  const [s, dispatch] = useReducer(pillAskReducer, PILL_ASK_INITIAL);
  useEffect(() => { dispatch({ type: "state", ask, now: Date.now() }); }, [ask?.key, ask?.answer]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!s.shown) return;
    const t = setInterval(() => dispatch({ type: "tick", now: Date.now() }), 1000);
    return () => clearInterval(t);
  }, [s.shown?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  return [s.shown, () => dispatch({ type: "dismiss" })];
}
/** Re-render every `everyMs` while active, for the clock. (Not the recorder's: the pill window loads no
 *  database, and the recorder module brings the app's data layer with it.) */
function useNow(active: boolean, everyMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [active, everyMs]);
  return now;
}
/** Copy through main, so the pill never takes focus from the call. */
const copyText = (text: string) => { if (desktop?.pill.copy) desktop.pill.copy(text); else void navigator.clipboard?.writeText(text).catch(() => {}); };
/** "Record · Acme": the project Record would use. */
const recordLabel = (st: PillState) => st.recorder.suggestion?.name ? `Record · ${st.recorder.suggestion.name}` : "Record";

export function Pill() {
  const [st, setSt] = useState<PillState>({ mode: "hidden", recorder: { status: "idle" } });
  useEffect(() => desktop?.pill.onState(setSt), []);
  return st.notch ? <NotchIsland st={st} notch={st.notch} /> : <FloatingPill st={st} />;
}

/** The level meter. The level arrives on its own (~8×/s), so only these bars redraw. */
function LiveBars() {
  const [level, setLevel] = useState(0);
  useEffect(() => desktop?.pill.onLevel?.(setLevel), []);
  return <LevelBars level={level} />;
}

function FloatingPill({ st }: { st: PillState }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const now = useNow(st.mode === "recording", 500);
  const [ask, dismissAsk] = usePillAsk(st.mode === "recording" ? st.recorder.ask : null);

  // Size the native window to the capsule so clicks around it pass through to the apps below.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !desktop) return;
    const send = () => desktop!.pill.resize(Math.ceil(el.getBoundingClientRect().width) + 28);
    send();
    const ro = new ResizeObserver(send);
    ro.observe(el);
    return () => ro.disconnect();
  }, [st.mode, ask?.key]);

  const hide = <button className="close" onClick={() => act("hide")} aria-label="Hide" title="Hide (shows again next recording; or tray → Show recording pill)"><EyeOff size={15} /></button>;
  const started = st.recorder.startedAt ?? null;

  // Someone asked you something while Sutra is behind the call: "Asked … / Say …", Copy, ×. Clicking it
  // opens Sutra on that card (the user's click — nothing comes forward by itself).
  if (st.mode === "recording" && ask) {
    return (
      <div className="pill-stage">
        <div className="pill ask" ref={ref} key={`ask-${ask.key}`} role="alert" aria-live="polite"
          onClick={() => act("open")} title="Open Sutra on this question">
          <span className="live-dot" />
          <span className="qa">
            <span className="q"><span className="k">Asked</span>{ask.speaker ? `${ask.speaker}: ` : ""}{ask.question}</span>
            <span className="a"><span className="k">Say</span>{ask.answer}</span>
          </span>
          <button className="pill-btn" onClick={(e) => { e.stopPropagation(); copyText(ask.answer); }} title="Copy the answer"><Copy size={13} /> Copy</button>
          <button className="close" onClick={(e) => { e.stopPropagation(); dismissAsk(); }} aria-label="Dismiss"><X size={15} /></button>
        </div>
      </div>
    );
  }

  return (
    <div className="pill-stage">
      {st.mode === "hidden" ? null : (
        <div className="pill" ref={ref} key={st.mode} role="status">
          {st.mode === "detected" && (
            <>
              <AppIcon src={st.icon} name={st.app} />
              <span className="who">{st.app}</span>
              <span className="what">in call</span>
              <button className="pill-btn split" onClick={() => act("record")} title={st.service ? `Record this ${st.service} call` : "Record this call"}>
                <span className="rec-ring" /> {recordLabel(st)}
              </button>
              <button className="pill-chev" onClick={() => act("pick")} aria-label="Choose the project" title="Choose the project (opens Sutra)"><ChevronDown size={14} /></button>
              <button className="close" onClick={() => act("dismiss")} aria-label="Dismiss"><X size={16} /></button>
            </>
          )}
          {st.mode === "recording" && (
            <>
              <span className="live-dot" />
              <span className="clock">{started ? clock(now - started) : "0:00"}</span>
              <LiveBars />
              {st.app && <span className="what" style={{ marginLeft: 0 }}>{st.app}</span>}
              <button className="pill-btn" onClick={() => act("stop")} disabled={st.recorder.status === "starting"}>
                <Square size={12} fill="currentColor" /> Stop
              </button>
              <button className="close" onClick={() => act("open")} aria-label="Open Sutra" title="Open Sutra">↗</button>
              {hide}
            </>
          )}
          {st.mode === "processing" && (
            <>
              <Loader2 size={16} className="spin" />
              <span className="who">Writing notes…</span>
              {/* Notes save in the background, so the next call can be recorded right away. */}
              <button className="pill-btn" onClick={() => act("record")} title="Record a new call">
                <span className="rec-ring" /> Record
              </button>
              {hide}
            </>
          )}
          {st.mode === "done" && (
            <>
              <Check size={17} className="ok" />
              <span className="who">Notes ready</span>
              <button className="pill-btn" onClick={() => act("open")}>Open</button>
              <span style={{ width: 2 }} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Dynamic-Island-style: grows out of the camera notch, shows a glanceable status on either side of it,
 *  and opens downward (on hover, or for a moment when something happens) into the full controls.
 *  The window is a fixed transparent stage; only the island itself takes clicks. */
function NotchIsland({ st, notch }: { st: PillState; notch: { width: number; height: number } }) {
  // Keep showing the last real state while the island shrinks back into the notch.
  const [shown, setShown] = useState<PillState | null>(null);
  const [open, setOpen] = useState(false); // drawn out of the notch (vs tucked behind the camera)
  const [hover, setHover] = useState(false);
  const [peek, setPeek] = useState(false);
  const mode = st.mode;
  // Live assist: a question for the user opens the island on its own (not while the user has it tucked away).
  const [ask, dismissAsk] = usePillAsk(st.mode === "recording" && !st.tucked ? st.recorder.ask : null);

  useEffect(() => {
    if (mode === "hidden") { setOpen(false); setHover(false); desktop?.pill.hover(false); return; }
    setShown(st);
    // Next frame, so the first paint is notch-sized and the island visibly grows out of it.
    const r = requestAnimationFrame(() => requestAnimationFrame(() => setOpen(true)));
    return () => cancelAnimationFrame(r);
  }, [st, mode]);

  // Something new happened: open fully for a moment so it's noticed, then settle to the compact island.
  useEffect(() => {
    if (mode === "hidden") return;
    setPeek(true);
    const t = setTimeout(() => setPeek(false), mode === "recording" ? 1500 : 3000);
    return () => clearTimeout(t);
  }, [mode]);

  const s = shown ?? st;
  const now = useNow(s.mode === "recording", 500);
  // Hidden by the user: tucked behind the camera (nothing shows), but hovering the notch still opens Stop.
  const tucked = !!st.tucked;
  const expanded = open && (hover || (peek && !tucked) || !!ask);
  // Hug the camera: just enough beside it for an icon, or the dot + timer while recording.
  const started = s.recorder.startedAt ?? null;
  const time = started ? clock(now - started) : "0:00";
  const wing = s.mode === "recording" ? (time.length > 5 ? 66 : 56) : 30;
  const size = !open || (tucked && !expanded)
    ? { width: notch.width, height: notch.height }
    : expanded && ask
      ? { width: Math.max(notch.width + 250, 470), height: notch.height + 76 }
      : expanded
        ? { width: Math.max(notch.width + 145, s.mode === "detected" && s.recorder.suggestion ? 380 : 330), height: notch.height + 50 }
        : { width: notch.width + wing * 2, height: notch.height };
  const enter = (on: boolean) => { setHover(on); desktop?.pill.hover(on); };

  let left: React.ReactNode = null, right: React.ReactNode = null, title = "", sub = "", actions: React.ReactNode = null, lead: React.ReactNode = null;
  if (s.mode === "detected") {
    left = <AppIcon src={s.icon} name={s.app} size={16} />;
    right = <span className="ni-pulse" />;
    lead = <AppIcon src={s.icon} name={s.app} size={28} />;
    title = s.app ?? "Call"; sub = s.service ? `${s.service} call` : "In a call";
    if (s.recorder.suggestion?.name) sub = `${sub} · ${s.recorder.suggestion.name}`;
    actions = <>
      <button className="ni-btn rec" onClick={() => act("record")} title={recordLabel(s)}><span className="rec-ring" /> Record</button>
      <button className="ni-icon" onClick={() => act("pick")} aria-label="Choose the project" title="Choose the project (opens Sutra)"><ChevronDown size={13} /></button>
      <button className="ni-icon" onClick={() => act("dismiss")} aria-label="Dismiss" title="Not this call"><X size={13} /></button>
    </>;
  } else if (s.mode === "recording") {
    left = <><span className="live-dot" /><span className="ni-clock">{time}</span></>;
    right = <LiveBars />;
    lead = <span className="ni-lead rec"><span className="live-dot" /></span>;
    title = `Recording · ${time}`; sub = s.app ?? "Microphone";
    actions = <>
      <button className="ni-btn" onClick={() => act("stop")} disabled={s.recorder.status === "starting"}><Square size={9} fill="currentColor" /> Stop</button>
      <button className="ni-icon" onClick={() => act("open")} aria-label="Open Sutra" title="Open Sutra"><ArrowUpRight size={13} /></button>
      <button className="ni-icon" onClick={() => act("hide")} aria-label="Hide" title="Hide — hover the notch to bring it back"><EyeOff size={12} /></button>
    </>;
  } else if (s.mode === "processing") {
    left = <Loader2 size={15} className="spin" />;
    right = <FileText size={14} className="ni-dim" />;
    lead = <span className="ni-lead"><Loader2 size={15} className="spin" /></span>;
    title = "Writing your notes…"; sub = "You can record again";
    actions = <>
      <button className="ni-btn rec" onClick={() => act("record")}><span className="rec-ring" /> Record</button>
      <button className="ni-icon" onClick={() => act("hide")} aria-label="Hide" title="Hide — hover the notch to bring it back"><EyeOff size={12} /></button>
    </>;
  } else if (s.mode === "done") {
    left = <Check size={16} className="ok" />;
    right = <FileText size={14} className="ok" />;
    lead = <span className="ni-lead ok"><Check size={15} /></span>;
    title = "Notes ready"; sub = "Summary, decisions and action items";
    actions = <button className="ni-btn" onClick={() => act("open")}>Open</button>;
  }

  return (
    <div className="ni-stage">
      <div className={`ni${expanded ? " expanded" : ""}${open && !(tucked && !expanded) ? " open" : ""}`} style={size} role="status"
        onMouseEnter={() => enter(true)} onMouseLeave={() => enter(false)}>
        <div className="ni-row" style={{ height: notch.height, gridTemplateColumns: `1fr ${notch.width}px 1fr` }}>
          <div className="ni-wing l">{left}</div>
          <span aria-hidden="true" />
          <div className="ni-wing r">{right}</div>
        </div>
        {ask && s.mode === "recording" ? (
          <div className="ni-panel ask" role="alert" onClick={() => act("open")} title="Open Sutra on this question">
            <span className="ni-lead"><MessageSquareText size={14} /></span>
            <div className="ni-qa">
              <div className="q"><span className="k">Asked</span>{ask.speaker ? `${ask.speaker}: ` : ""}{ask.question}</div>
              <div className="a"><span className="k">Say</span>{ask.answer}</div>
            </div>
            <div className="ni-actions">
              <button className="ni-btn" onClick={(e) => { e.stopPropagation(); copyText(ask.answer); }}><Copy size={11} /> Copy</button>
              <button className="ni-icon" onClick={(e) => { e.stopPropagation(); dismissAsk(); }} aria-label="Dismiss"><X size={13} /></button>
            </div>
          </div>
        ) : (
          <div className="ni-panel">
            {lead}
            <div className="ni-text"><div className="ni-title">{title}</div><div className="ni-sub">{sub}</div></div>
            <div className="ni-actions">{actions}</div>
          </div>
        )}
      </div>
    </div>
  );
}
