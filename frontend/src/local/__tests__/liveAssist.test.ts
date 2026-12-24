// Live assist engine with fakes (no AI, no DB): coalescing and rate limiting of the "asked" call, the
// schema validation and confidence gate, live translation batching and storage, the engine pausing on
// quota, and chat — all without ever throwing into the recorder.
import { describe, it, expect, vi } from "vitest";
import { Coalescer, EngineGate, LiveAssistEngine, MIN_GAP_MS, classifyFailure, sameQuestion, turnKey, type LiveAssistDeps } from "../liveAssist";
import { ASKED_SCHEMA, SHOW_CONFIDENCE, alreadyIn, parseTranslations, shouldShowAsked, validateAsked } from "../liveAssistPrompts";

/** A clock and timers the test moves by hand. */
function fakeTime(start = 1_000_000) {
  let now = start;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let id = 0;
  return {
    now: () => now,
    schedule: (fn: () => void, ms: number) => { const t = { at: now + ms, fn, id: ++id }; timers.push(t); return () => { timers = timers.filter((x) => x.id !== t.id); }; },
    async advance(ms: number) {
      now += ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        due.fn();
        await flush();
      }
      await flush();
    },
  };
}
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
/** A promise the test resolves. */
function deferred<T = void>() { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const p = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }

describe("Coalescer — one in flight, newest wins, a minimum gap unless the name was said", () => {
  it("runs one job at a time and only the newest offer made while it ran", async () => {
    const t = fakeTime();
    const jobs: { item: string; d: { p: Promise<void>; resolve: (v: void) => void } }[] = [];
    const c = new Coalescer<string>((item) => { const d = deferred<void>(); jobs.push({ item, d }); return d.p; }, { minGapMs: 0, now: t.now, schedule: t.schedule });
    c.offer("a");
    await flush();
    c.offer("b"); c.offer("c"); c.offer("d");
    await flush();
    expect(jobs.map((j) => j.item)).toEqual(["a"]);
    jobs[0].d.resolve();
    await flush();
    expect(jobs.map((j) => j.item)).toEqual(["a", "d"]);
  });

  it("waits out the gap between calls, and the name skips it", async () => {
    const t = fakeTime();
    const ran: string[] = [];
    const c = new Coalescer<string>(async (item) => { ran.push(item); }, { minGapMs: MIN_GAP_MS, now: t.now, schedule: t.schedule });
    c.offer("first");
    await flush();
    expect(ran).toEqual(["first"]);
    c.offer("too soon");
    await t.advance(5_000);
    expect(ran).toEqual(["first"]);
    c.offer("newer"); // replaces "too soon" while waiting
    await t.advance(15_000);
    expect(ran).toEqual(["first", "newer"]);
    c.offer("Aditya, can you…", true); // the user's name: no gap
    await flush();
    expect(ran).toEqual(["first", "newer", "Aditya, can you…"]);
  });

  it("drops what's waiting while not allowed (engine paused, Live assist off)", async () => {
    const t = fakeTime();
    let allowed = false;
    const ran: string[] = [];
    const c = new Coalescer<string>(async (i) => { ran.push(i); }, { minGapMs: 0, now: t.now, schedule: t.schedule, allowed: () => allowed });
    c.offer("x");
    await flush();
    allowed = true;
    await t.advance(60_000);
    expect(ran).toEqual([]);
    c.offer("y");
    await flush();
    expect(ran).toEqual(["y"]);
  });
});

