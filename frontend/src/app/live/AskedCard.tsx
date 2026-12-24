// One "Asked to you" card: the question as it was asked (speaker, time), the suggested answer in larger
// text, key points, sources, and Copy · Ask follow-up · Dismiss. Used live (the rail) and after the
// meeting (LiveQuestionsSection).
import { forwardRef } from "react";
import { useNavigate } from "react-router-dom";
import { Copy, FileText, MessageSquareText, X } from "lucide-react";
import type { AskedSource } from "../../local/liveAssistPrompts";

export interface CardView {
  key: string;
  question: string;
  quote?: string;
  answer: string;
  points: string[];
  sources: AskedSource[];
  speaker?: string | null;
  /** "12:04" into the meeting, or a clock time. */
  when?: string | null;
  engine?: string | null;
  dismissed?: boolean;
}

export const AskedCard = forwardRef<HTMLElement, {
  card: CardView; collapsed?: boolean; focus?: boolean; onExpand?: () => void;
  onCopy?: () => void; onFollowUp?: () => void; onDismiss?: () => void;
}>(function AskedCard({ card, collapsed, focus, onExpand, onCopy, onFollowUp, onDismiss }, ref) {
  const nav = useNavigate();
  const head = (
    <div className="la-card-q">
      <q>{card.question}</q>
      <span className="la-card-meta">{[card.speaker, card.when].filter(Boolean).join(" · ")}</span>
    </div>
  );
  if (collapsed) {
    return (
      <article ref={ref} className="la-card collapsed" tabIndex={0} role="button" aria-label={`Asked: ${card.question}. Show the answer`}
        onClick={onExpand} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onExpand?.(); } }}>
        {head}
      </article>
    );
  }
  return (
    <article ref={ref} className={`la-card${focus ? " focus" : ""}${card.dismissed ? " dismissed" : ""}`} tabIndex={-1} aria-label={`Asked to you: ${card.question}`}>
      {head}
      <p className="la-card-a">{card.answer}</p>
      {card.points.length > 0 && <ul>{card.points.map((p, i) => <li key={i}>{p}</li>)}</ul>}
      {card.sources.length > 0 && (
        <div className="la-srcs" aria-label="Sources">
          {card.sources.map((s, i) => s.conversationId != null ? (
            <button key={i} className="la-src-chip" title={s.quote || s.title} onClick={() => nav(`/m/${s.conversationId}`)}>
              <FileText size={12} aria-hidden /><span>{s.title}</span>
            </button>
          ) : (
            <span key={i} className="la-src-chip" title={s.quote || s.title}><FileText size={12} aria-hidden /><span>{s.title}</span></span>
          ))}
        </div>
      )}
      {(onCopy || onFollowUp || onDismiss) && (
        <div className="la-card-actions">
          {onCopy && <button onClick={onCopy}><Copy size={13} aria-hidden /> Copy</button>}
          {onFollowUp && <button onClick={onFollowUp}><MessageSquareText size={13} aria-hidden /> Ask follow-up</button>}
          <span className="grow" />
          {card.engine && <span className="by">{card.engine}</span>}
          {onDismiss && <button onClick={onDismiss} aria-label="Dismiss"><X size={13} aria-hidden /> Dismiss</button>}
        </div>
      )}
    </article>
  );
});
