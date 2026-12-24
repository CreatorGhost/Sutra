// A meeting's chat: questions and answers about this meeting, saved with it (the Chat tab), and what
// the user keeps from it — "Add to notes" puts an answer in the meeting's notes ("Added to this
// meeting", shown on the Notes tab, in exports, and given to the AI as part of the meeting's record),
// next to notes the user writes themselves. Answers render as Markdown; a file path an answer names
// opens in Finder when it's in one of the meeting's project folders.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Check, Copy, Loader2, MessageSquareText, NotebookPen, Pencil, Plus, Trash2, X } from "lucide-react";
import { api } from "../../local/sutra";
import type { ChatMessage } from "../../local/repo";
import { desktop } from "../../desktop/bridge";
import { Markdown } from "../Markdown";
import { StreamingAnswer } from "../StreamingAnswer";
import { EngineLine, engineUseSince } from "../engineUse";
import { plainMessage } from "../messages";
import type { EngineUse } from "../../providers/agentProvider";

// Questions still being answered, by meeting. Module state, not component state: leaving the meeting
// (or opening another one) mid-answer must not lose the "Thinking…" or the answer when it lands.
const inflight = new Map<number, string>();
const lastEngine = new Map<number, { answerId: number; use: EngineUse }>();
const lastError = new Map<number, string>();
const CHAT_EVENT = "sutra:meeting-chat";
const changed = (cid: number) => { try { window.dispatchEvent(new CustomEvent(CHAT_EVENT, { detail: { cid } })); } catch { /* non-DOM */ } };

// The answer so far of a question still being answered, by meeting — kept here too, so coming back to the
// meeting mid-answer shows what's been written and keeps growing. "" = nothing yet (or the engine started
// over); no entry = no answer being written. Only the pending answer subscribes, so the meeting page
// isn't re-rendered for every word.
const streamed = new Map<number, string>();
const streamSubs = new Set<() => void>();
const setStreamed = (cid: number, text: string | null) => {
  if (text == null) streamed.delete(cid); else streamed.set(cid, text);
  for (const f of streamSubs) { try { f(); } catch { /* a listener's problem */ } }
};
const subscribeStream = (f: () => void) => { streamSubs.add(f); return () => { streamSubs.delete(f); }; };

/** The answer written so far for the meeting's pending question; null when none is being written. */
export function useStreamedAnswer(cid: number): string | null {
  const get = () => streamed.get(cid) ?? null;
  return useSyncExternalStore(subscribeStream, get, get);
}

/** The meeting's chat, kept in step between the Chat tab, the Notes tab and the Ask bar. */
export function useMeetingChat(cid: number) {
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [pending, setPending] = useState<string | null>(() => inflight.get(cid) ?? null);
  /** Which engine wrote the newest answer (this session), and a failure the chat couldn't save. */
  const [engine, setEngine] = useState<{ answerId: number; use: EngineUse } | null>(() => lastEngine.get(cid) ?? null);
  const [error, setError] = useState<string | null>(() => lastError.get(cid) ?? null);
  const cidRef = useRef(cid);
  cidRef.current = cid;
  const reload = useCallback(async () => {
    const list = await api.meetingChat(cid).catch((e) => { setError(`Couldn't load this meeting's chat — ${plainMessage(e)}`); return [] as ChatMessage[]; });
    if (cidRef.current !== cid) return; // a late load for another meeting never lands here
    setMessages(list);
    // A question that just finished: its saved answer is in this list, so it stops being pending in the
    // same render — the streamed text is swapped for the saved answer without a blank moment.
    if (!inflight.has(cid)) setPending(null);
  }, [cid]);
  useEffect(() => {
    setMessages(null); setPending(inflight.get(cid) ?? null); setEngine(lastEngine.get(cid) ?? null); setError(lastError.get(cid) ?? null);
    void reload();
    const on = (e: Event) => {
      if ((e as CustomEvent).detail?.cid !== cid) return;
      if (inflight.has(cid)) setPending(inflight.get(cid)!); // a finished one is cleared by reload, with its answer
      setEngine(lastEngine.get(cid) ?? null); setError(lastError.get(cid) ?? null);
      void reload();
    };
    window.addEventListener(CHAT_EVENT, on);
    return () => window.removeEventListener(CHAT_EVENT, on);
  }, [cid, reload]);

  const ask = async (question: string) => {
    const id = cid; // the meeting asked about, even if the screen moves on
    if (inflight.has(id)) return;
    inflight.set(id, question); lastError.delete(id); setStreamed(id, ""); changed(id);
    const before = Date.now();
    try {
      const r = await api.chatMeeting(id, question, (text) => { if (inflight.get(id) === question) setStreamed(id, text); });
      const use = r.answer.error ? null : engineUseSince(before);
      if (use) lastEngine.set(id, { answerId: r.answer.id, use }); else lastEngine.delete(id);
    } catch (e) { lastError.set(id, plainMessage(e)); }
    finally { inflight.delete(id); streamed.delete(id); changed(id); } // the shown text stays until the saved answer replaces it
  };
  const act = (fn: () => Promise<unknown>) => async () => {
    try { await fn(); } catch (e) { setError(plainMessage(e)); }
    await reload();
  };
  return {
    cid, messages: messages ?? [], loaded: messages !== null, pending, ask, reload, engine, error,
    pin: (id: number, on: boolean) => act(() => api.setChatPinned(id, on))(),
    edit: (id: number, content: string) => act(() => api.updateChatMessage(id, content))(),
    remove: (id: number) => act(() => api.deleteChatMessage(id))(),
    clear: () => act(() => api.clearMeetingChat(cid))(),
    note: (content: string) => act(() => api.addMeetingNote(cid, content))(),
  };
}
export type MeetingChatState = ReturnType<typeof useMeetingChat>;

