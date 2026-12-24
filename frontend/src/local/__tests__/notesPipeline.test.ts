// The notes pipeline through the REAL extraction → repo → graph path on an in-memory SQLite: re-running a
// meeting's notes is idempotent (graph counts, evidence, action items the user ticked off), failures are
// recorded and backed off, empty notes are failures, deleting a meeting cleans the graph, and English
// mode's transcript translation runs once per line in a few batches after the notes.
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
beforeAll(async () => {
  repo = await import("../repo");
  extraction = await import("../extraction");
  translation = await import("../translation");
});

const NOTES = {
  title: "Launch sync", subtitle: null, summary: "We agreed to ship Mantis on Friday.", facts: ["Mantis ships Friday"], decisions: ["Ship Friday"],
  open_questions: [], importance_score: 0.7, type_tags: [], is_meeting: true, events: [], speaker_names: [],
  action_items: [{ text: "Write the release notes", owner: "Priya", due: null }, { text: "Book the demo room", owner: null, due: null }],
  entities: [{ name: "Mantis", type: "project", description: "" }, { name: "Priya", type: "person", description: "" }],
  relations: [{ src: "Priya", dst: "Mantis", relation: "works on" }],
};
const engine = (reply: any = NOTES) => ({ id: "agent:claude", canEmbed: false, extract: vi.fn(async () => reply) }) as any;

async function meeting(lines: string[] = ["Priya, can you write the release notes for Mantis?", "Sure, I'll do it today."]) {
  const s = await repo.createSession("electron", "meeting", "Zoom");
  for (let i = 0; i < lines.length; i++) await repo.insertTurn({ session_id: s.id, session_speaker_label: i % 2 ? "r0" : "me", text: lines[i], start_ts: i * 3, end_ts: i * 3 + 2, abs_start: `2026-10-01T10:00:0${i}.000Z` });
  const { segmentSession } = await import("../segmentation");
  const [cid] = await segmentSession(s.id);
  return { sid: s.id, cid };
}
const entity = async (name: string) => (await store.q<any>("SELECT * FROM entities WHERE canonical_name=?", [name]))[0];

describe("re-extracting a meeting is idempotent", () => {
  it("counts its entities and edge once, keeps evidence compact, and keeps what the user did to action items", async () => {
    const { cid } = await meeting();
    await extraction.extractConversation(cid, engine());
    const before = await entity("Mantis");
    const done = (await store.q<any>("SELECT id FROM action_items WHERE source_conversation=? AND text LIKE 'Write%'", [cid]))[0];
    await repo.setActionStatus(done.id, "done");
    await store.run("UPDATE action_items SET generated_draft='Hi team' WHERE id=?", [done.id]);

    // The same notes again, with the item reworded only in case/punctuation.
    await extraction.extractConversation(cid, engine({ ...NOTES, action_items: [{ text: "write the release notes.", owner: "priya", due: null }, ...NOTES.action_items.slice(1)] }));
    await extraction.extractConversation(cid, engine());
    const after = await entity("Mantis");
    expect(after.mention_count).toBe(before.mention_count);
    const edges = await store.q<any>("SELECT weight, evidence FROM edges");
    expect(edges).toHaveLength(1);
    expect(edges[0].weight).toBe(1);
    const ev = JSON.parse(edges[0].evidence);
    expect(ev).toHaveLength(1);
    expect(ev[0].conversation_id).toBe(cid);
    expect(ev[0].turn_ids.length).toBeLessThanOrEqual(5);
    const actions = await store.q<any>("SELECT text, status, generated_draft FROM action_items WHERE source_conversation=? ORDER BY id", [cid]);
    expect(actions.map((a: any) => a.status)).toEqual(["done", "open"]);
    expect(actions[0].generated_draft).toBe("Hi team");
    expect((await repo.conversationDetail(cid))?.conversation.status).toBe("done");
  });

  it("a second meeting mentioning the same entity counts it once more", async () => {
    const before = (await entity("Mantis")).mention_count;
    const { cid } = await meeting();
    await extraction.extractConversation(cid, engine());
    await extraction.extractConversation(cid, engine());
    expect((await entity("Mantis")).mention_count).toBe(before + 1);
    expect((await store.q<any>("SELECT weight FROM edges"))[0].weight).toBe(2);
  });
});

