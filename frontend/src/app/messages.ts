// Turning whatever an error says into words a person can act on, and the one place in the app that
// fixes it. PURE — tested in __tests__/messages.test.ts.
//
//   plainMessage(e)   never empty, never "[object …]", a stack trace, a raw proxy body, an internal
//                     component or a speech/AI vendor's name
//   fixFor(text, ctx) which Settings page or permission prompt fixes it (null when none does)
import { proxyErrorMessage } from "../providers/cloudProvider";

export const FALLBACK_MESSAGE = "Something went wrong. Try again.";

/** Where a problem gets fixed. */
export type FixKind = "mic-permission" | "screen-permission" | "intelligence" | "speech" | "paired-computer";

/** The raw text of anything thrown, minus Electron's IPC wrapper and a leading "Error:". */
export function rawText(e: unknown): string {
  let s: string;
  if (typeof e === "string") s = e;
  else if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string") s = (e as { message: string }).message;
  else if (e == null) s = "";
  else s = String(e);
  return s
    .replace(/^Error invoking remote method '[^']+':\s*/, "")
    .replace(/^(Uncaught\s+)?Error:\s*/, "")
    .trim();
}

/** The message without a stack trace (the first line that isn't a frame). */
function withoutStack(s: string): string {
  const cut = s.search(/\n\s*at\s+\S|\n\s*\w*@\S+:\d+/);
  const head = cut >= 0 ? s.slice(0, cut) : s;
  return head.replace(/\s*\n\s*/g, " ").trim();
}

const PROGRAMMER_ERROR = /^(TypeError|ReferenceError|RangeError|SyntaxError|EvalError|URIError|InternalError|AggregateError)\b|is not a function|is not defined|Cannot read propert|Cannot set propert|undefined is not|null is not an object|Maximum call stack|is not iterable|Unexpected token|JSON\.parse|ENOENT|EACCES|EPERM|EPIPE|ECONNRESET|SIGSEGV|SIGKILL/i;
const DATABASE = /executesql|no such (module|table|column)|sqlite|sql logic|fts5|datatype mismatch|near "|constraint failed/i;
/** Speech / AI vendors and internal components: never shown to people. (Agent CLIs the user chose by
 *  name — Claude Code, Codex, Gemini CLI… — are product names they picked, and stay.) */
const INTERNAL = /\b(sherpa[-_ ]?onnx|sherpa|onnx(?:runtime)?|whisper(?:\.cpp|[-_]cli)?|parakeet|qwen\d*(?:-asr)?|ecapa|pyannote|silero|nemo|openai|groq|deepgram|assembly ?ai|sarvam|elevenlabs|fireworks|togetherai|together\.ai|hugging ?face|anthropic|ffmpeg|libsndfile|wasm|utility ?process|ipc)\b/i;
const SPEECHY = /transcri|speech|audio|recogni|decode|model|diariz|speaker/i;
const MAX_LEN = 260;

/** A proxy error that reached us as text ("proxy /transcribe 502: {…}") → its plain message. */
function fromProxyText(s: string): string | null {
  const m = s.match(/^proxy (\/[\w/-]*) (\d{3}):?\s*([\s\S]*)$/i);
  if (m) {
    let code = "";
    try {
      const j = JSON.parse(m[3]);
      const d = j?.detail && typeof j.detail === "object" ? j.detail : j;
      if (typeof d?.code === "string") code = d.code;
    } catch { /* not JSON */ }
    return proxyErrorMessage(Number(m[2]), code, m[1]);
  }
  if (/^proxy \/[\w/-]* timed out/i.test(s)) return "The Sutra service timed out. Check your connection and try again.";
  if (/^proxy \/[\w/-]* unreachable|failed to fetch|networkerror|network request failed|load failed$/i.test(s)) return "Can't reach the Sutra service. Check your connection.";
  return null;
}

