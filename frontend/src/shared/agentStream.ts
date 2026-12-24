// Streaming an engine's answer while it writes it — the PURE half. Each CLI that can print its reply as it
// goes gets a line parser here that turns its output into "the reply so far" (the raw text: JSON for a
// chat, which partialJson.ts's streamedAnswer turns into the human answer). The Electron main process feeds
// these from the CLI's stdout (electron/engines.ts) and relays the text to the window over
// `sutra:ai:delta` (throttleLatest); the preload routes it to the call that asked (deltaRouter).
//
// Event shapes below were recorded on this Mac in December 2026 with the prompt "Reply with the words one
// two three four five" (Claude Code 2.1.347, Command Code 1.96.2, Antigravity 1.5.28, Codex 0.175.0), or
// read from the installed CLI's own source where it wasn't signed in (Gemini CLI 0.46.0, OpenCode 1.19.0).
//   • Codex: `codex exec --json` only prints whole items ({"type":"item.completed","item":{"type":
//     "agent_message","text":"{\"answer\":…}"}}), no deltas — so it isn't streamed; its answer arrives at
//     the end, as before.
import type { AgentId } from "./agentProtocol";

/** Turns one CLI's output lines into the reply so far. `line` returns the new text when it changed. */
export interface StreamParser { line(line: string): string | null }

const parse = (line: string): any => {
  const t = line.trim();
  if (!t.startsWith("{")) return null;
  try { return JSON.parse(t); } catch { return null; }
};

/** Reports only real changes, and never goes back to empty on its own (a later step without text keeps
 *  what was shown; a retry resets explicitly). */
function reporter() {
  let last = "";
  return (text: string): string | null => {
    if (!text || text === last) return null;
    last = text;
    return text;
  };
}

/** Claude Code, `-p --output-format stream-json --verbose --include-partial-messages`:
 *    {"type":"stream_event","event":{"type":"message_start","message":{…}}}
 *    {"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}
 *    {"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"one two three four five"}}}
 *  With --json-schema the answer is the input of a `StructuredOutput` tool call, streamed as partial JSON:
 *    {"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_…","name":"StructuredOutput","input":{}}}}
 *    {"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"answer\": \"one"}}}
 *    {"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":" two three four five"}}}
 *  then whole `assistant`/`user` messages, and last the same envelope `--output-format json` prints:
 *    {"type":"result","subtype":"success","is_error":false,"result":"…","structured_output":{…},…}
 *  `nativeSchema`: only the StructuredOutput JSON counts (text around tool calls isn't the answer). */
export function claudeStream(o: { nativeSchema: boolean }): StreamParser {
  let blocks = new Map<number, { kind: "text" | "json" | "other"; text: string }>();
  const report = reporter();
  return {
    line(l) {
      const j = parse(l);
      const ev = j?.type === "stream_event" ? j.event : null;
      if (!ev) return null;
      if (ev.type === "message_start") { blocks = new Map(); return null; }
      if (ev.type === "content_block_start") {
        const b = ev.content_block;
        const kind = b?.type === "text" ? "text" : b?.type === "tool_use" && b.name === "StructuredOutput" ? "json" : "other";
        blocks.set(Number(ev.index), { kind, text: kind === "text" ? String(b.text ?? "") : "" });
        return null;
      }
      if (ev.type !== "content_block_delta") return null;
      const b = blocks.get(Number(ev.index));
      if (!b) return null;
      if (b.kind === "text" && ev.delta?.type === "text_delta") b.text += String(ev.delta.text ?? "");
      else if (b.kind === "json" && ev.delta?.type === "input_json_delta") b.text += String(ev.delta.partial_json ?? "");
      else return null;
      const want = o.nativeSchema ? "json" : "text";
      return report([...blocks.values()].filter((x) => x.kind === want).map((x) => x.text).join(""));
    },
  };
}

/** The final envelope in Claude Code's stream-json output (its last `"type":"result"` line), or null when
 *  the output isn't stream-json. */
export function claudeStreamResult(out: string): any | null {
  const lines = String(out ?? "").split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
  if (lines.length < 2) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const j = parse(lines[i]);
    if (j?.type === "result") return j;
  }
  return null;
}

/** Command Code, `-p --output-format json` (NDJSON events, then one result line):
 *    {"type":"event","event":{"type":"message_start"}}
 *    {"type":"event","event":{"type":"text_delta","delta":"one"}}
 *    {"type":"event","event":{"type":"message_update","content":[{"type":"text","text":"one"}]}}
 *    {"type":"event","event":{"type":"text_delta","delta":" two"}}
 *    {"type":"event","event":{"type":"message_update","content":[{"type":"text","text":"one two"}]}}
 *    …
 *    {"type":"event","event":{"type":"message_end","content":[{"type":"text","text":"one two three four five"}]}}
 *    {"type":"result","subtype":"success",…,"finalText":"one two three four five"}
 *  The current message's text: deltas appended, each message_update's full text taking precedence. */
