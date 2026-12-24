// Live assist, step 1: a PURE, local "was that a question to me?" detector over new transcript lines.
// It runs on every window (no AI, no I/O) and only a line that scores above CANDIDATE_THRESHOLD earns one
// AI call (liveAssist.ts), which makes the real decision and writes the suggested answer.
//
// Signals, each a weight; the sum is the score:
//   • a question mark                                    • the user's name (strong)
//   • English interrogatives at the start of a clause    • English requests ("can you", "please send"…)
//   • romanized Hindi/Hinglish question words and requests ("kya", "kab", "batao", "bhej do", "sakte ho"…)
//   • Devanagari question words and imperative requests ("क्या", "कब", "बताओ", "भेज दो"…)
//   • second-person address ("you", "aap", "tum", "आप", "तुम")
// Only lines from others count: the call audio (channel 1, labels "r…"), or a diarized speaker who isn't
// the device owner. The user's own lines never trigger.

export interface LiveTurnLike {
  id?: number;
  text?: string | null;
  session_speaker_label?: string | null;
  person_id?: number | null;
  person_name?: string | null;
  is_me?: number | boolean | null;
  abs_start?: string | null;
}

export interface QuestionScore {
  score: number;
  /** The user's name was said (in this line, or the same speaker's line just before). */
  nameMentioned: boolean;
  reasons: string[];
}

/** A line at or above this score is a candidate worth one AI call. */
export const CANDIDATE_THRESHOLD = 0.45;

const W = { mark: 0.35, whStart: 0.25, whAny: 0.1, request: 0.45, hiQuestion: 0.25, second: 0.15, name: 0.5 };

// Clause starts: the line start, or after , ; : — and a leading "so/and/ok/hey/haan/accha" filler.
const CLAUSE = String.raw`(?:^|[,;:.!?—–-]\s*)(?:(?:so|and|ok|okay|hey|also|then|haan|accha|achha|toh|to)\s+)*`;
const EN_WH = new RegExp(`${CLAUSE}(what|what's|whats|when|how|why|who|whom|whose|which|where)\\b`, "i");
const EN_WH_ANY = /\b(what|when|how|why|who|which|where)\b/i;
const EN_REQUEST = /\b(can you|could you|would you|will you|do you|did you|are you|have you|were you|should you|can we get|could we get|please (send|share|check|confirm|update|tell|let|forward|look)|let us know|let me know|send (me|us|it|over)|share (it|the|your)|tell (me|us))\b/i;
const EN_SECOND = /\b(you|your|you're|youre)\b/i;

// Romanized Hindi: question words, imperative requests, and "you".
const HI_QUESTION = /\b(kya|kyaa|kab|kaise|kaisa|kaisi|kyun|kyu|kyon|kaun|kaunsa|konsa|kitna|kitne|kitni|kahan|kaha|kidhar)\b/i;
const HI_REQUEST = /\b(batao|bataiye|bata do|bata dena|bata dijiye|batana|bhej do|bhej dena|bhej dijiye|bhejo|bhejiye|kar doge|kar dogi|kar do|kar dena|kar dijiye|sakte ho|sakti ho|sakoge|sakogi|sakte hain|dekh lena|dekh lo|check karo|check kar lo)\b/i;
const HI_SECOND = /\b(aap|aapka|aapki|aapke|aapko|aapne|tum|tumhara|tumhari|tumhe|tumko|tumne)\b/i;

// Devanagari (no \b — it doesn't see Devanagari letters as word characters).
const DV_QUESTION = /(क्या|कब|कैसे|कैसा|क्यों|क्यूं|कौन|कितना|कितने|कितनी|कहाँ|कहां)/;
const DV_REQUEST = /(बताओ|बताइए|बताइये|बता दो|बता दीजिए|बता देना|भेजो|भेजिए|भेजिये|भेज दो|भेज दीजिए|भेज देना|कर दोगे|कर दो|कर दीजिए|सकते हो|सकती हो|सकते हैं)/;
const DV_SECOND = /(आप|तुम)/;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The forms of the user's name worth listening for: the full name and its first word (3+ letters). */
export function nameForms(userName: string | null | undefined): string[] {
  const full = String(userName ?? "").trim().replace(/\s+/g, " ");
  if (!full || /^me$/i.test(full)) return [];
  const first = full.split(" ")[0];
  return [...new Set([full, first].filter((n) => n.length >= 3))];
}

/** Is the user's name said in `text` (whole word, any case)? */
export function mentionsName(text: string, userName: string | null | undefined): boolean {
  const t = String(text ?? "");
  return nameForms(userName).some((n) => new RegExp(`(^|[^\\p{L}\\p{N}])${escape(n)}($|[^\\p{L}\\p{N}])`, "iu").test(t));
}

/** PURE: how much a line sounds like a question or request to the listener. */
export function scoreQuestion(text: string, userName?: string | null): QuestionScore {
  const t = String(text ?? "").trim();
  const reasons: string[] = [];
  let score = 0;
  const add = (w: number, why: string) => { score += w; reasons.push(why); };
  if (!t) return { score: 0, nameMentioned: false, reasons };
  if (/[?？]/.test(t)) add(W.mark, "question mark");
  if (EN_WH.test(t)) add(W.whStart, "interrogative");
  else if (EN_WH_ANY.test(t) && /[?？]/.test(t)) add(W.whAny, "interrogative");
  if (EN_REQUEST.test(t) || HI_REQUEST.test(t) || DV_REQUEST.test(t)) add(W.request, "request");
  if (HI_QUESTION.test(t) || DV_QUESTION.test(t)) add(W.hiQuestion, "hindi question word");
  if (EN_SECOND.test(t) || HI_SECOND.test(t) || DV_SECOND.test(t)) add(W.second, "second person");
  const nameMentioned = mentionsName(t, userName);
  if (nameMentioned) add(W.name, "your name");
  return { score: Math.round(score * 100) / 100, nameMentioned, reasons };
}

/** Is this line someone else's (not the device owner's)? Channel 0 lines carry the owner label "me". */
export function isFromOthers(t: LiveTurnLike, ownerPersonId: number | null = null): boolean {
  const label = String(t.session_speaker_label ?? "").trim().toLowerCase();
  if (label === "me") return false;
  if (t.is_me === true || Number(t.is_me) === 1) return false;
  if (ownerPersonId != null && t.person_id != null && Number(t.person_id) === Number(ownerPersonId)) return false;
  return true;
}

export interface Candidate<T extends LiveTurnLike = LiveTurnLike> { turn: T; score: QuestionScore }

/**
 * PURE: the newest line from someone else in `turns` that scores at or above `threshold` (a name said
 * in the same speaker's line just before counts for it too) — or null.
 */
export function pickCandidate<T extends LiveTurnLike>(turns: T[], opts: { ownerPersonId?: number | null; userName?: string | null; threshold?: number } = {}): Candidate<T> | null {
  const threshold = opts.threshold ?? CANDIDATE_THRESHOLD;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (!isFromOthers(t, opts.ownerPersonId ?? null)) continue;
    const s = scoreQuestion(String(t.text ?? ""), opts.userName);
    const prev = turns[i - 1];
    if (!s.nameMentioned && prev && prev.session_speaker_label === t.session_speaker_label && mentionsName(String(prev.text ?? ""), opts.userName)) {
      s.nameMentioned = true;
      s.score = Math.round((s.score + W.name) * 100) / 100;
      s.reasons.push("your name (just before)");
    }
    if (s.score >= threshold) return { turn: t, score: s };
  }
  return null;
}
