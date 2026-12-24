// "Ready to record": one checklist instead of interruptions — the AI engine, the speech model, the
// microphone, screen & system audio (macOS) or microphone privacy (Windows), the optional phone, and
// what notes should call you. Each row shows its state and its own fix. First run starts with a short,
// honest privacy card. Afterwards a compact indicator stays in the sidebar (ReadinessDot).
import { useEffect, useState } from "react";
import { Check, ChevronRight, Circle, ExternalLink, Laptop, Loader2, Lock, Mic, Minus, Smartphone } from "lucide-react";
import { api } from "../../local/sutra";
import { desktop } from "../../desktop/bridge";
import { SPEAKER_PACK_ID, findSpeechModel, recommendModel } from "../../shared/speechModels";
import { notifyDataChanged } from "../events";
import { friendlyError } from "../ui";
import { EngineSettings } from "../EngineSettings";
import { DictationSetup } from "../settings/DictationSection";
import { dictationAvailable } from "../../lib/dictation";
import { ProgressBar } from "../ui/kit";
import { permissionSteps, readinessLabel, type ReadyOs, type ReadyRow } from "./model";
import { useReadiness, type ReadinessState } from "./useReadiness";
import "./ready.css";

const openSettings = (section: string) => window.dispatchEvent(new CustomEvent("sutra:open-settings", { detail: section }));

/** The three things worth knowing before the first recording. Each is true of how the app works today:
 *  the desktop database is encrypted with a key kept by the OS (electron/storage.ts); audio sits in the
 *  encrypted pending-audio spool only until it's transcribed (capture/pendingAudio.ts) — unless meeting
 *  screenshots are turned on (off by default), which keep the recording until the notes are confirmed;
 *  transcription runs on this computer (providers: stt is always local on desktop) and notes are written
 *  by the AI app the user picks, which sends the transcript to its own company. */
export function PrivacyCard({ os, onContinue }: { os: ReadyOs; onContinue?: () => void }) {
  const phone = os === "phone";
  const points = phone
    ? [
        ["Your notes stay on your devices.", "Meetings live on this phone and the computer you pair it with — not on Sutra's servers."],
        ["Audio is kept only until it's transcribed.", "Recordings wait on this phone, encrypted, until your computer transcribes them. Then they're deleted."],
        ["Nothing goes anywhere else on its own.", "Your computer writes the notes with the AI app you choose there; that app sends the transcript to its own company."],
        ...(dictationAvailable() ? [["Voice typing is separate, and up to you.", "If you turn it on, what you dictate goes to Deepgram with your own key to become text."]] : []),
      ]
    : [
        ["Notes stay encrypted on this computer.", "Sutra keeps everything in an encrypted database here, with the key in your system's keychain. There's no Sutra account or cloud."],
        ["Audio is kept only until it's transcribed — then deleted.", "Transcription runs on this computer. (If you turn on meeting screenshots, the recording is kept until you confirm the notes, 7 days at most.)"],
        ["Only the transcript leaves, to the AI you pick.", "Notes are written by an AI app you already use, like Claude Code or Codex. It sends the transcript — never the audio — to its own company (Anthropic, OpenAI…)."],
      ];
  return (
    <section className="privacy-card" aria-labelledby="privacy-title">
      <div className="privacy-ic" aria-hidden><Lock size={16} /></div>
      <h2 id="privacy-title">Before you record</h2>
      <ul>
        {points.map(([t, d]) => (
          <li key={t}><Check size={14} aria-hidden /><span><b>{t}</b> {d}</span></li>
        ))}
      </ul>
      {onContinue && <button className="btn primary" onClick={onContinue}>Continue <ChevronRight size={14} /></button>}
    </section>
  );
}

function StateIcon({ row }: { row: ReadyRow }) {
  if (row.state === "ok") return <span className="rr-state ok" aria-label="Done"><Check size={13} strokeWidth={2.6} /></span>;
  if (row.state === "busy") return <span className="rr-state busy" aria-label="Checking"><Loader2 size={13} className="spin" /></span>;
  if (row.state === "optional") return <span className="rr-state opt" aria-label="Optional"><Minus size={13} /></span>;
  return <span className="rr-state todo" aria-label="To do"><Circle size={13} /></span>;
}