describe("the asked answer: schema and confidence gate", () => {
  const good = { directed_at_me: true, question: "Can you send the deck?", answer: "Yes, I'll send it after the call.", points: ["Deck v3 is final", "a", "b", "c", "d"], sources: [{ conversationId: 12, title: "Launch sync", quote: "deck v3 approved" }, { conversationId: 99, title: "Made up", quote: "x" }], confidence: 0.82 };
  it("accepts the schema's shape, caps points, unlinks unknown sources", () => {
    const r = validateAsked(good, new Set([12]))!;
    expect(r.points).toHaveLength(4);
    expect(r.sources.map((s) => s.conversationId)).toEqual([12, null]);
    expect(shouldShowAsked(r)).toBe(true);
    expect(ASKED_SCHEMA.schema.required).toEqual(["directed_at_me", "question", "answer", "points", "sources", "confidence"]);
  });
  it("rejects the wrong shape", () => {
    expect(validateAsked(null)).toBeNull();
    expect(validateAsked({ ...good, directed_at_me: "yes" })).toBeNull();
    expect(validateAsked({ ...good, points: "x" })).toBeNull();
    expect(validateAsked({ ...good, confidence: "high" })).toBeNull();
  });
  it("shows only questions for the user at confidence ≥ 0.6, with an answer", () => {
    expect(shouldShowAsked(validateAsked({ ...good, confidence: SHOW_CONFIDENCE - 0.01 }))).toBe(false);
    expect(shouldShowAsked(validateAsked({ ...good, confidence: SHOW_CONFIDENCE }))).toBe(true);
    expect(shouldShowAsked(validateAsked({ ...good, directed_at_me: false }))).toBe(false);
    expect(shouldShowAsked(validateAsked({ ...good, answer: "" }))).toBe(false);
    expect(validateAsked({ ...good, confidence: 7 })!.confidence).toBe(1);
  });
  it("the same question asked again is recognised", () => {
    expect(sameQuestion("Can you send the deck by Friday?", "Could you send over the deck by Friday")).toBe(true);
    expect(sameQuestion("Can you send the deck?", "What is the budget for Q3?")).toBe(false);
  });
});

describe("translation helpers", () => {
  it("knows when a line is already in the target language", () => {
    expect(alreadyIn("The deck is ready.", "english")).toBe(true);
    expect(alreadyIn("kal tak ho jayega kya bhai", "english")).toBe(false);
    expect(alreadyIn("यह कब तक होगा?", "english")).toBe(false);
    expect(alreadyIn("यह कब तक होगा?", "devanagari")).toBe(true);
    expect(alreadyIn("The deck is ready.", "devanagari")).toBe(false);
    expect(alreadyIn("kal tak ho jayega kya", "hinglish")).toBe(true);
  });
  it("parses 1:1 answers, strips echoed numbers, keeps the original for a blank", () => {
    expect(parseTranslations({ translations: ["1. hello", ""] }, ["namaste", "x"])).toEqual(["hello", "x"]);
    expect(parseTranslations({ translations: ["only one"] }, ["a", "b"])).toBeNull();
  });
});

describe("engine health", () => {
  it("classifies failures: quota / signed out / missing pause; others are transient", () => {
    expect(classifyFailure(new Error("Claude Code is out of quota: usage limit reached"))).toBe("quota");
    expect(classifyFailure(new Error("Codex isn't signed in."))).toBe("signed_out");
    expect(classifyFailure(new Error("No AI engine is connected. Connect an AI engine in Settings."))).toBe("missing");
    expect(classifyFailure(new Error("Claude Code took too long."))).toBe("transient");
  });
  it("backs off 1, 2, 4 minutes; a success clears it", () => {
    const t = fakeTime();
    const g = new EngineGate(t.now);
    g.fail("quota");
    expect(g.canCall()).toBe(false);
    void t.advance(60_000);
    expect(g.canCall()).toBe(true);
    g.fail("quota");
    void t.advance(60_000);
    expect(g.canCall()).toBe(false);
    void t.advance(60_000);
    expect(g.canCall()).toBe(true);
    expect(g.ok()).toBe(true);
    expect(g.reason).toBeNull();
  });
});

// ---- the engine end to end, with a fake provider ---------------------------------------------------

