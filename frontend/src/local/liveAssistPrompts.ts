// Live assist prompts and schemas (its own module: src/local/aiPrompts.ts is checked against the backend
// and stays untouched). Three jobs, all text only, all "interactive" on the engine queue:
//   • asked  — is the flagged line a question to the user? If so, a grounded answer they can say
//   • translate — a window's lines into the chosen language, 1:1
//   • chat   — "Ask about this meeting so far"
// Plus the PURE validation of the asked answer (schema + confidence gate) the UI relies on.

const obj = (props: object, required: string[]) => ({ type: "object", properties: props, required, additionalProperties: false });
const SOURCE = obj({
  conversationId: { type: ["integer", "null"] },
  title: { type: "string" },
  quote: { type: "string" },
}, ["conversationId", "title", "quote"]);

/** Strict JSON schema of an "asked to you" answer. */
export const ASKED_SCHEMA = {
  name: "live_asked",
  strict: true,
  schema: obj({
    directed_at_me: { type: "boolean" },
    question: { type: "string" },
    answer: { type: "string" },
    points: { type: "array", items: { type: "string" } },
    sources: { type: "array", items: SOURCE },
    confidence: { type: "number" },
  }, ["directed_at_me", "question", "answer", "points", "sources", "confidence"]),
};

export const ASKED_SYSTEM =
  "You help the user (the device owner) during a LIVE meeting. You get the last few minutes of the transcript " +
  "(machine speech-to-text, often Hindi-English, with mistakes), the user's name, one line flagged as a possible " +
  "question to the user, and notes from the user's past meetings. Lines marked \"(me)\" are the user's own. " +
  "First decide directed_at_me: is someone asking the USER something, or asking the user to do something, right " +
  "now? Not a question to someone else, not rhetorical, not small talk that needs no answer, not one the user " +
  "has already answered in the lines after it. " +
  "If it is: question = the question restated in one short sentence. answer = what the user can say back: lead " +
  "with the answer itself, no preamble, 2-4 short spoken sentences (3-4 lines at most), first person, ready to " +
  "read aloud, in the language the question was asked in (romanized Hinglish stays romanized). There are two " +
  "kinds of question. (1) GENERAL knowledge — a concept, definition, how something works, a technical or " +
  "programming question (e.g. \"Can you define a decorator?\" -> \"Sure — a decorator is a function that takes " +
  "another function and returns a new one that adds behaviour around it, like logging or caching. In Python you " +
  "apply it with @name above the function.\"): answer it directly and correctly from general knowledge; the past " +
  "notes are not needed and sources stay empty. (2) About the user's OWN work, team, status, plans, numbers, " +
  "dates, owners or commitments: use ONLY facts found in the transcript or the past-meeting notes. NEVER " +
  "invent numbers, dates, names, prices, status or commitments. When the notes don't contain the answer, say so " +
  "honestly: either ask the clarifying question back, or say \"I'll check and get back to you\" (with a time only " +
  "if one was said). points = up to 4 short facts from the notes or transcript that back the answer (empty when " +
  "none). sources = the past meetings you used: conversationId = the number in its [C<id>] tag, its title, and a " +
  "short quote from it; empty when you used none; never cite a meeting that isn't listed. confidence (0 to 1) = " +
  "how sure you are that the question is for the user AND that the answer is correct (general) or grounded (own " +
  "work). If it is not directed at " +
  "the user: directed_at_me false, question \"\", answer \"\", points [], sources [], confidence 0.";

export interface AskedSource { conversationId: number | null; title: string; quote: string }
export interface AskedResult {
  directed_at_me: boolean;
  question: string;
  answer: string;
  points: string[];
  sources: AskedSource[];
  confidence: number;
}

/** Cards below this confidence are not shown. */
export const SHOW_CONFIDENCE = 0.6;

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/**
 * PURE: check an engine's reply against ASKED_SCHEMA and clean it. null when it isn't the right shape.
 * Points are capped at 4; a source whose conversation isn't among `known` (when given) loses its id, so a
 * made-up citation never links anywhere; confidence is clamped to [0, 1].
 */