/** A raw JSON body ({"code": …} / {"detail": …}) that leaked into a message. */
function fromJsonBody(s: string): string | null {
  if (!/^[[{]/.test(s)) return null;
  try {
    const j = JSON.parse(s);
    const d = j?.detail && typeof j.detail === "object" ? j.detail : j;
    if (typeof d?.code === "string") return proxyErrorMessage(500, d.code, "");
    if (typeof j?.detail === "string" && j.detail.trim() && !/^[[{]/.test(j.detail.trim())) return plainMessage(j.detail);
    if (typeof d?.message === "string" && d.message.trim()) return plainMessage(d.message);
  } catch { /* not JSON */ }
  return FALLBACK_MESSAGE;
}

function clip(s: string): string {
  if (s.length <= MAX_LEN) return s;
  const cut = s.slice(0, MAX_LEN);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > 80 ? cut.slice(0, end + 1) : `${cut.replace(/\s+\S*$/, "")}…`;
}

/** Words a person can act on, for anything that was thrown or reported. Never empty. */
export function plainMessage(e: unknown, fallback = FALLBACK_MESSAGE): string {
  let s = withoutStack(rawText(e));
  // A recorder/engine prefix ("recorder: …", "[speech] …") says nothing to a person.
  s = s.replace(/^(recorder|capture|speech|stt|worker|engine|main)\s*:\s*/i, "").replace(/^\[[\w-]+\]\s*/, "").trim();
  if (!s || /^\[object [^\]]*\]$/.test(s) || /^(undefined|null|NaN|false|true|\{\}|\[\])$/.test(s)) return fallback;
  const dbDown = s.match(/SUTRA_DB_UNAVAILABLE:\s*(.*)$/s);
  if (dbDown) return dbDown[1].trim() || fallback;
  const proxy = fromProxyText(s);
  if (proxy) return proxy;
  if (/^[[{]/.test(s)) return fromJsonBody(s) ?? fallback;
  if (/<(html|body|!doctype)\b/i.test(s)) return "The Sutra service had a problem. Try again in a moment.";
  if (DATABASE.test(s)) return "Something went wrong reading your notes. Try restarting Sutra.";
  if (PROGRAMMER_ERROR.test(s)) return fallback;
  // "No AI engine is connected. Connect … (Claude Code, Codex, …), then retry." — drop the long list.
  s = s.replace(/\s*\((?:[^()]*,){3,}[^()]*\)/g, "");
  if (/Settings → Transcription/.test(s)) s = s.replace(/Settings → Transcription/g, "Settings → Intelligence");
  if (INTERNAL.test(s)) {
    if (SPEECHY.test(s) && /isn't installed|not installed|pick another model/i.test(s)) return "This transcription model needs something that isn't installed. Pick another model in Settings → Intelligence.";
    return SPEECHY.test(s)
      ? "Transcription failed on this part of the recording. Try again, or pick another model in Settings → Intelligence."
      : fallback;
  }
  return clip(s);
}

export interface FixContext {
  /** The desktop app (it can open the system's permission prompts). */
  desktop: boolean;
  /** "darwin" | "win32" | … (desktop only). */
  platform?: string | null;
  /** A phone paired with a computer. */
  paired?: boolean;
}

/** Which page or prompt fixes the problem this message describes (null when nothing in Sutra does). */
export function fixFor(text: string, ctx: FixContext): FixKind | null {
  const t = text || "";
  if (/session expired|sign in again|monthly limit/i.test(t)) return null;
  if (ctx.desktop && /microphone/i.test(t) && /allow|permission|privacy|isn't allowed|not allowed|denied/i.test(t)) return "mic-permission";
  if (ctx.desktop && ctx.platform === "darwin" && /screen|system audio|hear the call|call audio/i.test(t)
    && /allow|permission|privacy|isn't allowed|not allowed|Screen & System Audio Recording/i.test(t)) return "screen-permission";
  if (ctx.paired && /your (mac|computer)|Settings → Your (Mac|computer)|paired|relay|isn't reachable|not reachable|asleep|kept (here|on (this|your) phone)/i.test(t)) return "paired-computer";
  if (/transcription model|speech model|Settings → Transcription|speaker separation|speech engine|on-device speech|transcription isn't ready|still downloading|pick another model/i.test(t)) return "speech";
  if (/AI engine|Settings → Intelligence|isn't signed in|not signed in|sign in to|out of quota|out of credits|isn't installed|rate.limited/i.test(t)) return "intelligence";
  return null;
}

/** The button that goes with a fix. */
export function fixLabel(kind: FixKind, computer = "your computer"): string {
  switch (kind) {
    case "mic-permission": return "Allow microphone";
    case "screen-permission": return "Allow screen & audio recording";
    case "intelligence": return "AI engine settings";
    case "speech": return "Transcription settings";
    case "paired-computer": return computer === "your computer" ? "Check the connection" : `Check ${computer}`;
  }
}

/** Ends with a full stop (for joining a message into a sentence). */
export function sentence(s: string): string {
  const t = s.trim();
  return !t || /[.!?…]$/.test(t) ? t : `${t}.`;
}