describe("failed notes", () => {
  it("blank notes for a real conversation are a failure, recorded with why", async () => {
    const long = Array.from({ length: 12 }, (_, i) => `Line ${i} about the quarterly planning budget review and hiring.`);
    const { sid, cid } = await meeting(long);
    const r = await extraction.processSession(sid, engine({ ...NOTES, summary: "", facts: [], decisions: [], action_items: [] }));
    expect(r.failed).toBe(1);
    const c = (await repo.conversationDetail(cid))!.conversation as any;
    expect(c.status).toBe("failed");
    expect(c.fail_reason).toMatch(/empty notes/);
    expect(c.fail_count).toBe(1);
    expect(c.last_attempt_at).toBeTruthy();
    expect(await repo.conversationMemoryId(cid)).toBeNull();
    expect((await repo.failedConversations()).map((f) => f.id)).toContain(cid);

    // Launch-time recovery backs off (failed under an hour ago); a manual retry always runs and clears it.
    const p = engine();
    await extraction.reprocessIncomplete(p);
    expect(p.extract).not.toHaveBeenCalled();
    const all = await extraction.retryAllFailed(engine());
    expect(all.recovered).toBeGreaterThanOrEqual(1);
    const ok = (await repo.conversationDetail(cid))!.conversation as any;
    expect([ok.status, ok.fail_reason, ok.fail_count]).toEqual(["done", null, 0]);
  });

  it("autoRetryAllowed: gives up after 3 failures, waits an hour after one", () => {
    const now = Date.parse("2026-10-01T12:00:00Z");
    expect(repo.autoRetryAllowed({ fail_count: 0, last_attempt_at: null }, now)).toBe(true);
    expect(repo.autoRetryAllowed({ fail_count: 1, last_attempt_at: "2026-10-01 11:30:00" }, now)).toBe(false);
    expect(repo.autoRetryAllowed({ fail_count: 2, last_attempt_at: "2026-10-01 10:30:00" }, now)).toBe(true);
    expect(repo.autoRetryAllowed({ fail_count: 3, last_attempt_at: "2026-09-01 10:30:00" }, now)).toBe(false);
  });

  it("notes-ready fires as soon as the notes are saved, before the rest of processing", async () => {
    const { sid, cid } = await meeting();
    const seen: string[] = [];
    const target = new EventTarget();
    (globalThis as any).window = target;
    target.addEventListener(extraction.NOTES_READY_EVENT, (e: any) => seen.push(`ready:${e.detail.conversationId}:${e.detail.sessionId}`));
    target.addEventListener("sutra:data", () => seen.push("data"));
    try {
      await extraction.processSession(sid, engine());
    } finally { delete (globalThis as any).window; }
    expect(seen[0]).toBe(`ready:${cid}:${sid}`);
    expect(seen).toContain("data");
  });
});

describe("deleting a meeting", () => {
  it("takes its evidence off the graph, drops entities nothing else mentions, and its training rows", async () => {
    const { cid } = await meeting(["Only Zephyr comes up here.", "Yes, Zephyr."]);
    await extraction.extractConversation(cid, engine({ ...NOTES, entities: [{ name: "Zephyr", type: "project", description: "" }, { name: "Mantis", type: "project", description: "" }], relations: [{ src: "Zephyr", dst: "Mantis", relation: "depends on" }] }));
    const mantisBefore = (await entity("Mantis")).mention_count;
    const s = await store.run("INSERT INTO training_samples(conversation_id, transcript) VALUES(?, 'x')", [cid]);
    await store.run("INSERT INTO training_extraction(sample_id, extraction_raw) VALUES(?, '{}')", [s.lastId]);
    await repo.deleteConversation(cid);
    expect(await entity("Zephyr")).toBeUndefined();
    expect((await entity("Mantis")).mention_count).toBe(mantisBefore - 1);
    expect(await store.q("SELECT 1 FROM edges WHERE relation='depends_on'")).toHaveLength(0);
    expect(await store.q("SELECT 1 FROM training_samples WHERE conversation_id=?", [cid])).toHaveLength(0);
    expect(await store.q("SELECT 1 FROM training_extraction WHERE sample_id=?", [s.lastId])).toHaveLength(0);
    expect(await store.q("SELECT 1 FROM conversations WHERE id=?", [cid])).toHaveLength(0);
  });
});

