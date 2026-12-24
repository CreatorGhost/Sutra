// Live assist storage: the "Asked to you" cards (live_assist table, src/local/schema.ts) and the live
// translations, which go through the same repo helper as the post-meeting translation pass so a line
// translated live is never translated again (turns.text_orig keeps the spoken line and marks it done).
import { q, run, persist } from "./db";
import * as repo from "./repo";
import { detectLang } from "./util";
import { searchMemories } from "./search";
import { questionWords } from "./chat";
import { speakerName } from "./speakers";
import type { Provider } from "../providers/provider";
import type { AskedSource, MemorySnippet } from "./liveAssistPrompts";

export interface LiveQuestion {
  id: number;
  session_id: number;
  at_ms: number;
  speaker: string | null;
  question: string;
  answer: string;
  points: string[];
  sources: AskedSource[];
  confidence: number | null;
  dismissed: boolean;
}

const parse = <T>(s: unknown, d: T): T => { try { return s == null ? d : (JSON.parse(String(s)) as T); } catch { return d; } };
const row = (r: any): LiveQuestion => ({
  id: Number(r.id), session_id: Number(r.session_id), at_ms: Number(r.at_ms) || 0, speaker: r.speaker ?? null,
  question: String(r.question ?? ""), answer: String(r.answer ?? ""),
  points: (parse<unknown[]>(r.points, []) ?? []).map(String),
  sources: (parse<any[]>(r.sources, []) ?? []).filter((s) => s && typeof s === "object")
    .map((s) => ({ conversationId: typeof s.conversationId === "number" ? s.conversationId : null, title: String(s.title ?? ""), quote: String(s.quote ?? "") })),
  confidence: r.confidence == null ? null : Number(r.confidence),
  dismissed: !!Number(r.dismissed),
});

export async function insertLiveQuestion(c: Omit<LiveQuestion, "id" | "dismissed"> & { dismissed?: boolean }): Promise<number> {
  const { lastId } = await run(
    "INSERT INTO live_assist(session_id,at_ms,speaker,question,answer,points,sources,confidence,dismissed) VALUES(?,?,?,?,?,?,?,?,?)",
    [c.session_id, Math.round(c.at_ms), c.speaker ?? null, c.question, c.answer, JSON.stringify(c.points ?? []), JSON.stringify(c.sources ?? []),
     c.confidence ?? null, c.dismissed ? 1 : 0]);
  await persist();
  return lastId;
}

export async function setLiveQuestionDismissed(id: number, dismissed = true): Promise<void> {
  await run("UPDATE live_assist SET dismissed=? WHERE id=?", [dismissed ? 1 : 0, id]);
  await persist();
}

/** A recording's cards, oldest first. */
export async function sessionLiveQuestions(sessionId: number): Promise<LiveQuestion[]> {
  return (await q("SELECT * FROM live_assist WHERE session_id=? ORDER BY at_ms, id", [sessionId])).map(row);
}

/** The cards of the recording a meeting came from. When that recording was split into several
 *  conversations (an ambient recording), only the cards asked during this one's stretch. */
export async function conversationLiveQuestions(cid: number): Promise<LiveQuestion[]> {
  const c = (await q("SELECT session_id FROM conversations WHERE id=?", [cid]))[0] as any;
  const sid = c?.session_id != null ? Number(c.session_id) : await repo.sessionForConversation(cid);
  if (sid == null) return [];
  const all = await sessionLiveQuestions(sid);
  if (!all.length) return all;
  const others = (await q("SELECT COUNT(*) n FROM conversations WHERE session_id=? AND id<>?", [sid, cid]))[0] as any;
  if (!Number(others?.n)) return all;
  const span = (await q("SELECT MIN(abs_start) a, MAX(abs_start) b FROM turns WHERE conversation_id=?", [cid]))[0] as any;
  const ms = (s: unknown) => { const v = String(s ?? ""); return v ? Date.parse(v.includes("T") ? v : v.replace(" ", "T") + "Z") : NaN; };
  const a = ms(span?.a), b = ms(span?.b);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return all;
  return all.filter((x) => x.at_ms >= a - 60_000 && x.at_ms <= b + 120_000);
}

/** Past-meeting snippets for a live question, through the existing retrieval: the memory search (keyword
 *  + vectors when the engine embeds) and the transcript-line search, scoped to the project when one is
 *  picked. At most `max` snippets, best first. Never throws. */
export async function liveMemory(text: string, projectId: number | null, provider: Provider, max = 5): Promise<MemorySnippet[]> {
  const out: MemorySnippet[] = [];
  try {
    const scope = projectId != null ? new Set(await repo.projectConversationIds(projectId).catch(() => [] as number[])) : null;
    const inScope = (cid: number) => !scope || scope.has(cid);
    const mems = ((await searchMemories(text, provider, scope ? 20 : 8).catch(() => [])) as any[]).filter((m) => inScope(Number(m.conversation_id)));
    for (const m of mems.slice(0, max)) {
      const facts = Array.isArray(m.facts) ? m.facts.slice(0, 4).join("; ") : "";
      out.push({ conversationId: Number(m.conversation_id), title: String(m.title ?? "Meeting"), date: m.started_at ? String(m.started_at).slice(0, 10) : null, text: `${String(m.summary ?? "").slice(0, 500)}${facts ? ` Facts: ${facts}` : ""}` });
    }
    if (out.length < max) {
      const words = questionWords(text);
      const lines = (await repo.searchTurns(words, scope ? [...scope] : null, 12).catch(() => [])) as any[];
      const have = new Set(out.map((s) => s.conversationId));
      const byConv = new Map<number, string[]>();
      for (const l of lines) {
        const cid = Number(l.conversation_id);
        if (have.has(cid)) continue;
        byConv.set(cid, [...(byConv.get(cid) ?? []), `${speakerName(l)}: ${String(l.text ?? "").trim().slice(0, 240)}`].slice(0, 3));
      }
      if (byConv.size) {
        const cards = (await repo.memoryCardsForConversations([...byConv.keys()]).catch(() => [])) as any[];
        for (const [cid, said] of byConv) {
          if (out.length >= max) break;
          const c = cards.find((x) => Number(x.conversation_id) === cid);
          out.push({ conversationId: cid, title: String(c?.title ?? "Meeting"), date: c?.started_at ? String(c.started_at).slice(0, 10) : null, text: `Said: ${said.join(" / ")}` });
        }
      }
    }
  } catch (e) { console.warn("[sutra] live assist retrieval skipped", e); }
  return out;
}

/** Store live translations through the post-meeting pass's helper: text_orig keeps the spoken line, so
 *  translation.ts skips these lines after the meeting. A line already translated is left alone. */
export async function storeLiveTranslations(rows: { id: number; text: string }[]): Promise<void> {
  const ok = rows.filter((r) => Number.isFinite(r.id) && r.id > 0 && String(r.text ?? "").trim());
  if (!ok.length) return;
  await repo.setTurnsTranslated(ok.map((r) => ({ id: r.id, text: r.text, lang: detectLang(r.text) })));
}
