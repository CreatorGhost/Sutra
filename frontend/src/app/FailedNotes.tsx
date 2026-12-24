// Meetings whose notes couldn't be written: why, and Retry — one at a time or all at once (Home).
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, ArrowUpRight, Loader2, RotateCcw } from "lucide-react";
import { api } from "../local/sutra";
import { useDataVersion, notifyDataChanged } from "./events";
import { plainMessage, sentence } from "./messages";
import { shortDate } from "./format";

type Failed = Awaited<ReturnType<typeof api.failedConversations>>[number];
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** PURE: one line for what "Retry all" did. */
export function retryAllSummary(r: { attempted: number; recovered: number; failed: number; lastError: string | null }): string {
  if (!r.attempted) return "Nothing to retry.";
  if (!r.failed) return `Notes written for ${plural(r.recovered, "meeting")}.`;
  const head = r.recovered ? `Notes written for ${r.recovered} of ${plural(r.attempted, "meeting")}; ${r.failed} still failed` : `${plural(r.failed, "meeting")} still couldn't be written`;
  return `${head}${r.lastError ? ` — ${sentence(plainMessage(r.lastError))}` : "."}`;
}

/** Why a meeting's notes failed, in plain words. */
export const failReason = (c: { fail_reason?: string | null }) => (c.fail_reason ? sentence(plainMessage(c.fail_reason)) : "The AI engine didn't answer.");

export function FailedNotesPanel() {
  const nav = useNavigate();
  const version = useDataVersion();
  const [rows, setRows] = useState<Failed[]>([]);
  const [busy, setBusy] = useState<number | "all" | null>(null);
  const [summary, setSummary] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    let alive = true;
    api.failedConversations().then((r) => { if (alive) setRows(r); }).catch((e) => console.warn("[sutra] listing failed notes", e));
    return () => { alive = false; };
  }, [version]);

  if (!rows.length && !summary) return null;
  const retryOne = async (id: number) => {
    setBusy(id); setSummary(null);
    try { await api.reprocessConversation(id); setSummary({ ok: true, text: "Notes written." }); }
    catch (e) { setSummary({ ok: false, text: `Still couldn't write those notes — ${sentence(plainMessage(e))}` }); }
    finally { setBusy(null); notifyDataChanged(); }
  };
  const retryAll = async () => {
    setBusy("all"); setSummary(null);
    try { const r = await api.retryAllFailed(); setSummary({ ok: !r.failed, text: retryAllSummary(r) }); }
    catch (e) { setSummary({ ok: false, text: plainMessage(e) }); }
    finally { setBusy(null); notifyDataChanged(); }
  };
  return (
    <section className="home-sec failed-notes" aria-label="Notes that couldn't be written">
      <h2>Notes that couldn't be written{rows.length > 0 && <span className="n">{rows.length}</span>}</h2>
      <div className="home-list">
        {rows.slice(0, 5).map((c) => (
          <div key={c.id} className="home-row">
            <AlertTriangle size={15} style={{ color: "var(--warn)", flex: "0 0 auto" }} aria-hidden />
            <span className="grow">
              <span className="t">{c.title || "Untitled meeting"} <span className="faint">· {shortDate(c.started_at ?? c.created_at)}</span></span>
              <span className="d">{failReason(c)}{c.fail_count > 1 ? ` Tried ${c.fail_count} times.` : ""}</span>
            </span>
            <button className="icon-btn ghost sm" aria-label="Retry these notes" title="Retry" disabled={busy != null} onClick={() => void retryOne(c.id)}>
              {busy === c.id ? <Loader2 size={14} className="spin" /> : <RotateCcw size={14} />}
            </button>
            <button className="home-link" onClick={() => nav(`/m/${c.id}`)} aria-label="Open the meeting" title="Open the meeting"><ArrowUpRight size={15} /></button>
          </div>
        ))}
        <div className="home-row pending-foot" aria-live="polite">
          <span className={`grow ${summary && !summary.ok ? "" : "faint"}`}>
            {summary ? summary.text : rows.length > 5 ? `…and ${rows.length - 5} more. The transcripts are safe.` : "The transcripts are safe. Check your AI engine, then retry."}
          </span>
          {rows.length > 0 && (
            <button className="btn sm" disabled={busy != null} onClick={() => void retryAll()}>
              {busy === "all" ? <Loader2 size={13} className="spin" /> : <RotateCcw size={13} />} {busy === "all" ? "Retrying…" : "Retry all failed"}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
