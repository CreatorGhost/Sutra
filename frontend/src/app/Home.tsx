import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, ArrowUpRight, AudioLines, Check, ChevronRight, Laptop, ListChecks, Mic, Sparkles } from "lucide-react";
import { useMac } from "../pairing/runtime";
import { PairControls } from "./settings/MacSection";
import { DictationLesson, DictationSetup, useDictation } from "./settings/DictationSection";
import { api } from "../local/sutra";
import { desktop } from "../desktop/bridge";
import { useRecorder } from "./recorder";
import { notifyDataChanged, useDataVersion } from "./events";
import { duration, shortDate } from "./format";
import { MeetingTile } from "./meetingTile";
import { friendlyError } from "./ui";
import { PendingAudioPanel } from "./PendingAudio";
import { FailedNotesPanel } from "./FailedNotes";
import { computerName, RECORD_SHORTCUT, SEARCH_SHORTCUT, shortcutLabel } from "./platform";
import { RecordButton } from "./live/RecordButton";
import { Avatar, EmptyState, Kbd, Section, Skeleton } from "./ui/kit";
import { PrivacyCard, ReadinessChecklist } from "./ready/Readiness";
import { useReadiness } from "./ready/useReadiness";
import { readinessLabel } from "./ready/model";
import { dueLabel } from "./meeting/model";
import "./ready/ready.css";

/** Home: whether Sutra is ready to record (with Record beside it), what's still open, and the latest
 *  meetings. Setup lives in the "Ready to record" checklist, not in interruptions here. */