describe("English mode translation after the notes", () => {
  it("batches by characters, keeps every line, translates each line once", async () => {
    expect(translation.batchByChars(["aaaa", "bbbb", "cccc"], 10)).toEqual([[0, 1], [2]]);
    expect(translation.batchByChars(["x".repeat(50), "y"], 10)).toEqual([[0], [1]]);
    await repo.putSettings({ transcript_lang: "english" });
    const { sid } = await meeting(["kal milte hain theek hai", "Sounds good, see you then.", "हम कल मिलेंगे"]);
    const translate = vi.fn(async (t: string[]) => t.map((x) => (x.startsWith("kal") ? "see you tomorrow, okay" : x)));
    const p = { id: "agent:codex", translate } as any;
    const r = await translation.translateSession(sid, p);
    expect(translate).toHaveBeenCalledTimes(1);
    expect(translate.mock.calls[0][0]).toEqual(["kal milte hain theek hai", "Sounds good, see you then.", "हम कल मिलेंगे"]);
    expect(r.translated).toBe(1);
    const rows = await store.q<any>("SELECT text, text_orig FROM turns WHERE session_id=? ORDER BY id", [sid]);
    expect(rows.map((x: any) => x.text)).toEqual(["see you tomorrow, okay", "Sounds good, see you then.", "हम कल मिलेंगे"]);
    expect(rows[0].text_orig).toBe("kal milte hain theek hai");
    // Again: translated and already-English lines aren't sent twice; the one the engine left as it was is retried.
    translate.mockClear();
    await translation.translateSession(sid, p);
    expect(translate.mock.calls[0][0]).toEqual(["हम कल मिलेंगे"]);
    // An engine error ends the pass without losing anything.
    const broken = { id: "agent:codex", translate: vi.fn(async () => { throw new Error("signed out"); }) } as any;
    expect((await translation.translateSession(sid, broken)).error).toMatch(/signed out/);
    await repo.putSettings({ transcript_lang: "hinglish" });
  });
});

describe("transcript clean-up", () => {
  it("stops at the first engine error, and only marks a meeting cleaned when a line changed", async () => {
    const { refinement } = { refinement: await import("../refinement") };
    await repo.putSettings({ transcript_lang: "english" });
    const { cid } = await meeting(["kal milte hain", "theek hai bhai"]);
    const broken = { id: "agent:claude", canEmbed: false, refine: vi.fn(async () => { throw new Error("You're signed out"); }), translate: vi.fn(), extract: vi.fn() } as any;
    const r1 = await refinement.cleanConversation(cid, broken);
    expect(r1).toMatchObject({ ok: false, reason: "error" });
    expect(broken.refine).toHaveBeenCalledTimes(1);
    expect((await repo.conversationDetail(cid))!.conversation.refined).toBe(false);

    const same = { ...broken, refine: vi.fn(async (t: string[]) => t) };
    expect(await refinement.cleanConversation(cid, same)).toMatchObject({ ok: false, reason: "unchanged" });
    expect((await repo.conversationDetail(cid))!.conversation.refined).toBe(false);

    // English mode: ONE refine call per batch (it translates), translate only for lines left in Devanagari.
    const good = { ...broken, refine: vi.fn(async (t: string[]) => t.map((x) => (x.startsWith("kal") ? "see you tomorrow" : "ठीक है"))),
      translate: vi.fn(async (t: string[]) => t.map(() => "okay brother")), extract: vi.fn(async () => NOTES) };
    const r3 = await refinement.cleanConversation(cid, good);
    expect(r3).toMatchObject({ ok: true, refinedTurns: 2 });
    expect(good.refine).toHaveBeenCalledTimes(1);
    expect(good.refine.mock.calls[0][1]).toMatchObject({ mode: "english" });
    expect(good.translate).toHaveBeenCalledWith(["theek hai bhai"]);
    const d = (await repo.conversationDetail(cid))!;
    expect(d.conversation.refined).toBe(true);
    await repo.putSettings({ transcript_lang: "hinglish" });
  });
});
