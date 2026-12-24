// PURE helpers for the meeting page: who talked how much, how much of the recording has no text yet,
// roughly where each topic was discussed, and which action items to show. Tested in
// __tests__/meetingModel.test.ts.
import { isMe, speakerName } from "../../local/speakers";

export interface StatTurn {
  person_id?: number | null;
  person_name?: string | null;
  is_me?: number | boolean | null;
  session_speaker_label?: string | null;
  text?: string | null;
  start_ts?: number | null;
  end_ts?: number | null;
}

export interface SpeakerStat {
  /** Stable key: the person when known, else the diarizer label. */
  key: string;
  name: string;
  me: boolean;
  personId: number | null;
  turns: number;
  /** Seconds spoken (measured, or estimated from words when a turn has no times). */
  seconds: number;
  /** Share of everything said, 0–100, rounded; the shares add up to 100. */
  pct: number;
}

/** The key a turn's speaker is grouped by. */
export const speakerKey = (t: StatTurn): string =>
  t.person_id != null ? `p${t.person_id}` : isMe(t) ? "me" : `l${String(t.session_speaker_label ?? "?")}`;

const WORDS_PER_SECOND = 2.5;
const words = (s: string | null | undefined) => (String(s ?? "").match(/\S+/g) ?? []).length;

/** Seconds one turn took: its own times when they make sense, else its words at a normal speaking pace. */
export function turnSeconds(t: StatTurn): number {
  const a = Number(t.start_ts), b = Number(t.end_ts);
  if (Number.isFinite(a) && Number.isFinite(b) && b > a && b - a < 3600) return b - a;
  return words(t.text) / WORDS_PER_SECOND;
}

/** Talk time per speaker, most first. */
export function speakerStats(turns: readonly StatTurn[]): SpeakerStat[] {
  const by = new Map<string, SpeakerStat>();
  for (const t of turns) {
    const key = speakerKey(t);
    let s = by.get(key);
    if (!s) {
      s = { key, name: speakerName(t), me: isMe(t), personId: t.person_id ?? null, turns: 0, seconds: 0, pct: 0 };
      by.set(key, s);
    }
    s.turns++;
    s.seconds += turnSeconds(t);
  }
  const out = [...by.values()].sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name));
  const total = out.reduce((n, s) => n + s.seconds, 0);
  if (total <= 0) return out;
  // Largest-remainder rounding so the shares add up to exactly 100.
  const raw = out.map((s) => (s.seconds / total) * 100);
  const floors = raw.map(Math.floor);
  let left = 100 - floors.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, rem: r - floors[i] })).sort((a, b) => b.rem - a.rem);
  for (const { i } of order) { if (left <= 0) break; floors[i]++; left--; }
  out.forEach((s, i) => { s.pct = floors[i]; });
  return out;
}

export interface PartsSummary {
  /** Parts the recording was cut into (as far as we can tell). */
  total: number;
  /** Parts that failed every attempt. */
  failed: number;
  /** Parts still waiting their turn. */
  waiting: number;
}

/** How many of a recording's parts have no text: from the window indexes that have text and the parts
 *  still in the pending-audio spool. Null when nothing is missing. */
export function partsSummary(
  turnWindows: readonly (number | null | undefined)[],
  pending: readonly { windowIndex: number; failed: boolean }[],
): PartsSummary | null {
  if (!pending.length) return null;
  const windows = new Set<number>();
  for (const w of turnWindows) if (w != null && Number.isFinite(w)) windows.add(Number(w));
  // A part can be pending for one channel while the other has text: count each window once.
  const pendingWindows = new Map<number, boolean>();
  for (const p of pending) pendingWindows.set(p.windowIndex, (pendingWindows.get(p.windowIndex) ?? false) || p.failed);
  for (const w of pendingWindows.keys()) windows.add(w);
  const maxIndex = Math.max(...windows);
  const total = Math.max(windows.size, Number.isFinite(maxIndex) ? maxIndex + 1 : 0);
  const failed = [...pendingWindows.values()].filter(Boolean).length;
  return { total, failed, waiting: pendingWindows.size - failed };
}

/** "2 of 14 parts couldn't be transcribed" / "1 of 3 parts is waiting to be transcribed". */
export function partsText(s: PartsSummary): string {
  const of = (n: number) => `${n} of ${s.total} part${s.total === 1 ? "" : "s"}`;
  if (s.failed && s.waiting) return `${of(s.failed + s.waiting)} have no text yet`;
  if (s.failed) return `${of(s.failed)} couldn't be transcribed`;
  return `${of(s.waiting)} ${s.waiting === 1 ? "is" : "are"} waiting to be transcribed`;
}

const STOP = new Set("the a an and or but of to in on for with at by from is are was were be been it this that these those we you they i he she our your their as about into over after before will would can could should just not no yes so if then than also more most very".split(" "));
const tokens = (s: string) => [...new Set((s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !STOP.has(w)))];

/** Roughly where each topic was discussed: the index of the first turn that shares the most words with
 *  the topic's heading and points (ties go to the earlier turn, so topics read in meeting order), or
 *  -1 when no turn shares at least two words. */
export function topicTurns(topics: readonly { heading: string; points?: readonly string[] }[], turns: readonly { text?: string | null }[]): number[] {
  const turnWords = turns.map((t) => new Set(tokens(String(t.text ?? ""))));
  return topics.map((tp) => {
    const want = tokens(`${tp.heading} ${(tp.points ?? []).join(" ")}`);
    if (!want.length) return -1;
    let best = -1, bestScore = 1;
    turnWords.forEach((ws, i) => {
      let score = 0;
      for (const w of want) if (ws.has(w)) score++;
      if (score > bestScore) { best = i; bestScore = score; }
    });
    return best;
  });
}

export interface ActionLike { id?: number; text: string; owner?: string | null; due?: string | null; status?: string | null }

/** Open items first (in their order), then done ones; `onlyOpen` hides the done ones. */
export function visibleActions<T extends ActionLike>(actions: readonly T[], onlyOpen: boolean): T[] {
  const open = actions.filter((a) => a.status !== "done");
  return onlyOpen ? open : [...open, ...actions.filter((a) => a.status === "done")];
}

/** "Fri, Dec 12" for a due date the AI wrote as ISO; the text as written otherwise. */
export function dueLabel(due: string | null | undefined, now = new Date()): string {
  const s = String(due ?? "").trim();
  if (!s) return "";
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return s;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(d.getTime())) return s;
  const day = 864e5;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.round((d.getTime() - today) / day);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
}

/** Is a due date in the past (and the item still open)? */
export function overdue(due: string | null | undefined, now = new Date()): boolean {
  const m = String(due ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getTime() < new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}
