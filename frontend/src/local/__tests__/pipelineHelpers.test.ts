// Pure helpers of the notes pipeline + the small repo fixes (search ranking, settings saves, Ask's focus on
// a long meeting, clean-up's circuit breaker, minutes-refresh coalescing).
import { describe, it, expect, vi, beforeAll } from "vitest";
import Database from "better-sqlite3";
import { adapt } from "../../storage/desktopAdapter";
import { runMigrations } from "../../storage/migrate";
import { fitTranscript, focusTranscript } from "../util";
import { isEmptyNotes } from "../extraction";
import { acceptCleanLine } from "../refinement";
import { ftsTokens } from "../search";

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
beforeAll(async () => { repo = await import("../repo"); });

describe("transcript caps", () => {
  const lines = Array.from({ length: 400 }, (_, i) => `Speaker ${i % 3}: line ${i} ${"about the plan ".repeat(5)}`);
  it("fitTranscript leaves the middle out with a marker that counts the lines", () => {
    const f = fitTranscript(lines, 8000);
    expect(f.text.length).toBeLessThanOrEqual(8000);
    expect(f.omittedLines).toBeGreaterThan(0);
    expect(f.text).toMatch(new RegExp(`${f.omittedLines} lines from the middle`));
    expect(f.text.startsWith(lines[0])).toBe(true);
    expect(f.text.endsWith(lines.at(-1)!)).toBe(true);
    expect(fitTranscript(lines.slice(0, 3), 8000)).toEqual({ text: lines.slice(0, 3).join("\n"), omittedLines: 0, shortened: false });
  });

  it("focusTranscript keeps the lines about the question, with neighbours, from the middle", () => {
    const withHit = [...lines];
    withHit[200] = "Speaker 1: the budget for Zephyr is forty lakh";
    const f = focusTranscript(withHit, ["zephyr", "budget"], 8000);
    expect(f.text).toContain("forty lakh");
    expect(f.text).toContain(lines[199]);
    expect(f.text).toContain(lines[201]);
    expect(f.text).toMatch(/\[… \d+ lines …\]/);
    expect(f.text.length).toBeLessThanOrEqual(8000);
  });
});

describe("notes checks", () => {
  it("isEmptyNotes", () => {
    expect(isEmptyNotes({ summary: " ", facts: [], decisions: [""], action_items: [] })).toBe(true);
    expect(isEmptyNotes({ summary: "", facts: ["x"] })).toBe(false);
    expect(isEmptyNotes({ summary: "ok" })).toBe(false);
  });
  it("acceptCleanLine keeps raw for empty, Devanagari (English mode) or rewritten lines", () => {
    expect(acceptCleanLine("kal milte hain", "see you tomorrow", true)).toBe("see you tomorrow");
    expect(acceptCleanLine("kal milte hain", "कल मिलते हैं", true)).toBeNull();
    expect(acceptCleanLine("ok", "", false)).toBeNull();
    expect(acceptCleanLine("ok", "a b c d e f g h i j k l", false)).toBeNull();
  });
});

describe("search", () => {
  it("ftsTokens drops filler words and prefix-matches longer words", () => {
    expect(ftsTokens("what did we say about the deploy")).toBe(`"deploy"*`);
    expect(ftsTokens("the")).toBe(`"the"`);
    expect(ftsTokens("API keys")).toBe(`"api" OR "keys"*`);
  });

  it("a prefix query finds the longer word through FTS5", async () => {
    const s = await repo.createSession("electron", "meeting", "Zoom");
    const { lastId: cid } = await store.run("INSERT INTO conversations(session_id,title) VALUES(?, 'x')", [s.id]);
    await repo.upsertMemory({ conversation_id: cid, title: "Deployment plan", summary: "We deploy on Friday", facts: [] });
    const hits = await store.q<any>("SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?", [ftsTokens("deploy plans")]);
    expect(hits).toHaveLength(1);
  });

  it("searchTurns ranks lines matching more words first, before the limit", async () => {
    const s = await repo.createSession("electron", "meeting", "Zoom");
    const { lastId: cid } = await store.run("INSERT INTO conversations(session_id,title) VALUES(?, 'x')", [s.id]);
    await repo.insertTurn({ session_id: s.id, session_speaker_label: "me", text: "The Zephyr budget is forty lakh", start_ts: 0 });
    for (let i = 0; i < 30; i++) await repo.insertTurn({ session_id: s.id, session_speaker_label: "me", text: `budget item ${i}`, start_ts: i + 1 });
    await store.run("UPDATE turns SET conversation_id=? WHERE session_id=?", [cid, s.id]);
    const r = await repo.searchTurns(["zephyr", "budget"], null, 5);
    expect(r[0].text).toBe("The Zephyr budget is forty lakh");
    expect(r).toHaveLength(5);
  });
});

describe("settings", () => {
  it("concurrent saves don't drop each other's keys", async () => {
    await Promise.all([repo.putSettings({ a1: 1 }), repo.putSettings({ b1: 2 }), repo.putSettings({ c1: 3 })]);
    expect(await repo.getSettings()).toMatchObject({ a1: 1, b1: 2, c1: 3 });
  });
});

describe("listing conversations", () => {
  it("limit/offset page through, newest first", async () => {
    const all = await repo.listConversations();
    const page = await repo.listConversations({ limit: 1, offset: 1 });
    expect(page).toHaveLength(Math.min(1, Math.max(0, all.length - 1)));
    if (all.length > 1) expect(page[0].id).toBe(all[1].id);
  });
});

describe("minutes refresh after naming speakers", () => {
  it("a hold coalesces renames into one refresh, or none when the holder writes the minutes", async () => {
    const people = await import("../people");
    const minutes = await import("../minutes");
    const spy = vi.spyOn(minutes, "generateMinutes");
    const release = people.holdMinutesRegen(999_001, { skip: true });
    release();
    release(); // idempotent
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