/** Show a path an answer mentions ("src/x.ts:29") in Finder, from the meeting's project folders. */
export function pathOpener(folders: string[], toast: (m: string) => void) {
  if (!desktop?.folders || !folders.length) return undefined;
  return async (path: string) => {
    const rel = path.replace(/:\d+(?:-\d+)?$/, "").replace(/^\.\//, "");
    for (const f of folders) if (await desktop!.folders!.reveal(f, rel).catch(() => false)) return;
    toast(`${rel} isn't in this project's folders`);
  };
}

export function ChatThread({ chat, onPath, toast }: { chat: MeetingChatState; onPath?: (p: string) => void; toast: (m: string) => void }) {
  const endRef = useRef<HTMLDivElement | null>(null);
  const turns = chat.messages.filter((m) => m.role !== "note");
  useEffect(() => { endRef.current?.scrollIntoView({ block: "end", behavior: "smooth" }); }, [turns.length, chat.pending]);

  if (!chat.loaded) return <p className="muted"><Loader2 size={14} className="spin" /> Loading the chat…</p>;
  if (!turns.length && !chat.pending) {
    return (
      <div className="chat-empty">
        <span className="hero-mark"><MessageSquareText size={24} /></span>
        <p><b>Ask anything about this meeting</b></p>
        <p className="muted">Answers cite the moment it was said. Keep the useful ones with <b>Add to notes</b>.</p>
        <div className="ask-suggest">
          {["What did I commit to?", "What was decided?", "What's still unresolved?", "Summarise what each person said"].map((q) => (
            <button key={q} className="btn" onClick={() => void chat.ask(q)}>{q}</button>
          ))}
        </div>
      </div>
    );
  }
  const copy = async (text: string) => toast((await api.copyText(text)) ? "Answer copied" : "Couldn't copy");
  return (
    <div className="chat" role="log" aria-live="polite">
      <div className="chat-head">
        <span className="faint">{turns.filter((m) => m.role === "user").length} questions · saved with this meeting</span>
        <button className="link-btn quiet" onClick={() => { if (window.confirm("Clear this meeting's chat? Answers you added to the notes stay.")) void chat.clear(); }}>Clear chat</button>
      </div>
      {turns.map((m) => m.role === "user" ? (
        <div key={m.id} className="chat-q"><div className="bubble">{m.content}</div></div>
      ) : (
        <div key={m.id} className={`chat-a${m.error ? " err" : ""}${m.pinned ? " pinned" : ""}`}>
          {m.error ? <p>{plainMessage(m.content)}</p> : <Markdown text={m.content} onPath={onPath} />}
          {!m.error && chat.engine?.answerId === m.id && <EngineLine use={chat.engine.use} />}
          {!m.error && (
            <div className="chat-actions">
              <button className={`chip-btn${m.pinned ? " on" : ""}`} onClick={() => void chat.pin(m.id, !m.pinned).then(() => toast(m.pinned ? "Removed from the notes" : "Added to the meeting's notes"))}
                title={m.pinned ? "Remove from this meeting's notes" : "Keep this answer in the meeting's notes"}>
                {m.pinned ? <><Check size={13} /> In notes</> : <><NotebookPen size={13} /> Add to notes</>}
              </button>
              <button className="icon-btn ghost sm" aria-label="Copy answer" title="Copy" onClick={() => void copy(m.content)}><Copy size={14} /></button>
              <button className="icon-btn ghost sm" aria-label="Delete answer" title="Delete" onClick={() => void chat.remove(m.id)}><Trash2 size={14} /></button>
            </div>
          )}
        </div>
      ))}
      {chat.pending && (
        <>
          {!(turns.length && turns[turns.length - 1].role === "user" && turns[turns.length - 1].content === chat.pending) && (
            <div className="chat-q"><div className="bubble">{chat.pending}</div></div>
          )}
          <PendingAnswer cid={chat.cid} onPath={onPath} />
        </>
      )}
      {chat.error && <div className="notice err" role="alert"><div className="grow">{chat.error}</div></div>}
      <div ref={endRef} />
    </div>
  );
}

/** The answer to the pending question: "Thinking…" until the engine starts writing, then the text so far
 *  (engines that stream). The last text is held after the run ends, until the saved answer replaces it. */
function PendingAnswer({ cid, onPath }: { cid: number; onPath?: (p: string) => void }) {
  const live = useStreamedAnswer(cid);
  const held = useRef("");
  if (live != null) held.current = live;
  const text = live ?? held.current;
  return (
    <div className="chat-a">
      {text ? <StreamingAnswer text={text} onPath={onPath} /> : <p className="muted"><Loader2 size={14} className="spin" /> Thinking…</p>}
    </div>
  );
}

/** Notes tab: what was added to this meeting — kept answers and the user's own notes. */
export function Additions({ chat, onPath, onOpenChat }: { chat: MeetingChatState; onPath?: (p: string) => void; onOpenChat: () => void }) {
  const added = chat.messages.filter((m) => m.pinned);
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const save = async () => { const v = text.trim(); if (!v) return; await chat.note(v); setText(""); setWriting(false); };

  // Nothing added yet: one quiet line, not a whole section.
  if (!added.length && !writing) {
    return (
      <button className="add-note" onClick={() => setWriting(true)} title="Your notes, or answers pinned from the chat — kept with the notes and used when you ask about this meeting.">
        <Plus size={14} /> Add a note to this meeting
      </button>
    );
  }
  return (
    <section className="sec additions">
      <div className="sec-head">
        <h2>Added to this meeting</h2>
        {!writing && <button className="link-btn quiet head-link" onClick={() => setWriting(true)}><Plus size={14} /> Add a note</button>}
      </div>
      {!added.length && !writing && (
        <p className="lead">Details you add — your own notes, or answers from <button className="link-btn" onClick={onOpenChat}>the chat</button> — are kept here, exported with the notes, and used when you ask about this meeting.</p>
      )}
      {added.map((m) => (
        <div key={m.id} className="addition">
          <div className="addition-head">
            <span className="addition-kind">{m.role === "note" ? "Your note" : m.question ? `Q: ${m.question}` : "From the chat"}</span>
            <button className="icon-btn ghost sm" aria-label="Edit" title="Edit" onClick={() => setEditing({ id: m.id, text: m.content })}><Pencil size={13} /></button>
            <button className="icon-btn ghost sm" aria-label="Remove from notes" title="Remove from notes"
              onClick={() => void (m.role === "note" ? chat.remove(m.id) : chat.pin(m.id, false))}><X size={14} /></button>
          </div>
          {editing?.id === m.id ? (
            <div className="addition-edit">
              <textarea className="field-area" value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} autoFocus />
              <div className="row-actions">
                <button className="btn sm" onClick={() => setEditing(null)}>Cancel</button>
                <button className="btn sm primary" disabled={!editing.text.trim()} onClick={() => void chat.edit(m.id, editing.text.trim()).then(() => setEditing(null))}><Check size={14} /> Save</button>
              </div>
            </div>
          ) : <Markdown text={m.content} onPath={onPath} />}
        </div>
      ))}
      {writing && (
        <div className="addition-edit">
          <textarea className="field-area" value={text} placeholder="A detail, a correction, what happened after… (Markdown works)" aria-label="Your note"
            autoFocus onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save(); }} />
          <div className="row-actions">
            <button className="btn sm" onClick={() => { setWriting(false); setText(""); }}>Cancel</button>
            <button className="btn sm primary" disabled={!text.trim()} onClick={() => void save()}><Check size={14} /> Add to meeting</button>
          </div>
        </div>
      )}
    </section>
  );
}
