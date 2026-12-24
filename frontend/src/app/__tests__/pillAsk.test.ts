// What the pill / notch island shows of an "Asked to you" card: shown when published, gone after 20 s or
// on dismiss, and never back (the snapshot is re-sent many times a second with the level).
import { describe, it, expect } from "vitest";
import { PILL_ASK_INITIAL, PILL_ASK_MS, pillAskReducer, type PillAskCard, type PillAskState } from "../live/pillAsk";

const card = (key: string, at: number): PillAskCard => ({ key, question: "Can you share the deck?", answer: "Yes, after the call.", speaker: "Priya", at });
const run = (events: Parameters<typeof pillAskReducer>[1][], s: PillAskState = PILL_ASK_INITIAL) => events.reduce(pillAskReducer, s);

describe("pillAskReducer", () => {
  it("shows a new card, keeps it while re-sent, and hides it after 20 s for good", () => {
    const a = card("q1", 1000);
    let s = run([{ type: "state", ask: a, now: 1000 }]);
    expect(s.shown?.key).toBe("q1");
    expect(run([{ type: "state", ask: a, now: 1200 }], s)).toBe(s); // same card again: no change
    s = run([{ type: "tick", now: 1000 + PILL_ASK_MS }], s);
    expect(s.shown).toBeNull();
    s = run([{ type: "state", ask: a, now: 1000 + PILL_ASK_MS + 10 }], s);
    expect(s.shown).toBeNull(); // expired: not back
  });

  it("dismiss hides it and it stays dismissed; a newer card shows", () => {
    let s = run([{ type: "state", ask: card("q1", 0), now: 0 }, { type: "dismiss" }]);
    expect(s.shown).toBeNull();
    s = run([{ type: "state", ask: card("q1", 0), now: 10 }], s);
    expect(s.shown).toBeNull();
    s = run([{ type: "state", ask: card("q2", 50), now: 60 }], s);
    expect(s.shown?.key).toBe("q2");
  });

  it("a card published too late isn't shown; no card (Sutra came forward) hides it", () => {
    expect(run([{ type: "state", ask: card("old", 0), now: PILL_ASK_MS + 1 }]).shown).toBeNull();
    const s = run([{ type: "state", ask: card("q", 0), now: 0 }, { type: "state", ask: null, now: 5 }]);
    expect(s.shown).toBeNull();
  });

  it("remembers a bounded number of finished cards", () => {
    let s = PILL_ASK_INITIAL;
    for (let i = 0; i < 50; i++) s = run([{ type: "state", ask: card(`k${i}`, i), now: i }, { type: "dismiss" }], s);
    expect(s.done.length).toBe(20);
    expect(s.done.at(-1)).toBe("k49");
  });
});