/** The checklist. `first`: shown as the first-run page (with Done); otherwise compact. */
export function ReadinessChecklist({ state, onDone, first }: { state?: ReadinessState; onDone?: () => void; first?: boolean }) {
  const own = useReadiness();
  const r = state ?? own;
  const { result, input } = r;
  const [open, setOpen] = useState<string | null>(null);
  // Open the first thing to fix, so the next step is always in view.
  useEffect(() => {
    if (open !== null) return;
    const next = result.rows.find((x) => x.state === "todo" && x.id !== "name");
    if (next && first) setOpen(next.id);
  }, [result.rows, open, first]);

  return (
    <div className="ready">
      <div className="ready-head">
        <span className={`ready-badge${result.ready ? " ok" : ""}`}>{result.ready ? <Check size={13} strokeWidth={2.6} /> : null}{readinessLabel(result)}</span>
        <span className="faint">{result.done} of {result.required} required</span>
      </div>
      <ol className="ready-rows">
        {result.rows.map((row) => (
          <li key={row.id} className={`rr ${row.state}${open === row.id ? " open" : ""}`}>
            <div className="rr-main">
              <StateIcon row={row} />
              <div className="grow">
                <div className="rr-title">{row.title}</div>
                <div className="rr-detail">{row.detail}</div>
              </div>
              <RowAction row={row} os={input.os} open={open === row.id} onToggle={() => setOpen((o) => (o === row.id ? null : row.id))} />
            </div>
            {open === row.id && (
              <div className="rr-fix">
                <RowFix row={row} os={input.os} settings={r.settings} refresh={r.refresh} onDone={() => { setOpen(null); r.refresh(); }} />
              </div>
            )}
          </li>
        ))}
      </ol>
      {onDone && (
        <div className="ready-foot">
          <span className="faint">{result.ready ? "Everything's set. You can change any of this in Settings." : "You can record now and finish this later — it stays in the sidebar."}</span>
          <button className={`btn${result.ready ? " primary" : ""}`} onClick={onDone}>{result.ready ? <><Check size={14} /> Ready</> : "Finish later"}</button>
        </div>
      )}
    </div>
  );
}

function RowAction({ row, os, open, onToggle }: { row: ReadyRow; os: ReadyOs; open: boolean; onToggle: () => void }) {
  if (row.state === "busy") return null;
  if (row.id === "phone") return <button className="btn sm" onClick={() => openSettings("phones")}><Smartphone size={13} /> {row.state === "ok" ? "Manage" : "Pair a phone"}</button>;
  if (row.id === "computer") return row.state === "ok" ? <button className="btn sm" onClick={() => openSettings("mac")}><Laptop size={13} /> Manage</button> : <button className="btn sm primary" onClick={() => openSettings("mac")}>Pair</button>;
  if (row.id === "dictation" && row.state === "ok") return <button className="btn sm" onClick={() => openSettings("dictation")}><Mic size={13} /> Manage</button>;
  if (row.state === "ok") {
    return row.id === "engine" || row.id === "speech" ? <button className="link-btn quiet rr-change" onClick={() => openSettings("intelligence")}>Change</button> : null;
  }
  const label = row.id === "name" ? "Add" : row.id === "engine" ? "Set up" : row.id === "speech" ? "Get model" : row.id === "dictation" ? "Set up" : os === "web" ? "How" : "Fix";
  return <button className={`btn sm${open ? "" : " primary"}`} aria-expanded={open} onClick={onToggle}>{open ? "Close" : label}</button>;
}

function RowFix({ row, os, settings, refresh, onDone }: { row: ReadyRow; os: ReadyOs; settings: Record<string, unknown> | null; refresh: () => void; onDone: () => void }) {
  if (row.id === "name") return <NameFix onDone={onDone} />;
  if (row.id === "engine") {
    return settings ? (
      <div className="rr-engine">
        <EngineSettings settings={settings} variant="setup" onChange={async (p) => { await api.putSettings({ ...p }); refresh(); }} onStatus={() => refresh()} />
      </div>
    ) : null;
  }
  if (row.id === "speech") return <SpeechFix onDone={onDone} />;
  if (row.id === "dictation") return <DictationSetup onChange={refresh} />;
  if (row.id === "mic" || row.id === "screen") return <PermissionFix kind={row.id === "mic" ? "mic" : "screen"} os={os} onRecheck={refresh} />;
  return null;
}

function NameFix({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    const n = name.trim();
    if (!n) return;
    try {
      const me = ((await api.listPeople()) as any[]).find((p) => p.is_me);
      if (me) await api.renamePerson(me.id, n);
      else { const fd = new FormData(); fd.set("name", n); fd.set("is_me", "true"); await api.enroll(fd); }
      notifyDataChanged();
      onDone();
    } catch (e) { setErr(friendlyError(e)); }
  };
  return (
    <form className="rr-name" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <input className="text-input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Your first name" aria-label="What should notes call you?" />
      <button className="btn sm primary" disabled={!name.trim()}>Save</button>
      {err && <span className="rr-err">{err}</span>}
    </form>
  );
}

