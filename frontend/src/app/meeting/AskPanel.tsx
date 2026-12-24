// "Ask about this meeting": the meeting's saved chat, with starter questions when it's empty, the
// composer, and a way out to Ask across every meeting. The right rail on a wide screen; a bottom sheet
// on a phone (MeetingView decides which).
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, ArrowUp, Loader2, Maximize2, Minimize2, Sparkles } from "lucide-react";
import { EnginePicker } from "../EnginePicker";
import { ChatThread, type MeetingChatState } from "./MeetingChat";

export const MEETING_SUGGESTIONS = ["What did we decide?", "What do I owe whom?", "Summarise it for someone who missed it", "What's still unresolved?"];

export function AskPanel({ cid, chat, onPath, toast, autoFocus, heading = true, full = false, onToggleFull }: {
  cid: number; chat: MeetingChatState; onPath?: (p: string) => void; toast: (m: string) => void; autoFocus?: boolean; heading?: boolean;
  /** The chat fills the page (the notes are hidden until it's toggled back). */
  full?: boolean; onToggleFull?: () => void;
}) {
  const nav = useNavigate();
  const [q, setQ] = useState("");
  const input = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => { setQ(""); }, [cid]);
  useEffect(() => { if (autoFocus) input.current?.focus(); }, [autoFocus]);
  const busy = !!chat.pending;
  const asked = chat.messages.some((m) => m.role === "user") || busy;
  const ask = (text = q) => {
    const question = text.trim();
    if (!question || busy) return;
    setQ("");
    void chat.ask(question);
  };

  return (
    <div className="ask-panel">
      {heading && (
        <div className="ask-panel-head">
          <span className="ask-panel-title"><Sparkles size={14} aria-hidden /> Ask about this meeting</span>
          {onToggleFull && (
            <button type="button" className="icon-btn ghost sm ask-expand" onClick={onToggleFull}
              aria-label={full ? "Show the notes again" : "Expand the chat"} title={full ? "Show the notes again" : "Expand the chat"}>
              {full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          )}
        </div>
      )}
      <div className="ask-panel-body">
        {!chat.loaded ? (
          <p className="muted ask-panel-loading"><Loader2 size={14} className="spin" /> Loading…</p>
        ) : asked ? (
          <ChatThread chat={chat} onPath={onPath} toast={toast} />
        ) : (
          <div className="ask-panel-empty">
            <p className="muted">Answers come from this meeting's transcript and cite the moment it was said.</p>
            <div className="ask-chips" role="list">
              {MEETING_SUGGESTIONS.map((s) => (
                <button key={s} type="button" role="listitem" className="ask-chip" onClick={() => ask(s)}>{s}</button>
              ))}
            </div>
          </div>
        )}
      </div>
      <form className="ask-composer" onSubmit={(e) => { e.preventDefault(); ask(); }}>
        <textarea ref={input} rows={1} value={q} placeholder={busy ? "Thinking…" : "Ask a question…"} aria-label="Ask about this meeting"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(); } }} />
        <div className="ask-composer-row">
          <EnginePicker />
          <button className="ask-send" aria-label="Ask" disabled={!q.trim() || busy}>{busy ? <Loader2 size={15} className="spin" /> : <ArrowUp size={15} strokeWidth={2.4} />}</button>
        </div>
      </form>
      <button type="button" className="ask-panel-all" onClick={() => nav(q.trim() ? `/ask?q=${encodeURIComponent(q.trim())}` : "/ask")}>
        Ask across all meetings <ArrowRight size={13} aria-hidden />
      </button>
    </div>
  );
}
