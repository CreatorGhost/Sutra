import { describe, expect, it } from "vitest";
import { dueLabel, overdue, partsSummary, partsText, speakerStats, topicTurns, turnSeconds, visibleActions } from "../meeting/model";
import { NO_FILTER, activeFilterCount, libraryGroups, libraryLabel, passesFilter, pinnedIds, searchLibrary, searchWords, snippetAround, togglePin } from "../library/model";
import { flatten, moveIndex, rankPalette, scoreText, type PaletteItem } from "../palette/model";
import { actionsFor, lastSpokeLabel, meetingsWith, ownedBy, peopleSummary } from "../people/model";
import { permissionSteps, readiness, readinessLabel } from "../ready/model";
import { initials, personColor } from "../ui/people";

const NOW = new Date(2026, 11, 11, 15, 0, 0); // Fri Dec 11 2026, local time
const iso = (y: number, m: number, d: number, h = 10) => new Date(y, m, d, h).toISOString();

describe("speaker stats", () => {
  it("measures talk time and shares that add to 100", () => {
    const s = speakerStats([
      { person_id: 1, person_name: "Farha", text: "a b c", start_ts: 0, end_ts: 30 },
      { session_speaker_label: "me", text: "x", start_ts: 30, end_ts: 40 },
      { person_id: 1, person_name: "Farha", text: "d", start_ts: 40, end_ts: 60 },
      { session_speaker_label: "r1", text: "y", start_ts: 60, end_ts: 70 },
    ]);
    expect(s.map((x) => x.name)).toEqual(["Farha", "Me", "Speaker 2"]);
    expect(s[0].seconds).toBe(50);
    expect(s[0].turns).toBe(2);
    expect(s.reduce((n, x) => n + x.pct, 0)).toBe(100);
    expect(s[1].me).toBe(true);
  });
  it("estimates from words when a turn has no times", () => {
    expect(turnSeconds({ text: "one two three four five" })).toBe(2);
    expect(turnSeconds({ text: "x", start_ts: 5, end_ts: 2 })).toBeCloseTo(0.4);
  });
});

describe("parts summary", () => {
  it("counts windows with text and pending parts once each", () => {
    const s = partsSummary([0, 0, 1, 3], [{ windowIndex: 2, failed: true }, { windowIndex: 4, failed: false }, { windowIndex: 2, failed: false }]);
    expect(s).toEqual({ total: 5, failed: 1, waiting: 1 });
    expect(partsText({ total: 14, failed: 2, waiting: 0 })).toBe("2 of 14 parts couldn't be transcribed");
    expect(partsText({ total: 3, failed: 0, waiting: 1 })).toBe("1 of 3 parts is waiting to be transcribed");
    expect(partsSummary([0, 1], [])).toBeNull();
  });
});

describe("topic times", () => {
  it("finds the first turn that shares the most words", () => {
    const turns = [{ text: "hello everyone" }, { text: "the redesign timeline for Acme is tight" }, { text: "budget review for the redesign next quarter" }];
    expect(topicTurns([{ heading: "Redesign timeline", points: ["Acme timeline is tight"] }, { heading: "Budget", points: ["review next quarter"] }, { heading: "Hiring" }], turns))
      .toEqual([1, 2, -1]);
  });
});

describe("actions", () => {
  it("puts open items first and can hide done ones", () => {
    const a = [{ text: "a", status: "done" }, { text: "b", status: "open" }];
    expect(visibleActions(a, false).map((x) => x.text)).toEqual(["b", "a"]);
    expect(visibleActions(a, true).map((x) => x.text)).toEqual(["b"]);
  });
  it("labels due dates", () => {
    expect(dueLabel("2026-12-11", NOW)).toBe("Today");
    expect(dueLabel("2026-12-12", NOW)).toBe("Tomorrow");
    expect(dueLabel("next Friday", NOW)).toBe("next Friday");
    expect(overdue("2026-12-01", NOW)).toBe(true);
    expect(overdue("2026-12-20", NOW)).toBe(false);
  });
});

