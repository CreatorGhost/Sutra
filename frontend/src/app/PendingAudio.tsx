// Audio waiting to be transcribed (desktop): gap markers in a transcript, a meeting's "N parts still
// waiting — Retry / Discard" bar, and the list of everything still waiting across meetings (Home and
// Settings → Advanced). Kept in sync with PENDING_AUDIO_EVENT.
import { useCallback, useEffect, useMemo, useState } from "react";
import { AudioLines, Loader2, RotateCcw, Trash2 } from "lucide-react";
import { desktop } from "../desktop/bridge";
import { PENDING_AUDIO_EVENT, discardPending, listPending, retryPending, type PendingPart } from "../capture/pendingAudio";
import { audioLength, gapRange } from "./gaps";
import { plainMessage } from "./messages";
import { notifyDataChanged } from "./events";
import { shortDate } from "./format";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Pending parts (of one meeting, or all), refreshed whenever the spool changes. null until read. */
export function usePendingAudio(sessionId?: number | null): { parts: PendingPart[] | null; reload: () => Promise<void> } {
  const [parts, setParts] = useState<PendingPart[] | null>(null);
  const enabled = !!desktop?.spool && sessionId !== null;
  const reload = useCallback(async () => {
    if (!enabled) { setParts([]); return; }
    try { setParts(await listPending(sessionId ?? undefined)); }
    catch (e) { console.warn("[sutra] reading pending audio failed", e); setParts([]); }
  }, [enabled, sessionId]);
  useEffect(() => {
    void reload();
    if (!enabled) return;
    const on = () => void reload();
    window.addEventListener(PENDING_AUDIO_EVENT, on);
    return () => window.removeEventListener(PENDING_AUDIO_EVENT, on);
  }, [reload, enabled]);
  return { parts, reload };
}

/** Why a part has no text yet, in plain words. */
export function gapReason(part: { failed: boolean; reason: string | null }): string {
  if (!part.failed) return "waiting to be transcribed";
  return part.reason ? `couldn't be transcribed: ${plainMessage(part.reason).replace(/\.$/, "")}` : "couldn't be transcribed";
}

/** A hole in a transcript. */
export function GapMarker({ startMs, durationMs, meetingStartMs, reason, live }: {
  startMs: number; durationMs: number; meetingStartMs?: number | null; reason: string; live?: boolean;
}) {
  return (
    <div className="gap-marker" role="note">
      <span className="gap-line" aria-hidden />
      <span className="gap-text">
        <AudioLines size={13} aria-hidden /> No text for {gapRange(startMs, durationMs, meetingStartMs)} — {reason}
        {live && desktop?.spool ? ". It's kept on this computer and tried again after the meeting." : null}
      </span>
      <span className="gap-line" aria-hidden />
    </div>
  );
}