export function validateAsked(raw: unknown, known?: ReadonlySet<number>): AskedResult | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.directed_at_me !== "boolean") return null;
  if (typeof r.question !== "string" || typeof r.answer !== "string") return null;
  if (!Array.isArray(r.points) || !Array.isArray(r.sources)) return null;
  const c = typeof r.confidence === "number" ? r.confidence : typeof r.confidence === "string" ? Number(r.confidence) : NaN;
  if (!Number.isFinite(c)) return null;
  const sources: AskedSource[] = [];
  for (const s of r.sources) {
    if (!s || typeof s !== "object") continue;
    const x = s as Record<string, unknown>;
    const title = str(x.title, 160), quote = str(x.quote, 300);
    if (!title && !quote) continue;
    const id = typeof x.conversationId === "number" && Number.isInteger(x.conversationId) ? x.conversationId
      : typeof (x as any).conversation_id === "number" ? Number((x as any).conversation_id) : null;
    sources.push({ conversationId: id != null && (!known || known.has(id)) ? id : null, title: title || "Past meeting", quote });
  }
  return {
    directed_at_me: r.directed_at_me,
    question: str(r.question, 400),
    answer: str(r.answer, 800),
    points: (r.points as unknown[]).map((p) => str(p, 200)).filter(Boolean).slice(0, 4),
    sources: sources.slice(0, 4),
    confidence: Math.max(0, Math.min(1, c)),
  };
}

/** PURE: the confidence gate — show only questions for the user, answered, at SHOW_CONFIDENCE or above. */
export function shouldShowAsked(r: AskedResult | null): r is AskedResult {
  return !!r && r.directed_at_me && r.confidence >= SHOW_CONFIDENCE && !!r.question && !!r.answer;
}

/** A snippet of the user's memory for the prompt. */
export interface MemorySnippet { conversationId: number; title: string; date: string | null; text: string }

export function memoryBlock(snippets: MemorySnippet[]): string {
  if (!snippets.length) return "(no past meetings matched)";
  return snippets.map((s) => `[C${s.conversationId}] (${s.date ?? "?"}) ${s.title}: ${s.text}`).join("\n");
}

/** The asked call's user message. */
export function askedUser(o: { userName: string | null; transcript: string; flagged: string; flaggedSpeaker: string; memory: MemorySnippet[]; project?: string | null }): string {
  return [
    `The user's name: ${o.userName?.trim() || "(not known — they are the speaker marked (me))"}`,
    o.project ? `This meeting is for the project: ${o.project}` : "",
    `\n# Transcript, last few minutes\n${o.transcript || "(nothing yet)"}`,
    `\n# Flagged line\n${o.flaggedSpeaker}: ${o.flagged}`,
    `\n# Notes from the user's past meetings\n${memoryBlock(o.memory)}`,
  ].filter(Boolean).join("\n");
}

// ---- translate -------------------------------------------------------------------------------------

/** What live translation can turn a line into: the languages Sutra transcribes in. */
export type LiveLang = "english" | "devanagari" | "hinglish";
export const LIVE_LANGS: Record<LiveLang, { label: string; short: string }> = {
  english: { label: "English", short: "EN" },
  devanagari: { label: "Hindi (Devanagari)", short: "हि" },
  hinglish: { label: "Hinglish (Roman)", short: "HI" },
};
export const isLiveLang = (v: unknown): v is LiveLang => v === "english" || v === "devanagari" || v === "hinglish";

export const TRANSLATE_SCHEMA = {
  name: "live_translation",
  strict: true,
  schema: obj({ translations: { type: "array", items: { type: "string" } } }, ["translations"]),
};

export function translateSystem(to: LiveLang): string {
  const how = to === "english"
    ? "natural English. Output must be entirely Latin script"
    : to === "devanagari"
      ? "Hindi written in Devanagari script; keep English technical terms, product names and names as spoken (Latin script is fine for those)"
      : "Hinglish: Hindi written in Roman letters (e.g. 'chalo kal milte hain'), with English words kept in English; no Devanagari";
  return `Translate each numbered input line into ${how}. The lines are live meeting speech-to-text and may contain ` +
    "mistakes; translate what was meant, faithfully, without adding or summarizing. Keep proper nouns and names " +
    "verbatim. Return exactly one translation per input, in the same order. Do not merge or split lines. Do not " +
    "prefix lines with numbers. A line already in the target language comes back unchanged.";
}

const DEVANAGARI = /[ऀ-ॿ]/;
const HINGLISH_HINT = /\b(hai|hain|nahi|nahin|kya|kab|kaise|kyun|aap|tum|mein|hum|kar|karo|karna|raha|rahi|rahe|tha|thi|ho|hoga|gaya|chalo|accha|achha|theek|bhai|yaar|matlab|lekin|aur|bhi|kal|abhi|wala|wali|kuch|sab|bahut|bata|bhej|dekh)\b/gi;

