import { describe, expect, it } from "vitest";
import { queueHeadline, queueRows } from "../pairing/queueModel";
import type { QueueRecording } from "../../pairing/outbox";

const rec = (p: Partial<QueueRecording> & { sessionId: number }): QueueRecording => ({
  startedMs: 1_000 * p.sessionId, parts: 3, waiting: 3, failed: 0, notesFailed: false, processed: false, live: false, nextAt: null, error: null, ...p,
});
const NOW = 10_000_000;

describe("send queue", () => {
  it("marks the oldest waiting recording as sending while the computer is online and busy", () => {
    const rows = queueRows([rec({ sessionId: 2 }), rec({ sessionId: 1 })], { online: true, busy: true, computer: "Studio", now: NOW });
    expect(rows.map((r) => [r.sessionId, r.state])).toEqual([[2, "waiting"], [1, "sending"]]);
    expect(queueHeadline(rows, "Studio")).toBe("Sending 2 recordings to Studio");
  });
  it("says waiting when the computer is away, failed with Retry, and retrying with the time", () => {
    const rows = queueRows([
      rec({ sessionId: 1 }),
      rec({ sessionId: 2, waiting: 0, failed: 2 }),
      rec({ sessionId: 3, nextAt: NOW + 60_000 }),
      rec({ sessionId: 4, waiting: 0, notesFailed: true }),
      rec({ sessionId: 5, live: true }),
    ], { online: false, busy: false, computer: "Studio", now: NOW });
    const by = Object.fromEntries(rows.map((r) => [r.sessionId, r]));
    expect(by[1].state).toBe("waiting");
    expect(by[1].detail).toMatch(/waiting for Studio/);
    expect(by[2]).toMatchObject({ state: "failed", retry: true });
    expect(by[3]).toMatchObject({ state: "retrying", retry: true });
    expect(by[4].state).toBe("failed");
    expect(by[5].state).toBe("recording");
    expect(queueHeadline(rows, "Studio")).toBe("5 recordings waiting for Studio");
  });
  it("shows recordings that left the queue as sent, and a sent-only queue as all sent", () => {
    const rows = queueRows([rec({ sessionId: 1, waiting: 0 })], { online: true, busy: false, computer: "Studio", sent: [{ sessionId: 9, startedMs: 5 }], now: NOW });
    expect(rows.map((r) => r.state)).toEqual(["writing", "sent"]);
    expect(queueHeadline(rows, "Studio")).toBe("All sent to Studio");
    expect(queueHeadline([], "Studio")).toBe("Nothing waiting");
  });
});
