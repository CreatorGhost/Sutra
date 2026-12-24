// Live assist storage and the project picked before recording, on a real in-memory SQLite (the same
// migrations the app runs): the live_assist table, live translations that the post-meeting pass then
// skips, and a session's project — chosen, Auto, and changed mid-recording — through processSession.
import { describe, it, expect, vi, beforeAll } from "vitest";
import Database from "better-sqlite3";
import { adapt } from "../../storage/desktopAdapter";
import { runMigrations } from "../../storage/migrate";

const raw = new Database(":memory:");
runMigrations({
  exec: (sql) => raw.exec(sql),
  getUserVersion: () => Number(raw.pragma("user_version", { simple: true })),
  setUserVersion: (v) => raw.exec(`PRAGMA user_version=${v};`),
  columns: (t) => (raw.prepare(`PRAGMA table_info(${t})`).all() as any[]).map((r) => String(r.name)),
});
const store = adapt(raw as any);
vi.mock("../db", () => ({ q: (s: string, p?: any[]) => store.q(s, p), run: (s: string, p?: any[]) => store.run(s, p), exec: (s: string) => store.exec(s), batch: (st: any[]) => store.batch(st), persist: async () => {} }));

let repo: typeof import("../repo");
let extraction: typeof import("../extraction");
let translation: typeof import("../translation");
let live: typeof import("../liveAssistRepo");
let projects: typeof import("../liveAssistProjects");
beforeAll(async () => {
  repo = await import("../repo");
  extraction = await import("../extraction");
  translation = await import("../translation");
  live = await import("../liveAssistRepo");
  projects = await import("../liveAssistProjects");
});

const NOTES = {
  title: "Pricing sync", subtitle: null, summary: "Talked about Mantis pricing.", facts: ["Mantis pricing"], decisions: [],
  open_questions: [], importance_score: 0.5, type_tags: [], is_meeting: true, events: [], speaker_names: [], action_items: [],
  entities: [], relations: [],
};
const engine = () => ({ id: "agent:claude", canEmbed: false, extract: vi.fn(async () => NOTES) }) as any;

async function meeting(lines: string[], project?: number | null) {
  const s = await repo.createSession("electron", "meeting", "Zoom", project);
  for (let i = 0; i < lines.length; i++) {
    await repo.insertTurn({ session_id: s.id, session_speaker_label: i % 2 ? "r0" : "me", text: lines[i], start_ts: i * 3, end_ts: i * 3 + 2, abs_start: `2026-12-11T10:00:${String(i * 3).padStart(2, "0")}.000Z` });
  }
  return s.id as number;
}
const convOf = async (sid: number) => (await store.q<any>("SELECT id, project_id, project_auto FROM conversations WHERE session_id=?", [sid]))[0];

describe("live_assist: the cards shown during a meeting", () => {
  it("are saved with the session and listed for the meeting it became", async () => {
    await repo.putSettings({ transcript_lang: "hinglish" });
    const sid = await meeting(["Can you share the deck?", "Yes, after the call."]);
    const at = Date.parse("2026-12-11T10:00:03.000Z");
    const id = await live.insertLiveQuestion({ session_id: sid, at_ms: at, speaker: "Speaker 1", question: "Can you share the deck?", answer: "Yes, right after the call.", points: ["Deck v3 is final"], sources: [{ conversationId: null, title: "Launch sync", quote: "v3" }], confidence: 0.8 });
    await live.setLiveQuestionDismissed(id);
    await extraction.processSession(sid, engine());
    const cid = (await convOf(sid)).id;
    const byConv = await live.conversationLiveQuestions(cid);
    expect(byConv).toHaveLength(1);
    expect(byConv[0]).toMatchObject({ id, question: "Can you share the deck?", points: ["Deck v3 is final"], dismissed: true, confidence: 0.8 });
    expect(byConv[0].sources[0]).toEqual({ conversationId: null, title: "Launch sync", quote: "v3" });
    expect(await live.sessionLiveQuestions(sid)).toHaveLength(1);
    expect(await live.conversationLiveQuestions(987654)).toEqual([]);
  });
});