export function commandCodeStream(): StreamParser {
  let text = "";
  const report = reporter();
  const joined = (content: unknown) => Array.isArray(content) ? content.filter((c: any) => c?.type === "text").map((c: any) => String(c.text ?? "")).join("") : null;
  return {
    line(l) {
      const ev = parse(l)?.event;
      if (!ev || typeof ev.type !== "string") return null;
      if (ev.type === "message_start") { text = ""; return null; }
      if (ev.type === "text_delta") text += String(ev.delta ?? "");
      else if (ev.type === "message_update" || ev.type === "message_end") { const t = joined(ev.content); if (t == null) return null; text = t; }
      else return null;
      return report(text);
    },
  };
}

/** Antigravity, `--output-format stream-json` (already how Sutra runs it). Each reply step's text arrives
 *  as incremental `text_delta`s, keyed by `step_index`; the DONE event carries the last piece:
 *    {"event":"step_update","step_update":{"conversation_id":"…","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"one two thre"}}
 *    {"event":"step_update","step_update":{…,"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"e four five"}}
 *    {"event":"step_update","step_update":{…,"step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"\n",…}}
 *    {"event":"result","result":{"status":"SUCCESS","response":"one two three four five\n",…}}
 *  With --json-schema it first replies in prose (step 1), is then asked for the JSON (a `user_input` step)
 *  and writes it as a later reply step — in one piece — before its `finish` tool call:
 *    {"event":"step_update","step_update":{…,"step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"{\"answer\":\"one two three four five\"}\n"}}
 *  The reply so far is the latest reply step's text. */
export function antigravityStream(): StreamParser {
  const steps = new Map<number, string>();
  const report = reporter();
  return {
    line(l) {
      const s = parse(l)?.step_update;
      if (s?.step_type !== "agent_response" || typeof s.text_delta !== "string") return null;
      const i = Number(s.step_index);
      steps.set(i, (steps.get(i) ?? "") + s.text_delta);
      return report(steps.get(Math.max(...steps.keys())) ?? "");
    },
  };
}

/** Gemini CLI, `--output-format stream-json` (from 0.46.0's nonInteractiveCli / StreamJsonFormatter; not
 *  signed in on the Mac this was written on, so not seen live):
 *    {"type":"init","timestamp":"…","session_id":"…","model":"…"}
 *    {"type":"message","timestamp":"…","role":"user","content":"…"}
 *    {"type":"message","timestamp":"…","role":"assistant","content":"one two","delta":true}
 *    {"type":"tool_use",…} {"type":"tool_result",…} {"type":"error","severity":"warning","message":"…"}
 *    {"type":"result","timestamp":"…","status":"success","stats":{…}}
 *    {"type":"result","timestamp":"…","status":"error","error":{"type":"…","message":"…"},"stats":{…}}
 *  The reply so far is the assistant text since the last tool call. */
export function geminiStream(): StreamParser & { readonly text: string; readonly seen: boolean; readonly result: any } {
  let text = "", fresh = false, seen = false, result: any = null;
  const report = reporter();
  return {
    get text() { return text; },
    get seen() { return seen; },
    get result() { return result; },
    line(l) {
      const ev = parse(l);
      if (!ev || typeof ev.type !== "string") return null;
      if (ev.type === "init" || ev.type === "message" || ev.type === "result" || ev.type === "tool_use" || ev.type === "tool_result") seen = true;
      if (ev.type === "tool_use" || ev.type === "tool_result") { fresh = true; return null; }
      if (ev.type === "result") { result = ev; return null; }
      if (ev.type !== "message" || ev.role !== "assistant" || typeof ev.content !== "string") return null;
      if (fresh) { text = ""; fresh = false; }
      text += ev.content;
      return report(text);
    },
  };
}

/** Gemini CLI's stream-json output → the answer; null when the output isn't stream-json (the `json`
 *  envelope, or a plain error). Throws the CLI's own error. */
export function parseGeminiStream(out: string): string | null {
  const p = geminiStream();
  for (const line of String(out ?? "").split(/\r?\n/)) p.line(line);
  if (!p.seen) return null;
  const r = p.result;
  if (r && r.status !== "success") throw new Error(String(r.error?.message || r.error || "Gemini CLI reported an error."));
  return p.text.trim();
}