const ASKED = { directed_at_me: true, question: "Can you share the deck?", answer: "Yes — I'll share deck v3 right after this call.", points: ["Deck v3 was approved last week"], sources: [{ conversationId: 3, title: "Launch sync", quote: "v3 approved" }], confidence: 0.9 };
const at = (s: number) => new Date(Date.UTC(2026, 11, 11, 10, 0, s)).toISOString();
const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);

function engine(over: { extract?: (schema: any, sys: string, user: string, opts?: any) => Promise<any>; chat?: (...a: any[]) => Promise<any> } = {}, deps: Partial<LiveAssistDeps> = {}) {
  const t = fakeTime(T0 + 60_000);
  const extract = vi.fn(over.extract ?? (async (schema: any, _s: string, user: string) => (schema.name === "live_asked" ? ASKED : { translations: user.split("\n").map((l) => `EN:${l.replace(/^\d+\.\s*/, "")}`) })));
  const chat = vi.fn(over.chat ?? (async () => ({ answer: "Two decisions so far.", citations: [] })));
  const provider = { id: "agent:claude", extract, chat } as any;
  const saved: any[] = [];
  const stored: any[] = [];
  const e = new LiveAssistEngine({
    provider: async () => provider, now: t.now, schedule: t.schedule,
    ownerPersonId: async () => 1,
    memory: async () => [{ conversationId: 3, title: "Launch sync", date: "2026-12-01", text: "Deck v3 approved." }],
    saveQuestion: async (c) => { saved.push(c); return saved.length; },
    storeTranslations: async (rows) => { stored.push(...rows); },
    persistTranslations: async (to) => to === "english",
    engineLabel: () => "Claude Code",
    ...deps,
  });
  return { e, t, extract, chat, saved, stored };
}