/** Retry / discard pending parts, with a short result line. */
function useRetry(onDone?: () => void) {
  const [busy, setBusy] = useState<null | "retry" | "discard">(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const retry = async (sessionId?: number) => {
    setBusy("retry"); setResult(null);
    try {
      const r = await retryPending(sessionId);
      if (r.failed > 0) setResult({ ok: false, text: `${plural(r.failed, "part")} still couldn't be transcribed${r.transcribed ? ` (${r.transcribed} did)` : ""}. They're kept — try again later.` });
      else setResult({ ok: true, text: r.transcribed ? `Transcribed ${plural(r.transcribed, "part")}${r.sessions.length ? " and updated the notes" : ""}.` : "Nothing left to transcribe." });
      if (r.sessions.length) notifyDataChanged();
    } catch (e) {
      setResult({ ok: false, text: plainMessage(e) });
    } finally { setBusy(null); onDone?.(); }
  };
  const discard = async (ids: string[]) => {
    if (!ids.length) return;
    if (!window.confirm(`Delete ${plural(ids.length, "part")} of audio for good? Their words stay missing from the transcript.`)) return;
    setBusy("discard"); setResult(null);
    try { await discardPending(ids); setResult({ ok: true, text: `Deleted ${plural(ids.length, "part")}.` }); }
    catch (e) { setResult({ ok: false, text: plainMessage(e) }); }
    finally { setBusy(null); onDone?.(); }
  };
  return { busy, result, retry, discard };
}

/** A meeting's pending parts: one line, Retry and Discard. Nothing when there are none. */
export function PendingAudioBar({ sessionId, parts }: { sessionId: number; parts: PendingPart[] }) {
  const { busy, result, retry, discard } = useRetry();
  if (!parts.length && !result) return null;
  const failed = parts.filter((p) => p.failed);
  const ms = parts.reduce((a, p) => a + p.durationMs, 0);
  return (
    <div className={`notice${failed.length ? " err" : ""}`} role="status">
      <AudioLines size={16} style={{ marginTop: 2 }} aria-hidden />
      <div className="grow">
        {parts.length > 0 && (
          <div style={{ fontWeight: 600 }}>
            {failed.length ? `${plural(parts.length, "part")} of this meeting couldn't be transcribed yet` : `${plural(parts.length, "part")} of this meeting ${parts.length === 1 ? "is" : "are"} waiting to be transcribed`}
            {ms > 0 ? ` (about ${audioLength(ms)} of audio)` : ""}
          </div>
        )}
        <div className="muted">
          {result ? result.text : "The audio is kept encrypted on this computer until it's transcribed, then deleted. The gaps are marked in the transcript."}
        </div>
      </div>
      {parts.length > 0 && (
        <div className="actions">
          <button className="btn sm" onClick={() => void discard(parts.map((p) => p.id))} disabled={!!busy} title="Delete this audio for good">
            {busy === "discard" ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />} Discard
          </button>
          <button className="btn sm" onClick={() => void retry(sessionId)} disabled={!!busy}>
            {busy === "retry" ? <Loader2 size={13} className="spin" /> : <RotateCcw size={13} />} {busy === "retry" ? "Transcribing…" : "Retry"}
          </button>
        </div>
      )}
    </div>
  );
}

/** Everything still waiting to be transcribed, by recording. Hidden when there's nothing (and off desktop). */
export function PendingAudioPanel({ title = "Waiting to be transcribed", onOpenSession }: { title?: string; onOpenSession?: (sessionId: number) => void }) {
  const { parts } = usePendingAudio();
  const { busy, result, retry, discard } = useRetry();
  const bySession = useMemo(() => {
    const m = new Map<number, PendingPart[]>();
    for (const p of parts ?? []) m.set(p.sessionId, [...(m.get(p.sessionId) ?? []), p]);
    return [...m.entries()].map(([sid, ps]) => ({ sid, parts: ps, startMs: Math.min(...ps.map((p) => p.startMs)), ms: ps.reduce((a, p) => a + p.durationMs, 0), failed: ps.filter((p) => p.failed).length }));
  }, [parts]);
  if (!desktop?.spool || (!bySession.length && !result)) return null;
  const all = (parts ?? []).map((p) => p.id);
  return (
    <section className="home-sec pending-audio" aria-label={title}>
      <h2>{title}{bySession.length > 0 && <span className="n">{all.length}</span>}</h2>
      <div className="home-list">
        {bySession.map((s) => (
          <div key={s.sid} className="home-row">
            <AudioLines size={15} className="faint" aria-hidden />
            <span className="grow">
              <span className="t">Recording from {shortDate(new Date(s.startMs).toISOString())}</span>
              <span className="d">
                {plural(s.parts.length, "part")} · about {audioLength(s.ms)}
                {s.failed ? ` · ${gapReason(s.parts.find((p) => p.failed)!)}` : " · waiting"}
              </span>
            </span>
            {onOpenSession && <button className="btn sm" onClick={() => onOpenSession(s.sid)}>Open</button>}
            <button className="icon-btn ghost sm" aria-label="Retry this recording" title="Retry" disabled={!!busy} onClick={() => void retry(s.sid)}><RotateCcw size={14} /></button>
            <button className="icon-btn ghost sm danger" aria-label="Discard this recording's waiting audio" title="Discard" disabled={!!busy} onClick={() => void discard(s.parts.map((p) => p.id))}><Trash2 size={14} /></button>
          </div>
        ))}
        <div className="home-row pending-foot">
          <span className="grow faint">{result ? result.text : "Kept encrypted on this computer only until it's transcribed, then deleted."}</span>
          {all.length > 0 && (
            <>
              <button className="btn sm" disabled={!!busy} onClick={() => void discard(all)}>{busy === "discard" ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />} Discard all</button>
              <button className="btn sm" disabled={!!busy} onClick={() => void retry()}>{busy === "retry" ? <Loader2 size={13} className="spin" /> : <RotateCcw size={13} />} {busy === "retry" ? "Transcribing…" : "Retry all"}</button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