export function Home() {
  const { state: rec } = useRecorder();
  const nav = useNavigate();
  const [me, setMe] = useState<string | null | undefined>(undefined);

  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [dbError, setDbError] = useState<string | null>(null);
  useEffect(() => {
    // The owner's real name — and fold away a placeholder "Me" owner older builds could create.
    void api.mergePlaceholderOwner().then((n) => { if (n) notifyDataChanged(); }).catch((e) => console.warn("[sutra] merging the placeholder owner", e));
    api.listPeople().then((ps: any[]) => setMe(ps.find((p) => p.is_me && !/^me$/i.test(String(p.canonical_name).trim()))?.canonical_name ?? null)).catch((e) => { setMe(null); setDbError(friendlyError(e)); });
    void api.getSettings().then(setSettings).catch((e) => setDbError(friendlyError(e)));
  }, []);
  const put = async (patch: Record<string, unknown>) => setSettings(await api.putSettings(patch));
  const version = useDataVersion();
  const [recent, setRecent] = useState<any[] | null>(null);
  const [todos, setTodos] = useState<any[]>([]);
  const [openCount, setOpenCount] = useState(0);
  const [ask, setAsk] = useState("");
  const [listError, setListError] = useState<string | null>(null);
  const [allTodos, setAllTodos] = useState(false);
  useEffect(() => {
    api.recentConversations(8).then((r: any[]) => { setRecent(r); setListError(null); })
      .catch((e) => { setRecent([]); setListError(friendlyError(e)); });
    api.actionItems("open").then((a: any[]) => { setTodos(a); setOpenCount(a.length); }).catch((e) => console.warn("[sutra] open action items", e));
  }, [version]);
  const done = async (id: number) => {
    const before = todos;
    setTodos((xs) => xs.filter((x) => x.id !== id)); setOpenCount((n) => Math.max(0, n - 1));
    // Not saved: bring it back, so the list never shows what isn't stored.
    try { await api.updateAction(id, "done"); }
    catch (e) { console.warn("[sutra] action item not saved", e); setTodos(before); setOpenCount((n) => n + 1); }
  };

  if (dbError) {
    return (
      <div className="center">
        <div className="notice err" style={{ maxWidth: 560, textAlign: "left" }}>
          <div className="grow"><div style={{ fontWeight: 600, marginBottom: 4 }}>Sutra can't open its database</div><div className="muted">{dbError}</div></div>
        </div>
      </div>
    );
  }

  // First run on desktop: the privacy card, then the "Ready to record" checklist.
  if (desktop && settings && !settings["setup_engines"]) return <FirstRun onDone={() => void put({ setup_engines: true })} />;

  const recording = rec.status === "recording" || rec.status === "starting";
  const hour = new Date().getHours();
  const hi = `${hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening"}${me ? `, ${me.split(" ")[0]}` : ""}`;
  const shownTodos = allTodos ? todos : todos.slice(0, 5);

  return (
    <div className="scroll">
      <div className="home">
        <header className="page-header home-header">
          <div className="ph-eyebrow">{new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</div>
          <div className="ph-row"><h1 className="ph-title">{hi}</h1></div>
        </header>

        <ReadyStrip recording={recording} app={rec.app} onOpenLive={() => nav("/live")} onStarted={() => nav("/live")} />

        <form className="home-ask" onSubmit={(e) => { e.preventDefault(); if (ask.trim()) nav(`/ask?q=${encodeURIComponent(ask.trim())}`); }}>
          <Sparkles size={15} className="faint" aria-hidden />
          <input value={ask} onChange={(e) => setAsk(e.target.value)} placeholder="Ask anything about your meetings…" aria-label="Ask Sutra" />
          {ask.trim() ? <button className="send" aria-label="Ask"><ArrowRight size={15} /></button> : <Kbd s={SEARCH_SHORTCUT} className="home-ask-kbd" />}
        </form>

        <FailedNotesPanel />
        <PendingAudioPanel onOpenSession={(sid) => void api.conversationForSession(sid).then((cid) => { if (cid != null) nav(`/m/${cid}`); }).catch(() => {})} />

        <Section title="Recent meetings" icon={AudioLines}
          aside={recent && recent.length > 0 ? <span className="faint home-hint">Press <Kbd s={SEARCH_SHORTCUT} /> to find any meeting</span> : null}>
          {listError && <div className="notice err"><div className="grow">{listError}</div></div>}
          {recent === null ? <Skeleton lines={4} height={36} widths={[100]} />
            : !recent.length ? (
              <EmptyState icon={AudioLines} title="No meetings yet"
                action={<RecordButton onStarted={() => nav("/live")} label="Record your first meeting" />}>
                {desktop
                  ? "Join a call and Sutra notices — a Record button appears at the top of your screen. Notes, decisions and action items are written the moment you stop."
                  : "Record a conversation and Sutra writes the notes — summary, decisions and action items — the moment you stop."}
              </EmptyState>
            ) : (
              <div className="klist">
                {recent.map((m) => (
                  <button key={m.id} className="krow home-meeting" onClick={() => nav(`/m/${m.id}`)}>
                    <MeetingTile m={m} writing={!m.title && m.status !== "failed"} />
                    <span className="grow">
                      <span className="t">{m.title || (m.status === "failed" ? "Couldn't write notes" : "Writing notes…")}</span>
                      <span className="d">{m.subtitle || m.summary || (m.status === "failed" ? "Open to retry." : "Transcribed — notes are on the way.")}</span>
                    </span>
                    <span className="when">
                      <span>{shortDate(m.started_at ?? m.created_at)}</span>
                      {duration(m.started_at, m.ended_at) && <span className="faint">{duration(m.started_at, m.ended_at)}</span>}
                    </span>
                  </button>
                ))}
              </div>
            )}
        </Section>

        <Section title="Open action items" icon={ListChecks} count={openCount || null}
          aside={todos.length > 5 ? <button className="link-btn quiet sm-link" onClick={() => setAllTodos((v) => !v)}>{allTodos ? "Show fewer" : `Show all ${todos.length}`}</button> : null}>
          {!todos.length ? (
            <p className="home-none">{recent?.length ? "Nothing open. Action items from your meetings show up here." : "Action items from your meetings show up here."}</p>
          ) : (
            <div className="klist">
              {shownTodos.map((a) => (
                <div key={a.id} className="krow home-todo">
                  <button className="check" role="checkbox" aria-checked={false} aria-label={`Done: ${a.text}`} onClick={() => void done(a.id)} />
                  <span className="grow home-todo-text">{a.text}</span>
                  {a.owner && <span className="kchip owner-chip"><Avatar name={a.owner} size={16} />{a.owner}</span>}
                  {a.due && <span className="kchip">{dueLabel(a.due)}</span>}
                  {a.source_conversation != null && (
                    <button className="icon-btn ghost sm" onClick={() => nav(`/m/${a.source_conversation}`)} aria-label="Open the meeting" title="Open the meeting"><ArrowUpRight size={15} /></button>
                  )}
                </div>
              ))}
            </div>
          )}
        </Section>
      </div>
    </div>
  );
}

/** Home's first line: ready or not (and the way to fix it), and Record — or the recording in progress. */
function ReadyStrip({ recording, app, onOpenLive, onStarted }: { recording: boolean; app: string | null; onOpenLive: () => void; onStarted: () => void }) {
  const nav = useNavigate();
  const { result } = useReadiness();
  if (recording) {
    return (
      <button className="ready-strip live" onClick={onOpenLive}>
        <span className="live-dot" aria-hidden /><span className="grow"><b>Recording</b>{app ? <span className="faint"> · {app}</span> : null}</span>
        <span className="faint">Open</span><ChevronRight size={15} aria-hidden />
      </button>
    );
  }
  const busy = !result.ready && !result.rows.some((x) => x.required && x.state === "todo");
  return (
    <div className={`ready-strip${result.ready ? " ok" : ""}`}>
      <span className={`rr-state ${result.ready ? "ok" : busy ? "busy" : "todo"}`} aria-hidden>{result.ready ? <Check size={13} strokeWidth={2.6} /> : null}</span>
      <span className="grow">
        <b>{result.ready ? "Ready to record" : readinessLabel(result)}</b>
        <span className="ready-strip-sub">
          {result.ready
            ? desktop ? <>Sutra notices calls, or press <kbd className="kbd">{shortcutLabel(RECORD_SHORTCUT)}</kbd>.</> : "Tap Record when a conversation starts."
            : result.rows.filter((x) => x.required && x.state === "todo").map((x) => x.title).join(" · ") || "Checking your setup…"}
        </span>
      </span>
      {!result.ready && !busy && <button className="btn sm" onClick={() => nav("/setup")}>Review</button>}
      <RecordButton onStarted={onStarted} size="sm" />
    </div>
  );
}

/** Desktop first run: what happens to your data, then the checklist. */
function FirstRun({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<"privacy" | "check">("privacy");
  const os = desktop?.platform === "darwin" ? "mac" : desktop?.platform === "win32" ? "windows" : "linux";
  return (
    <div className="scroll">
      <div className="first-run">
        <header className="page-header">
          <div className="ph-eyebrow">Welcome to Sutra · step {step === "privacy" ? 1 : 2} of 2</div>
          <div className="ph-row"><h1 className="ph-title">{step === "privacy" ? "Your meetings, kept private" : "Ready to record"}</h1></div>
          <div className="ph-meta">{step === "privacy" ? "Three things worth knowing first." : "A few things to check before your first recording. Each row has its own fix."}</div>
        </header>
        {step === "privacy" ? <PrivacyCard os={os} onContinue={() => setStep("check")} /> : <ReadinessChecklist first onDone={onDone} />}
      </div>
    </div>
  );
}

/** /setup — the checklist any time (from the sidebar's readiness dot or Home). */
export function SetupPage() {
  const nav = useNavigate();
  const os = desktop?.platform === "darwin" ? "mac" : desktop?.platform === "win32" ? "windows" : desktop ? "linux" : "phone";
  const [privacy, setPrivacy] = useState(false);
  return (
    <>
      <div className="pane-top drag">
        <button className="icon-btn ghost sm back-btn" onClick={() => nav("/")} aria-label="Back"><ChevronRight size={18} style={{ transform: "rotate(180deg)" }} /></button>
      </div>
      <div className="scroll">
        <div className="first-run">
          <header className="page-header">
            <div className="ph-row"><h1 className="ph-title">Ready to record</h1></div>
            <div className="ph-meta">What Sutra needs to turn a recording into notes. <button className="link-btn quiet" onClick={() => setPrivacy((v) => !v)}>{privacy ? "Hide" : "What happens to my data?"}</button></div>
          </header>
          {privacy && <PrivacyCard os={os} />}
          <ReadinessChecklist />
        </div>
      </div>
    </>
  );
}

/** Android's second first-run screen: the mic bubble that types what you say into any app. Skippable. */
export function DictationWelcome({ onDone }: { onDone: () => void }) {
  const { d, refresh } = useDictation();
  const ready = !!d && d.running && d.hasKey && d.mic;
  useEffect(() => { if (d && !d.supported) onDone(); }, [d, onDone]);
  return (
    <div className="scroll">
      <div className="setup phone-setup">
        <div className="hero-mark">{ready ? <Check size={24} /> : <Mic size={24} />}</div>
        <p className="hero-title">{ready ? "Voice typing is on. Try it" : "Speak instead of typing"}</p>
        {!ready && <p className="hero-text">A small mic bubble appears whenever you open a text field, in any app. Tap it, speak, and Sutra types it for you.</p>}
        {ready
          ? <DictationLesson onDone={onDone} doneLabel="Start using Sutra" />
          : <>
              <DictationSetup onChange={refresh} />
              <button className="set-disclosure phone-skip" onClick={onDone}>Not now</button>
            </>}
      </div>
    </div>
  );
}

/** The phone's first screen: pair with Sutra on the Mac (scan its code, or paste the link). The phone
 *  records; the Mac transcribes and writes the notes, reached through the user's own relay. Skippable. */
export function PhoneSetup({ put }: { put: (patch: Record<string, unknown>) => Promise<void> }) {
  const mac = useMac();
  const [paired, setPaired] = useState<string | null>(null);
  const done = () => void put({ setup_pairing: true });
  const name = paired ?? (mac.pairing && !mac.pairing.revokedAt ? mac.pairing.hostName : null);
  const host = computerName(name);
  return (
    <div className="scroll">
      <div className="setup phone-setup">
        <div className="hero-mark">{name ? <Check size={24} /> : <Laptop size={24} />}</div>
        {name ? (
          <>
            <p className="hero-title">Connected to {name}</p>
            <p className="hero-text">Record here — {host} transcribes it and writes the notes, from any network. Every meeting shows up on both.</p>
            <div className="setup-actions"><button className="btn primary" onClick={done}>Start using Sutra</button></div>
          </>
        ) : (
          <>
            <p className="hero-title">Connect to your computer</p>
            <p className="hero-text">Sutra on your phone records. Your computer transcribes and writes the notes with its own AI, over an encrypted link that works from anywhere.</p>
            <ol className="phone-steps">
              <li>On your computer, open Sutra → <b>Settings → Phones</b>.</li>
              <li>Click <b>Pair a phone</b> (connect Cloudflare first if it asks).</li>
              <li>Scan the code it shows.</li>
            </ol>
            <PairControls large onPaired={setPaired} />
            <button className="set-disclosure phone-skip" onClick={done}>Skip for now</button>
          </>
        )}
      </div>
    </div>
  );
}