describe("library", () => {
  it("groups by day", () => {
    expect(libraryLabel(iso(2026, 11, 11, 9), NOW)).toBe("Today");
    expect(libraryLabel(iso(2026, 11, 10), NOW)).toBe("Yesterday");
    expect(libraryLabel(iso(2026, 11, 8), NOW)).toBe("This week");
    expect(libraryLabel(iso(2026, 11, 2), NOW)).toBe("Last week");
    const g = libraryGroups([{ id: 1, started_at: iso(2026, 11, 11) }, { id: 2, started_at: iso(2026, 11, 11) }, { id: 3, started_at: iso(2026, 11, 10) }], NOW);
    expect(g.map((x) => [x.label, x.items.length])).toEqual([["Today", 2], ["Yesterday", 1]]);
  });
  it("filters by project, person, week and open actions", () => {
    const r = { id: 7, project_id: 2, participant_person_ids: [5], started_at: iso(2026, 11, 9) };
    const open = new Set([7]);
    expect(passesFilter(r, NO_FILTER, open, NOW)).toBe(true);
    expect(passesFilter(r, { ...NO_FILTER, projectId: 3 }, open, NOW)).toBe(false);
    expect(passesFilter(r, { ...NO_FILTER, personId: 5, thisWeek: true, openActions: true }, open, NOW)).toBe(true);
    expect(passesFilter(r, { ...NO_FILTER, openActions: true }, new Set(), NOW)).toBe(false);
    expect(passesFilter({ ...r, started_at: iso(2026, 10, 1) }, { ...NO_FILTER, thisWeek: true }, open, NOW)).toBe(false);
    expect(activeFilterCount({ projectId: 1, personId: null, thisWeek: true, openActions: false })).toBe(2);
  });
  it("searches notes first, then what was said", () => {
    const rows = [{ id: 1, title: "Budget review" }, { id: 2, title: "Standup" }, { id: 3, title: "Retro" }];
    const hits = searchLibrary(rows, "budget", new Map([[3, "we went over budget"]]));
    expect(hits.map((h) => h.row.id)).toEqual([1, 3]);
    expect(hits[1].snippet).toBe("we went over budget");
    expect(searchWords("The Acme, demo!")).toEqual(["the", "acme", "demo"]);
    expect(snippetAround("a".repeat(100) + " budget " + "b".repeat(100), ["budget"], 10)).toMatch(/^…a+ budget b+…$/);
  });
  it("keeps pins tidy", () => {
    expect(pinnedIds({ pinned_meetings: [3, "4", 3, -1, "x"] })).toEqual([3, 4]);
    expect(togglePin([3, 4], 5)).toEqual([5, 3, 4]);
    expect(togglePin([3, 4], 3)).toEqual([4]);
  });
});

describe("palette ranking", () => {
  const items: PaletteItem[] = [
    { id: "a:rec", group: "Actions", label: "Start recording", keywords: "record mic new", suggested: true },
    { id: "a:ask", group: "Actions", label: "Ask Sutra", suggested: true },
    { id: "m:1", group: "Meetings", label: "Sprint planning with Farha", boost: 2 },
    { id: "m:2", group: "Meetings", label: "Planning review", boost: 1 },
    { id: "p:1", group: "People", label: "Farha Khan" },
    { id: "s:intel", group: "Settings", label: "Intelligence", keywords: "ai engine model" },
  ];
  it("scores prefixes above word starts above substrings", () => {
    expect(scoreText("Planning review", "plan")).toBeGreaterThan(scoreText("Sprint planning", "plan"));
    expect(scoreText("Sprint planning", "plan")).toBeGreaterThan(scoreText("Explanation", "plan"));
    expect(scoreText("Sprint planning", "sppl")).toBeGreaterThan(0);
    expect(scoreText("Sprint planning", "zzz")).toBe(0);
  });
  it("groups results, best group first", () => {
    const g = rankPalette(items, "farha");
    expect(g[0].group).toBe("People");
    expect(flatten(g).map((x) => x.id)).toEqual(["p:1", "m:1"]);
    expect(rankPalette(items, "plan")[0].items.map((x) => x.id)).toEqual(["m:2", "m:1"]);
    expect(flatten(rankPalette(items, "engine")).map((x) => x.id)).toEqual(["s:intel"]);
    expect(flatten(rankPalette(items, "rec")).map((x) => x.id)[0]).toBe("a:rec");
  });
  it("shows suggestions for an empty query and wraps the arrow keys", () => {
    expect(flatten(rankPalette(items, "")).map((x) => x.id)).toEqual(["a:rec", "a:ask"]);
    expect(moveIndex(0, -1, 3)).toBe(2);
    expect(moveIndex(2, 1, 3)).toBe(0);
  });
});