/** OpenCode, `run --format json` (from 1.19.0's run command: a `text` event is printed only once a text
 *  part is finished — `part.type === "text" && part.time?.end` — so it streams part by part, not token by
 *  token; one part is usually the whole answer):
 *    {"type":"text","timestamp":…,"sessionID":"ses_…","part":{"id":"prt_…","messageID":"msg_…","type":"text","text":"…","time":{"start":…,"end":…}}}
 *  The reply so far is the last message's parts, as parseOpencodeEvents reads them at the end. */
export function opencodeStream(): StreamParser {
  const messages = new Map<string, Map<string, string>>();
  let lastMessage: string | null = null;
  const report = reporter();
  return {
    line(l) {
      const ev = parse(l);
      if (ev?.type !== "text" || typeof ev.part?.text !== "string") return null;
      const msgId = String(ev.part.messageID ?? ""), parts = messages.get(msgId) ?? new Map<string, string>();
      parts.set(String(ev.part.id ?? `#${parts.size}`), ev.part.text);
      messages.set(msgId, parts);
      lastMessage = msgId;
      return report([...messages.get(lastMessage)!.values()].join(""));
    },
  };
}

/** The stream parser for a print-mode engine, or null when it can't stream (Codex; ACP agents stream
 *  through acp.ts's `agent_message_chunk` notifications instead). */
export function streamParser(id: AgentId, o: { nativeSchema: boolean }): StreamParser | null {
  switch (id) {
    case "claude": return claudeStream(o);
    case "commandcode": return commandCodeStream();
    case "antigravity": return antigravityStream();
    case "gemini": return geminiStream();
    case "opencode": return opencodeStream();
    default: return null;
  }
}

/** Splits a decoded output stream into whole lines (a line may arrive in several chunks). */
export class LineBuffer {
  private buf = "";
  push(chunk: string): string[] {
    this.buf += chunk;
    const parts = this.buf.split("\n");
    this.buf = parts.pop() ?? "";
    return parts;
  }
}

/** Feed decoded stdout chunks through a parser; `emit` gets the reply so far each time it changes. */
export function streamFeeder(parser: StreamParser, emit: (text: string) => void): (chunk: string) => void {
  const lines = new LineBuffer();
  return (chunk) => {
    for (const l of lines.push(chunk)) {
      const t = parser.line(l);
      if (t != null) emit(t);
    }
  };
}

export interface Timers { now(): number; set(fn: () => void, ms: number): unknown; clear(h: unknown): void }
const realTimers: Timers = { now: () => Date.now(), set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };

/** Main → window: at most one message per `ms` with the latest text (the window renders the latest
 *  anyway); "" (a retry or the next engine starting over) goes out at once, dropping anything waiting.
 *  `close` when the run ends: the final answer replaces the streamed text, so nothing is flushed. */
export function throttleLatest(send: (text: string) => void, ms: number, t: Timers = realTimers) {
  let last = -Infinity, timer: unknown = null, pending: string | null = null, closed = false;
  const fire = () => {
    timer = null;
    if (closed || pending == null) return;
    const v = pending;
    pending = null;
    last = t.now();
    send(v);
  };
  return {
    push(text: string) {
      if (closed) return;
      if (!text) {
        if (timer != null) { t.clear(timer); timer = null; }
        pending = null;
        send("");
        return;
      }
      pending = text;
      if (timer != null) return;
      const wait = last + ms - t.now();
      if (wait <= 0) fire(); else timer = t.set(fire, wait);
    },
    close() {
      closed = true;
      if (timer != null) t.clear(timer);
      timer = null;
      pending = null;
    },
  };
}

/** Preload side: one `sutra:ai:delta` listener for every streaming run, each run's text to its own
 *  callback by request id; unknown or finished ids are ignored. */
export function deltaRouter() {
  const subs = new Map<string, (text: string) => void>();
  let seq = 0;
  return {
    open(cb: (text: string) => void): string {
      const rid = `r${Date.now().toString(36)}-${(++seq).toString(36)}`;
      subs.set(rid, cb);
      return rid;
    },
    close(rid: string) { subs.delete(rid); },
    dispatch(msg: unknown) {
      const m = msg as { rid?: unknown; text?: unknown } | null;
      if (typeof m?.rid !== "string" || typeof m.text !== "string") return;
      const cb = subs.get(m.rid);
      if (cb) { try { cb(m.text); } catch { /* the page's problem, not the stream's */ } }
    },
    get size() { return subs.size; },
  };
}

/** A request id main accepts from the window. */
export const isStreamId = (v: unknown): v is string => typeof v === "string" && /^[\w-]{1,64}$/.test(v);