/** PURE: is this line already in `to` (so it needn't be sent)? Conservative for English: a romanized
 *  Hindi line with two or more Hindi words is not English. */
export function alreadyIn(text: string, to: LiveLang): boolean {
  const t = String(text ?? "").trim();
  if (!t) return true;
  const deva = DEVANAGARI.test(t);
  const latin = /[a-z]/i.test(t);
  const hiWords = (t.match(HINGLISH_HINT) ?? []).length;
  if (to === "english") return !deva && hiWords < 2;
  if (to === "devanagari") return deva && !/[a-z]{4,}\s+[a-z]{4,}/i.test(t.replace(/[ऀ-ॿ]+/g, " "));
  return !deva && latin && hiWords >= 2;
}

export const numbered = (texts: string[]) => texts.map((t, i) => `${i + 1}. ${t}`).join("\n");

/** PURE: an engine's translations, 1:1 with `texts`; null when they don't line up. */
export function parseTranslations(raw: unknown, texts: string[]): string[] | null {
  const tr = (raw as any)?.translations;
  if (!Array.isArray(tr) || tr.length !== texts.length) return null;
  return texts.map((orig, i) => {
    const t = typeof tr[i] === "string" ? tr[i].replace(/^\s*\d{1,3}\.\s+/, "").trim() : "";
    return t || orig;
  });
}

// ---- chat ------------------------------------------------------------------------------------------

export const CHAT_SCHEMA = {
  name: "live_chat",
  strict: true,
  schema: obj({
    answer: { type: "string" },
    citations: { type: "array", items: { type: "integer" } },
  }, ["answer", "citations"]),
};

export const CHAT_SYSTEM =
  "You answer the user's questions DURING a live meeting, using the transcript so far (machine speech-to-text, " +
  "often Hindi-English) and notes from their past meetings. Lines marked \"(me)\" are the user's own. Be brief and " +
  "concrete: 1-4 sentences or a short list, written to be read at a glance while the meeting goes on. Quote who " +
  "said what when it helps, with the transcript time in brackets exactly as shown (e.g. [12:34]). Use only what is " +
  "in the transcript and notes for anything about the user's own work, team, plans or commitments; if they don't " +
  "cover it, say so plainly — never invent. A general-knowledge question (a concept, definition, how something " +
  "works, programming) is answered directly and correctly from general knowledge, to the point. Answer in the language of " +
  "the question. citations = the [C<id>] numbers of past meetings you used (empty when none).";

/** The chips under the chat input: label → the question sent (and how much transcript it's about). */
export const CHAT_PRESETS: { id: string; label: string; question: string; minutes?: number; translate?: boolean }[] = [
  { id: "catchup", label: "Catch me up (last 2 min)", question: "Catch me up on the last 2 minutes: what was said, and anything that needs me.", minutes: 2 },
  { id: "decided", label: "What's been decided?", question: "What has been decided so far in this meeting? List each decision." },
  { id: "asks", label: "What am I being asked to do?", question: "What am I being asked to do in this meeting so far? List each ask with who asked." },
  { id: "explain", label: "Explain the last point", question: "Explain the last point that was made, simply, with any background from my past meetings.", minutes: 2 },
  { id: "translate", label: "Translate the last minute", question: "Translate everything said in the last minute.", minutes: 1, translate: true },
];

export function chatUser(o: { question: string; transcript: string; memory: MemorySnippet[]; history: { q: string; a: string }[]; userName: string | null; project?: string | null; translateTo?: LiveLang }): string {
  const hist = o.history.slice(-3).map((h) => `Q: ${h.q}\nA: ${h.a}`).join("\n\n");
  return [
    o.userName ? `The user's name: ${o.userName}` : "",
    o.project ? `This meeting is for the project: ${o.project}` : "",
    `# Transcript so far\n${o.transcript || "(nothing transcribed yet)"}`,
    `# Notes from the user's past meetings\n${memoryBlock(o.memory)}`,
    hist ? `# Earlier questions in this meeting\n${hist}` : "",
    `# Question\n${o.question}${o.translateTo ? ` Translate into ${LIVE_LANGS[o.translateTo].label}, line by line with the speaker names.` : ""}`,
  ].filter(Boolean).join("\n\n");
}