describe("people", () => {
  const people = [{ id: 1, canonical_name: "Aditya Singh", is_me: 1 }, { id: 2, canonical_name: "Farha Khan" }, { id: 3, canonical_name: "Speaker 3", provisional: 1 }];
  const rows = [
    { id: 10, participant_person_ids: [1, 2], started_at: iso(2026, 11, 9) },
    { id: 11, participant_person_ids: [2], started_at: iso(2026, 11, 11) },
    { id: 12, participant_person_ids: [1], started_at: iso(2026, 11, 1) },
  ];
  const actions = [
    { id: 1, text: "Send the deck", owner: "Farha", status: "open", source_conversation: 10 },
    { id: 2, text: "Ask Farha about the budget", owner: "Aditya", status: "open", source_conversation: 11 },
    { id: 3, text: "Old", owner: "Farha Khan", status: "done", source_conversation: 10 },
  ];
  it("finds their meetings newest first and the actions involving them", () => {
    expect(meetingsWith(2, rows).map((m) => m.id)).toEqual([11, 10]);
    expect(actionsFor(people[1], actions, new Set([10, 11])).map((a) => a.id)).toEqual([1, 2]);
    expect(ownedBy("Farha & Rohan", "Farha Khan")).toBe(true);
    expect(ownedBy("Farha", "Farha Khan", false)).toBe(false);
  });
  it("summarises everyone, you first and unnamed speakers last", () => {
    const s = peopleSummary(people, rows, actions);
    expect(s.map((x) => x.person.id)).toEqual([1, 2, 3]);
    expect(s[1]).toMatchObject({ meetings: 2, openActions: 2 });
    expect(lastSpokeLabel(iso(2026, 11, 11), NOW)).toBe("Today");
    expect(lastSpokeLabel(iso(2026, 11, 8), NOW)).toBe("3 days ago");
    expect(lastSpokeLabel(null, NOW)).toBe("Never");
  });
});

describe("readiness", () => {
  it("is ready on a Mac when the engine, speech model and both permissions are", () => {
    const r = readiness({ os: "mac", name: "Aditya", engine: { state: "ready", label: "Claude Code", vendor: "Anthropic" }, speech: { problem: null, model: "Qwen3" }, mic: "granted", screen: "granted", phones: { paired: 0, connected: 0 } });
    expect(r.ready).toBe(true);
    expect(readinessLabel(r)).toBe("Ready to record");
    expect(r.rows.find((x) => x.id === "phone")?.state).toBe("optional");
  });
  it("lists what's missing, and never blocks on the optional rows", () => {
    const r = readiness({ os: "mac", name: null, engine: { state: "signin", label: "Codex" }, speech: { problem: "Download a model" }, mic: "denied", screen: "not-determined" });
    expect(r.ready).toBe(false);
    expect(r.rows.map((x) => x.id)).toEqual(["name", "engine", "speech", "mic", "screen", "phone"]);
    expect(readinessLabel(r)).toBe("4 things to fix");
    expect(r.rows[0].state).toBe("todo");
  });
  it("on Windows an unknown mic status doesn't count as off, and there's no screen row", () => {
    const r = readiness({ os: "windows", name: "A", engine: { state: "ready" }, speech: { problem: null }, mic: "unknown" });
    expect(r.ready).toBe(true);
    expect(r.rows.some((x) => x.id === "screen")).toBe(false);
    expect(r.rows.find((x) => x.id === "mic")?.title).toBe("Microphone privacy");
  });
  it("a phone needs its computer", () => {
    expect(readiness({ os: "phone", name: "A", mic: "granted", computer: { paired: false } }).ready).toBe(false);
    expect(readiness({ os: "phone", name: "A", mic: "granted", computer: { paired: true, name: "Studio" } }).ready).toBe(true);
  });
  it("offers voice typing where it exists, says what's left, and never blocks recording on it", () => {
    const base = { os: "phone" as const, name: "A", mic: "granted" as const, computer: { paired: true, name: "Studio" } };
    const todo = readiness({ ...base, dictation: { running: false, hasKey: false, mic: true } });
    expect(todo.ready).toBe(true);
    expect(todo.rows.find((x) => x.id === "dictation")).toMatchObject({ state: "todo", detail: expect.stringContaining("turn on the bubble, add your Deepgram key.") });
    expect(readiness({ ...base, dictation: { running: true, hasKey: true, mic: true } }).rows.find((x) => x.id === "dictation")?.state).toBe("ok");
    expect(readiness(base).rows.some((x) => x.id === "dictation")).toBe(false);
  });
  it("gives the exact settings path", () => {
    expect(permissionSteps("screen", "mac").path).toBe("System Settings → Privacy & Security → Screen & System Audio Recording");
    expect(permissionSteps("screen", "mac").restartHint).toMatch(/quit Sutra/);
    expect(permissionSteps("mic", "windows").path).toBe("Settings → Privacy & security → Microphone");
  });
});

describe("avatars", () => {
  it("makes initials and stable colours", () => {
    expect(initials("Farha Khan")).toBe("FK");
    expect(initials("aditya")).toBe("A");
    expect(initials("Speaker 2")).toBe("S2");
    expect(initials("  ")).toBe("?");
    expect(personColor("x")).toBe(personColor("x"));
  });
});
