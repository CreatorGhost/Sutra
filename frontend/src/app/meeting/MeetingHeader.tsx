// Pieces of the meeting header: who was there, how much of the recording has no text yet (with Retry),
// and the talk-time bar above the transcript (click a speaker to show only their lines).
import { useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Loader2, RotateCcw, Users, X } from "lucide-react";
import { retryPending } from "../../capture/pendingAudio";
import { notifyDataChanged } from "../events";
import { plainMessage } from "../messages";
import { Avatar } from "../ui/kit";
import { partsText, type PartsSummary, type SpeakerStat } from "./model";

/** The people in the meeting: avatars + names, each opening their page. */
export function PeopleChips({ people, max = 4 }: { people: { id: number; canonical_name: string; is_me?: number | boolean }[]; max?: number }) {
  if (!people.length) return null;
  const shown = people.slice(0, max);
  const more = people.length - shown.length;
  return (
    <span className="people-chips" aria-label={`${people.length} ${people.length === 1 ? "person" : "people"}`}>
      <Users size={13} className="faint" aria-hidden />
      {shown.map((p) => (
        <Link key={p.id} to={`/people/${p.id}`} className="kchip btn-like person-chip" title={`${p.canonical_name}${p.is_me ? " (you)" : ""}`}>
          <Avatar name={p.canonical_name} colorKey={p.id} size={16} me={!!p.is_me} />{p.canonical_name}
        </Link>
      ))}
      {more > 0 && <span className="kchip">+{more}</span>}
    </span>
  );
}

/** "2 of 14 parts couldn't be transcribed — Retry": one chip in the header on both tabs. */
export function PartsChip({ summary, sessionId, onOpen }: { summary: PartsSummary; sessionId: number; onOpen: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const retry = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await retryPending(sessionId);
      setMsg(r.failed ? `${r.failed} still couldn't be transcribed` : r.transcribed ? "Transcribed" : null);
      if (r.sessions.length) notifyDataChanged();
    } catch (e) { setMsg(plainMessage(e)); }
    finally { setBusy(false); }
  };
  return (
    <span className={`parts-chip${summary.failed ? " failed" : ""}`} role="status">
      <button type="button" className="parts-chip-main" onClick={onOpen} title="Show where in the transcript">
        <AlertTriangle size={13} aria-hidden />{msg ?? partsText(summary)}
      </button>
      <button type="button" className="parts-chip-retry" onClick={() => void retry()} disabled={busy}>
        {busy ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />} {busy ? "Retrying…" : "Retry"}
      </button>
    </span>
  );
}

/** Who talked how much; a speaker filters the transcript to their lines. */
export function SpeakerBar({ stats, filter, onFilter }: { stats: SpeakerStat[]; filter: string | null; onFilter: (key: string | null) => void }) {
  if (stats.length < 1) return null;
  return (
    <div className="speaker-bar" role="group" aria-label="Speakers — choose one to show only their lines">
      {stats.map((s) => {
        const on = filter === s.key;
        return (
          <button key={s.key} type="button" className={`speaker-stat${on ? " on" : ""}${filter && !on ? " dim" : ""}`} aria-pressed={on}
            onClick={() => onFilter(on ? null : s.key)} title={on ? "Show everyone" : `Show only ${s.name}`}>
            <Avatar name={s.name} colorKey={s.personId ?? s.key} size={22} me={s.me} />
            <span className="speaker-stat-text">
              <span className="speaker-stat-name">{s.name}</span>
              <span className="speaker-stat-pct">{s.pct}% · {s.turns} {s.turns === 1 ? "turn" : "turns"}</span>
            </span>
            <span className="speaker-stat-bar" aria-hidden><i style={{ transform: `scaleX(${s.pct / 100})` }} /></span>
          </button>
        );
      })}
      {filter && <button type="button" className="link-btn quiet speaker-clear" onClick={() => onFilter(null)}><X size={12} /> Everyone</button>}
    </div>
  );
}
