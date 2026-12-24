// "Questions you were asked": the Live assist cards shown during a meeting, on the meeting's page afterwards.
// Renders nothing when there were none. Mount with <LiveQuestionsSection conversationId={cid} />.
import { useEffect, useState } from "react";
import { MessageSquareText } from "lucide-react";
import { api } from "../../local/sutra";
import type { LiveQuestion } from "../../local/liveAssistRepo";
import { useDataVersion } from "../events";
import { AskedCard } from "./AskedCard";
import "./live.css";

const SHOWN = 4;

export function LiveQuestionsSection({ conversationId, startedAt }: { conversationId: number; startedAt?: string | null }) {
  const v = useDataVersion();
  const [rows, setRows] = useState<LiveQuestion[]>([]);
  const [all, setAll] = useState(false);
  useEffect(() => {
    let alive = true;
    api.liveQuestions(conversationId).then((r) => { if (alive) setRows(r); }).catch(() => { if (alive) setRows([]); });
    return () => { alive = false; };
  }, [conversationId, v]);
  if (!rows.length) return null;
  const start = startedAt ? Date.parse(String(startedAt).includes("T") ? String(startedAt) : String(startedAt).replace(" ", "T") + "Z") : NaN;
  const when = (ms: number) => {
    if (Number.isFinite(start) && ms >= start) { const s = Math.floor((ms - start) / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; }
    return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  };
  const list = all ? rows : rows.slice(0, SHOWN);
  const copy = (r: LiveQuestion) => void api.copyText(r.answer);
  return (
    <section className="lq" aria-labelledby="lq-title">
      <h3 id="lq-title"><MessageSquareText size={14} aria-hidden /> Questions you were asked</h3>
      <div className="lq-list">
        {list.map((r) => (
          <AskedCard key={r.id} card={{ key: String(r.id), question: r.question, answer: r.answer, points: r.points, sources: r.sources, speaker: r.speaker, when: when(r.at_ms), dismissed: r.dismissed }}
            onCopy={() => copy(r)} />
        ))}
      </div>
      {rows.length > SHOWN && <button className="more" onClick={() => setAll((x) => !x)}>{all ? "Show fewer" : `Show all ${rows.length}`}</button>}
    </section>
  );
}