describe("LiveAssistEngine", () => {
  it("one AI call for a question from someone else; shown, saved, and announced", async () => {
    const { e, extract, saved } = engine();
    const cards: string[] = [];
    e.onCard((c) => cards.push(c.question));
    e.begin(42, T0);
    e.configure({ assist: true, userName: "Aditya" });
    e.addTurns([
      { id: 1, session_speaker_label: "me", text: "Can you all hear me?", abs_start: at(1) },
      { id: 2, session_speaker_label: "r0", text: "Yes. Aditya, can you share the deck?", abs_start: at(5) },
    ]);
    await flush(); await flush();
    expect(extract).toHaveBeenCalledTimes(1);
    const [schema, , user, opts] = extract.mock.calls[0];
    expect(schema.name).toBe("live_asked");
    expect(opts).toEqual({ priority: "interactive" });
    expect(user).toContain("Aditya (me): Can you all hear me?");
    expect(user).toContain("[C3]");
    expect(e.snapshot().cards).toHaveLength(1);
    expect(e.snapshot().cards[0]).toMatchObject({ id: 1, speaker: "Speaker 1", engine: "Claude Code", atMs: T0 + 5000 });
    expect(saved[0]).toMatchObject({ session_id: 42, question: "Can you share the deck?" });
    expect(cards).toEqual(["Can you share the deck?"]);
  });

  it("below the confidence gate nothing is shown or saved", async () => {
    const { e, saved } = engine({ extract: async () => ({ ...ASKED, confidence: 0.4 }) });
    e.begin(1, T0); e.configure({ assist: true });
    e.addTurns([{ id: 5, session_speaker_label: "r0", text: "Can you share the deck?", abs_start: at(3) }]);
    await flush(); await flush();
    expect(e.snapshot().cards).toEqual([]);
    expect(saved).toEqual([]);
  });

  it("statements, the user's own questions, and Live assist off make no call", async () => {
    const { e, extract } = engine();
    e.begin(1, T0);
    e.addTurns([{ id: 1, session_speaker_label: "r0", text: "Can you share the deck?", abs_start: at(1) }]); // off
    e.configure({ assist: true });
    e.addTurns([
      { id: 2, session_speaker_label: "r0", text: "The release is tagged.", abs_start: at(2) },
      { id: 3, session_speaker_label: "me", text: "Can you share your screen?", abs_start: at(3) },
    ]);
    await flush();
    expect(extract).not.toHaveBeenCalled();
  });

  it("rate limited: a second question within 20 s waits; the newest one goes", async () => {
    const { e, t, extract } = engine();
    e.begin(1, T0); e.configure({ assist: true, userName: "Aditya" });
    e.addTurns([{ id: 1, session_speaker_label: "r0", text: "Can you share the deck?", abs_start: at(1) }]);
    await flush();
    e.addTurns([{ id: 2, session_speaker_label: "r1", text: "What's the budget?", abs_start: at(4) }]);
    e.addTurns([{ id: 3, session_speaker_label: "r1", text: "When can you start?", abs_start: at(6) }]);
    await flush();
    expect(extract).toHaveBeenCalledTimes(1);
    await t.advance(20_000);
    expect(extract).toHaveBeenCalledTimes(2);
    expect(extract.mock.calls[1][2]).toContain("Speaker 2: When can you start?");
    // The user's name skips the wait.
    e.addTurns([{ id: 4, session_speaker_label: "r0", text: "Aditya, thoughts on pricing?", abs_start: at(9) }]);
    await flush();
    expect(extract).toHaveBeenCalledTimes(3);
  });

  it("out of quota: one quiet notice, no more automatic calls until it recovers", async () => {
    const { e, t, extract } = engine({ extract: async () => { throw new Error("Claude Code is out of quota: usage limit reached"); } });
    e.begin(1, T0); e.configure({ assist: true, userName: "Aditya" });
    e.addTurns([{ id: 1, session_speaker_label: "r0", text: "Aditya, can you share the deck?", abs_start: at(1) }]);
    await flush(); await flush();
    expect(e.snapshot().paused?.reason).toBe("quota");
    e.addTurns([{ id: 2, session_speaker_label: "r0", text: "Aditya, and the budget?", abs_start: at(5) }]);
    await flush();
    expect(extract).toHaveBeenCalledTimes(1);
    e.engineRecovered(); // any AI call succeeded elsewhere
    expect(e.snapshot().paused).toBeNull();
    await t.advance(1);
    e.addTurns([{ id: 3, session_speaker_label: "r0", text: "Aditya, and the timeline?", abs_start: at(9) }]);
    await flush();
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it("never throws into the recorder, whatever the engine does", async () => {
    const { e } = engine({ extract: async () => { throw new Error("boom"); } }, { provider: async () => { throw new Error("no provider"); } });
    e.begin(1, T0); e.configure({ assist: true, translateTo: "english" });
    expect(() => e.addTurns([{ id: 1, session_speaker_label: "r0", text: "kal tak ho jayega kya bhai?", abs_start: at(1) }])).not.toThrow();
    expect(() => e.addTurns(null as any)).not.toThrow();
    await flush(); await flush();
    expect(e.snapshot().cards).toEqual([]);
  });

  it("translates each window's lines in one call, batches windows that land meanwhile, and stores them", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const calls: string[][] = [];
    const { e, stored } = engine({
      extract: async (_s, _sys, user) => {
        const lines = user.split("\n").map((l) => l.replace(/^\d+\.\s*/, ""));
        calls.push(lines);
        if (calls.length === 1) await gate;
        return { translations: lines.map((l) => `EN:${l}`) };
      },
    });
    e.begin(1, T0); e.configure({ translateTo: "english" });
    e.addTurns([
      { id: 1, session_speaker_label: "r0", text: "kal tak ho jayega kya bhai", abs_start: at(1) },
      { id: 2, session_speaker_label: "me", text: "The deck is ready.", abs_start: at(2) }, // already English: not sent
    ]);
    await flush();
    e.addTurns([{ id: 3, session_speaker_label: "r0", text: "theek hai, aap bhej do", abs_start: at(20) }]);
    e.addTurns([{ id: 4, session_speaker_label: "r1", text: "हम कल मिलेंगे", abs_start: at(35) }]);
    await flush();
    expect(calls).toEqual([["kal tak ho jayega kya bhai"]]);
    release();
    await flush(); await flush(); await flush();
    expect(calls[1]).toEqual(["theek hai, aap bhej do", "हम कल मिलेंगे"]);
    expect(e.snapshot().translations).toMatchObject({ "1": "EN:kal tak ho jayega kya bhai", "3": "EN:theek hai, aap bhej do", "4": "EN:हम कल मिलेंगे" });
    expect(stored.map((r) => r.id)).toEqual([1, 3, 4]);
  });

  it("doesn't write translations into the transcript when they aren't what the notes keep", async () => {
    const { e, stored } = engine({}, { persistTranslations: async () => false });
    e.begin(1, T0); e.configure({ translateTo: "devanagari" });
    e.addTurns([{ id: 1, session_speaker_label: "r0", text: "Please send the deck.", abs_start: at(1) }]);
    await flush(); await flush();
    expect(e.snapshot().translations["1"]).toBe("EN:Please send the deck.");
    expect(stored).toEqual([]);
  });

  it("chat: answers from the meeting so far, interactive, says which engine answered", async () => {
    const { e, chat } = engine();
    e.begin(1, T0);
    e.addTurns([{ id: 1, session_speaker_label: "r0", text: "We decided to ship Friday.", abs_start: at(1) }]);
    await e.ask("", { preset: "decided" });
    const [schema, , user, scope] = chat.mock.calls[0];
    expect(schema.name).toBe("live_chat");
    expect(scope).toMatchObject({ priority: "interactive" });
    expect(typeof scope.onDelta).toBe("function");
    expect(user).toContain("Speaker 1: We decided to ship Friday.");
    const msgs = e.snapshot().chat;
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[1]).toMatchObject({ text: "Two decisions so far.", engine: "Claude Code", pending: false });
  });

  it("chat streams: the pending answer grows (60 ms at a time), restarts on \"\", and a late piece never overwrites the answer", async () => {
    let onDelta!: (t: string) => void;
    let answer!: (v: unknown) => void;
    const { e, t } = engine({ chat: (_s: unknown, _sys: unknown, _u: unknown, scope: any) => { onDelta = scope.onDelta; return new Promise((r) => { answer = r; }); } });
    e.begin(1, T0);
    const asking = e.ask("What was decided?");
    await flush();
    const pending = () => e.snapshot().chat[1];
    expect(pending()).toMatchObject({ text: "", pending: true });
    onDelta("We");
    onDelta("We decided");
    expect(pending().text).toBe("");            // not every word re-renders the live view…
    await t.advance(60);
    expect(pending()).toMatchObject({ text: "We decided", pending: true }); // …the latest lands every 60 ms
    onDelta("");                                // the engine starts over (a retry or another engine)
    expect(pending().text).toBe("");
    onDelta("Ship Friday");
    answer({ answer: "Ship Friday.", citations: [] });
    await asking;
    onDelta("Ship Fri (late)");
    await t.advance(200);
    expect(pending()).toMatchObject({ text: "Ship Friday.", pending: false });
  });

  it("chat failure is a quiet message, not an exception", async () => {
    const { e } = engine({ chat: async () => { throw new Error("Codex isn't signed in."); } });
    e.begin(1, T0);
    await expect(e.ask("What did Priya say?")).resolves.toBeUndefined();
    expect(e.snapshot().chat[1]).toMatchObject({ error: true });
  });

  it("turnKey is the row id once stored", () => {
    expect(turnKey({ id: 7 })).toBe("7");
    expect(turnKey({ window_index: 2, start_ts: 1.5, session_speaker_label: "r0", text: "hi" })).toBe("2:1.5:r0:hi");
  });
});
