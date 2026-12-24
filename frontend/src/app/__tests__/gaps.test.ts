import { describe, expect, it } from "vitest";
import { audioLength, gapRange, interleave, offsetClock, placeGaps } from "../gaps";

describe("transcript gaps", () => {
  it("formats offsets", () => {
    expect(offsetClock(0)).toBe("0:00");
    expect(offsetClock(125_000)).toBe("2:05");
    expect(offsetClock(3_725_000)).toBe("1:02:05");
  });

  it("shows a gap as offsets into the meeting when its start is known", () => {
    const t0 = Date.UTC(2026, 0, 1, 10, 0, 0);
    expect(gapRange(t0 + 750_000, 45_000, t0)).toBe("12:30–13:15");
    expect(gapRange(t0 + 750_000, 0, t0)).toBe("12:30");
  });

  it("falls back to clock times without the meeting's start", () => {
    const r = gapRange(Date.UTC(2026, 0, 1, 10, 0, 0), 120_000, null, "en-GB");
    expect(r).toMatch(/\d{2}:\d{2}–\d{2}:\d{2}/);
  });

  it("says how much audio", () => {
    expect(audioLength(45_000)).toBe("45 s");
    expect(audioLength(300_000)).toBe("5 min");
    expect(audioLength(0)).toBe("1 s");
  });

  it("places each gap before the first line that starts after it", () => {
    expect(placeGaps([0, 10, 20, 30], [15])).toEqual([2]);
    expect(placeGaps([0, 10, 20, 30], [-5, 35])).toEqual([0, 4]);
    expect(placeGaps([0, null, 20], [5])).toEqual([2]); // a line without a time keeps its place
    expect(placeGaps([], [5])).toEqual([0]);
  });

  it("interleaves lines and gaps in time order", () => {
    const turns = [{ id: "a", s: 0 }, { id: "b", s: 10 }, { id: "c", s: 20 }];
    const gaps = [{ id: "g2", s: 25 }, { id: "g1", s: 12 }];
    const out = interleave(turns, gaps, (t) => t.s, (g) => g.s).map((x) => ("gap" in x ? x.gap.id : x.turn.id));
    expect(out).toEqual(["a", "b", "g1", "c", "g2"]);
  });
});