/** Get the recommended speech model (and the speaker pack it needs) with a real progress bar. */
function SpeechFix({ onDone }: { onDone: () => void }) {
  const [status, setStatus] = useState<Awaited<ReturnType<NonNullable<typeof desktop>["stt"]["status"]>> | null>(null);
  const [p, setP] = useState<{ received: number; total: number; item?: string; phase?: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!desktop) return;
    void desktop.stt.status().then((s) => { setStatus(s); if (s.downloading) setP(s.downloading); }).catch(() => {});
    return desktop.stt.onProgress((x) => { if (x.done || x.error) { setP(null); if (x.error && !/cancel/i.test(x.error)) setErr(x.error); } else setP(x); });
  }, []);
  if (!desktop) return <p className="rr-note">On-device transcription runs in the desktop app.</p>;
  const rec = findSpeechModel(recommendModel(status?.hardware ?? null).id);
  const get = async () => {
    if (!rec) return;
    setErr(null);
    setP({ received: 0, total: 1 });
    try { await desktop!.stt.download(rec.id); await api.putSettings({ stt_model: rec.id }); onDone(); }
    catch (e) { const m = friendlyError(e); if (!/cancel/i.test(m)) setErr(m); }
    finally { setP(null); }
  };
  const mb = (n: number) => (n >= 1000 ? `${(n / 1024).toFixed(1)} GB` : `${Math.round(n)} MB`);
  return (
    <div className="rr-speech">
      {rec && <p className="rr-note"><b>{rec.label}</b> — recommended for this computer. {mb(rec.sizeMB)}, runs on this computer; audio never leaves it.</p>}
      {p ? (
        <div className="rr-dl">
          <ProgressBar value={p.received / Math.max(1, p.total)} label="Download progress" />
          <div className="rr-dl-row">
            <span className="faint">{p.phase === "extract" ? "Unpacking…" : p.item === SPEAKER_PACK_ID ? "Speaker separation first…" : `${mb(p.received / 1048576)} of ${mb(p.total / 1048576)}`}</span>
            <button className="btn sm" onClick={() => void desktop!.stt.cancel()}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="rr-actions">
          <button className="btn sm primary" onClick={() => void get()} disabled={!rec || status?.runtime.ok === false}>Download {rec?.label ?? "model"}</button>
          <button className="btn sm" onClick={() => openSettings("intelligence")}>Choose another…</button>
        </div>
      )}
      {(err || status?.runtime.ok === false) && <p className="rr-err">{err ?? status?.runtime.error}</p>}
    </div>
  );
}

/** Loom-style: the exact path, a button that opens it, "I've turned it on", and the restart hint. */
function PermissionFix({ kind, os, onRecheck }: { kind: "mic" | "screen"; os: ReadyOs; onRecheck: () => void }) {
  const steps = permissionSteps(kind, os);
  const [checking, setChecking] = useState(false);
  const [tried, setTried] = useState(false);
  const open = async () => {
    try { await desktop?.permissions.request(kind === "mic" ? "microphone" : "screen"); } catch { /* the OS said no */ }
    onRecheck();
  };
  const recheck = () => { setChecking(true); setTried(true); onRecheck(); setTimeout(() => setChecking(false), 900); };
  return (
    <div className="rr-perm">
      <ol className="rr-steps">{steps.steps.map((s, i) => <li key={i}><span className="rr-n">{i + 1}</span>{s}</li>)}</ol>
      {desktop && (
        <div className="rr-actions">
          <button className="btn sm primary" onClick={() => void open()}><ExternalLink size={13} /> {kind === "mic" && os === "mac" ? "Ask for access" : "Open settings"}</button>
          <button className="btn sm" onClick={recheck} disabled={checking}>{checking ? <Loader2 size={13} className="spin" /> : <Check size={13} />} I've turned it on</button>
        </div>
      )}
      {tried && steps.restartHint && <p className="rr-note">{steps.restartHint}</p>}
    </div>
  );
}

/** Sidebar footer: a dot and "Ready" / "2 things to fix"; opens the checklist page. */
export function ReadinessDot({ onOpen }: { onOpen: () => void }) {
  const { result } = useReadiness();
  const busy = result.rows.some((x) => x.required && x.state === "busy") && !result.rows.some((x) => x.required && x.state === "todo");
  return (
    <button type="button" className={`ready-dot${result.ready ? " ok" : busy ? "" : " todo"}`} onClick={onOpen} title="Ready to record — check setup">
      <i aria-hidden />{result.ready ? "Ready" : readinessLabel(result)}
    </button>
  );
}