describe("live translation and the post-meeting pass", () => {
  it("lines translated live keep their spoken text and aren't translated again after the meeting", async () => {
    await repo.putSettings({ transcript_lang: "english" });
    const sid = await meeting(["kal tak ho jayega kya bhai", "haan, theek hai bhai", "The deck is ready."]);
    const rows = await store.q<any>("SELECT id, text FROM turns WHERE session_id=? ORDER BY id", [sid]);
    await live.storeLiveTranslations([{ id: rows[0].id, text: "Will it be done by tomorrow, brother?" }]);
    // A second live store of the same line is ignored (text_orig is already set).
    await live.storeLiveTranslations([{ id: rows[0].id, text: "something else" }]);
    const translate = vi.fn(async (t: string[]) => t.map((x) => (x.startsWith("haan") ? "yes, okay brother" : x)));
    const r = await translation.translateSession(sid, { id: "agent:codex", translate } as any);
    expect(translate).toHaveBeenCalledTimes(1);
    expect(translate.mock.calls[0][0]).toEqual(["haan, theek hai bhai", "The deck is ready."]);
    expect(r.translated).toBe(1);
    const after = await store.q<any>("SELECT text, text_orig FROM turns WHERE session_id=? ORDER BY id", [sid]);
    expect(after[0]).toEqual({ text: "Will it be done by tomorrow, brother?", text_orig: "kal tak ho jayega kya bhai" });
    expect(after[1].text_orig).toBe("haan, theek hai bhai");
    await repo.putSettings({ transcript_lang: "hinglish" });
  });
});

describe("the project picked before recording", () => {
  let mantis = 0, orion = 0;
  const lines = ["Let's go over the Mantis pricing, the Mantis dashboard and the Mantis API.", "Sure — pricing first, then the dashboard and the API."];
  beforeAll(async () => {
    mantis = await repo.createProject("Mantis");
    await repo.updateProject(mantis, { terms: [{ canonical: "pricing", heardAs: [] }, { canonical: "dashboard", heardAs: [] }, { canonical: "API", heardAs: [] }] } as any);
    orion = await repo.createProject("Orion");
  });

  it("Auto keeps today's behaviour: Sutra maps the meeting itself", async () => {
    const sid = await meeting(lines);
    expect(await repo.sessionProjectChoice(sid)).toBeUndefined();
    await extraction.processSession(sid, engine());
    expect(await convOf(sid)).toMatchObject({ project_id: mantis, project_auto: 1 });
  });

  it("a chosen project maps the meeting and skips the guess", async () => {
    const sid = await meeting(lines, orion);
    expect(await repo.sessionProjectChoice(sid)).toBe(orion);
    await extraction.processSession(sid, engine());
    expect(await convOf(sid)).toMatchObject({ project_id: orion, project_auto: 0 });
  });

  it("\"No project\" stays unmapped even when the words match a project", async () => {
    const sid = await meeting(lines, null);
    expect(await repo.sessionProjectChoice(sid)).toBeNull();
    await extraction.processSession(sid, engine());
    expect(await convOf(sid)).toMatchObject({ project_id: null, project_auto: 0 });
  });

  it("a change mid-recording is what the notes use; back to Auto works too", async () => {
    const sid = await meeting(lines, orion);
    await repo.setSessionProject(sid, mantis);
    await extraction.processSession(sid, engine());
    expect(await convOf(sid)).toMatchObject({ project_id: mantis, project_auto: 0 });
    const sid2 = await meeting(lines, orion);
    await repo.setSessionProject(sid2, undefined);
    expect(await repo.sessionProjectChoice(sid2)).toBeUndefined();
    await extraction.processSession(sid2, engine());
    expect(await convOf(sid2)).toMatchObject({ project_id: mantis, project_auto: 1 });
  });

  it("an explicit answer to the after-meeting question still wins", async () => {
    const sid = await meeting(lines);
    await extraction.processSession(sid, engine(), orion);
    expect(await convOf(sid)).toMatchObject({ project_id: orion, project_auto: 0 });
  });

  it("suggests the project the meeting names, else the one used in the last 2 hours, else Auto", async () => {
    const list = await repo.listProjects();
    expect(projects.suggestFromMeeting({ title: "Mantis weekly — Google Meet", app: "Google Chrome" }, list as any)).toBe(mantis);
    expect(projects.suggestFromMeeting({ app: "Zoom" }, list as any)).toBeNull();
    expect(projects.suggestFromMeeting({ title: "Orion launch" }, [{ id: 1, name: "Zoom" }, ...list] as any)).toBe(orion);
    const viaMeeting = await projects.defaultProjectChoice({ title: "Orion launch" });
    expect(viaMeeting).toEqual({ choice: orion, why: "meeting" });
    // The sessions above picked Orion / Mantis moments ago: the newest is the default.
    const recent = await projects.defaultProjectChoice({ app: "Zoom" });
    expect(recent.why).toBe("recent");
    expect(await projects.defaultProjectChoice({ app: "Zoom" }, Date.now() + 3 * 3600_000)).toEqual({ choice: "auto", why: "auto" });
    expect(projects.choiceToSession("auto")).toBeUndefined();
    expect(projects.choiceToSession(null)).toBeNull();
    expect(projects.sessionToChoice(undefined)).toBe("auto");
  });
});
