// The Live assist rail beside the live transcript: "Asked to you" cards on top (newest first, at most three
// open, announced politely to screen readers), the chat about the meeting so far below. On a narrow window
// or a phone it's a bottom sheet with two tabs, Asked · Chat.
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, ChevronDown, ChevronUp, Loader2, Sparkles } from "lucide-react";
import { CHAT_PRESETS } from "../../local/liveAssistPrompts";
import type { AskedCard as Card, LiveAssistSnapshot } from "../../local/liveAssist";
import { api } from "../../local/sutra";
import { Markdown } from "../Markdown";
import { StreamingAnswer } from "../StreamingAnswer";
import { AskedCard } from "./AskedCard";
import { dismissCard, liveAssist, takeFocusCard, type Availability } from "./runtime";

/** At most this many cards are shown open; older ones collapse to their question. */
export const OPEN_CARDS = 3;

export interface ChatSeed { n: number; text?: string; quote?: string }

const offset = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); const m = Math.floor(s / 60), x = s % 60; return `${m}:${String(x).padStart(2, "0")}`; };

export function AssistRail({ snap, on, availability, startedAt, seed, onTurnOn, onCopied }: {
  snap: LiveAssistSnapshot; on: boolean; availability: Availability; startedAt: number | null;
  seed: ChatSeed | null; onTurnOn: () => void; onCopied: (msg: string) => void;
}) {
  const [tab, setTab] = useState<"asked" | "chat">("asked");
  const [sheetOpen, setSheetOpen] = useState(true);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState<string | null>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const cards = snap.cards.filter((c) => !c.dismissed);
  const [chatSeed, setChatSeed] = useState<ChatSeed | null>(null);

  // A line's "Ask about this" (or a card's "Ask follow-up"): to the chat.
  useEffect(() => { if (seed) { setChatSeed(seed); setTab("chat"); setSheetOpen(true); } }, [seed]);
  // A new card: the Asked tab, open.
  const newest = cards[0]?.key;
  useEffect(() => { if (newest) { setTab("asked"); setSheetOpen(true); } }, [newest]);

  // Sutra came forward from the pill: show the card it showed.
  useEffect(() => {
    const bring = () => {
      const k = takeFocusCard();
      if (!k) return;
      setTab("asked"); setSheetOpen(true); setFocus(k);
      setExpanded((s) => new Set(s).add(k));
      requestAnimationFrame(() => { const el = cardRefs.current.get(k); el?.scrollIntoView({ block: "nearest" }); el?.focus(); });
      setTimeout(() => setFocus((f) => (f === k ? null : f)), 4000);
    };
    bring();
    window.addEventListener("focus", bring);
    document.addEventListener("visibilitychange", bring);
    return () => { window.removeEventListener("focus", bring); document.removeEventListener("visibilitychange", bring); };
  }, []);

  const copy = async (c: Card) => { await api.copyText(c.answer); onCopied("Answer copied"); };
  const followUp = (c: Card) => { setChatSeed({ n: Date.now(), quote: `Asked: ${c.question} — suggested: ${c.answer}` }); setTab("chat"); };

  const openCount = (i: number, key: string) => i < OPEN_CARDS || expanded.has(key);
  const thinking = snap.thinking.asked;
  return (
    <aside className={`la-rail${sheetOpen ? "" : " closed"}`} data-tab={tab} aria-label="Live assist">
      <div className="la-tabs" role="tablist" aria-label="Live assist">
        <button role="tab" aria-selected={tab === "asked"} onClick={() => { setTab("asked"); setSheetOpen(tab !== "asked" || !sheetOpen); }}>
          Asked {cards.length > 0 && <span className="count">{cards.length}</span>}
        </button>
        <button role="tab" aria-selected={tab === "chat"} onClick={() => { setTab("chat"); setSheetOpen(tab !== "chat" || !sheetOpen); }}>Chat</button>
        <button aria-label={sheetOpen ? "Hide Live assist" : "Show Live assist"} style={{ flex: "0 0 36px" }} onClick={() => setSheetOpen((o) => !o)}>
          {sheetOpen ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
        </button>
      </div>
      <div className="la-rail-head"><Sparkles size={13} aria-hidden /> LIVE ASSIST<span className="grow" />{(snap.thinking.asked || snap.thinking.translate) && on && <Loader2 size={13} className="spin" aria-label="Working" />}</div>
      {!on ? (
        <div className="la-section">
          <div className="la-intro">
            <h3>Help while you're in the meeting</h3>
            <ul>
              <li>Notices when someone asks <b>you</b> something and suggests an answer from your past meetings.</li>
              <li>Answers questions about the meeting so far: "Catch me up", "What's been decided?"</li>
              <li>Translates as people speak.</li>
            </ul>
            {availability.state === "none" ? (
              <p className="faint">Connect an AI engine first: <button className="la-link" onClick={() => window.dispatchEvent(new CustomEvent("sutra:open-settings", { detail: "intelligence" }))}>Settings → Intelligence</button></p>
            ) : (
              <button className="btn sm" onClick={onTurnOn}><Sparkles size={13} /> Turn on Live assist</button>
            )}
          </div>
        </div>
      ) : (
        <div className="la-section">
          {snap.paused && <p className="la-paused" role="status">{snap.paused.notice}</p>}
          <div className="la-asked" aria-live="polite" aria-relevant="additions" aria-label="Asked to you">
            {cards.map((c, i) => (
              <AskedCard key={c.key} ref={(el) => { if (el) cardRefs.current.set(c.key, el); else cardRefs.current.delete(c.key); }}
                card={{ ...c, when: startedAt ? offset(c.atMs - startedAt) : null }}
                collapsed={!openCount(i, c.key)} focus={focus === c.key}
                onExpand={() => setExpanded((s) => new Set(s).add(c.key))}
                onCopy={() => void copy(c)} onFollowUp={() => followUp(c)} onDismiss={() => void dismissCard(c)} />
            ))}
          </div>
          {!cards.length && (
            <p className="la-quiet">{thinking ? <><Loader2 size={13} className="spin" aria-hidden /> Checking a question…</> : "Questions asked to you will show up here."}</p>
          )}
          <LiveChat snap={snap} seed={chatSeed} only={false} />
        </div>
      )}
    </aside>
  );
}

function LiveChat({ snap, seed, only }: { snap: LiveAssistSnapshot; seed: ChatSeed | null; only: boolean }) {
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<string | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  const log = useRef<HTMLDivElement | null>(null);
  const busy = snap.thinking.chat;
  useEffect(() => {
    if (!seed) return;
    setQuote(seed.quote ?? null);
    if (seed.text) setText(seed.text);
    requestAnimationFrame(() => input.current?.focus());
  }, [seed]);
  // A new message scrolls to it; an answer growing below follows only while the reader is at the bottom
  // (StreamingAnswer).
  useEffect(() => { const el = log.current; if (el) el.scrollTop = el.scrollHeight; }, [snap.chat.length]);
  const send = (preset?: string) => {
    const q = text.trim();
    if (!preset && !q) return;
    void liveAssist.ask(preset ? "" : q, { preset, quote: preset ? undefined : quote ?? undefined });
    setText(""); setQuote(null);
  };
  const msgs = useMemo(() => snap.chat, [snap.chat]);
  return (
    <div className={`la-chat${only ? " only" : ""}`}>
      <div className="la-log" ref={log} aria-live="polite" aria-label="Chat about this meeting">
        {msgs.map((m) => m.role === "user" ? (
          <div key={m.id} className="la-msg user">{m.quote && <span className="quote">{m.quote}</span>}{m.text}</div>
        ) : (
          <div key={m.id} className={`la-msg assistant${m.error ? " error" : ""}`}>
            {m.pending ? (m.text ? <StreamingAnswer text={m.text} /> : <span className="la-thinking" aria-label="Thinking"><i /><i /><i /></span>) : <Markdown text={m.text} className="md" />}
            {!m.pending && !m.error && m.engine && <span className="by">Answered by {m.engine}</span>}
          </div>
        ))}
      </div>
      <div className="la-chips" role="group" aria-label="Suggestions">
        {CHAT_PRESETS.map((p) => <button key={p.id} onClick={() => send(p.id)} disabled={busy}>{p.label}</button>)}
      </div>
      {quote && <p className="la-quiet" style={{ padding: "0 14px" }}>About: “{quote.length > 90 ? `${quote.slice(0, 89)}…` : quote}” <button className="la-chip" style={{ height: 22 }} onClick={() => setQuote(null)}>Clear</button></p>}
      <form className="la-input" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <input ref={input} value={text} onChange={(e) => setText(e.target.value)} placeholder="Ask about this meeting so far…" aria-label="Ask about this meeting so far" />
        <button className="send" type="submit" disabled={!text.trim() || busy} aria-label="Ask"><ArrowUp size={15} /></button>
      </form>
    </div>
  );
}
