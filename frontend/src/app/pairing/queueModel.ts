// PURE: what the phone's send queue says about each recording waiting for the paired computer.
// Tested in __tests__/sendQueue.test.ts.
import type { QueueRecording } from "../../pairing/outbox";

export type QueueState = "recording" | "sending" | "waiting" | "retrying" | "writing" | "failed" | "sent";

export interface QueueRow { sessionId: number; state: QueueState; title: string; detail: string; retry: boolean }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** One row per waiting recording (newest first), plus the ones that left the queue while the sheet was
 *  open, as "Sent". `online`: the computer is reachable; `busy`: the outbox is sending right now. */
export function queueRows(recs: readonly QueueRecording[], ctx: { online: boolean; busy: boolean; computer: string; sent?: readonly { sessionId: number; startedMs: number | null }[]; now?: number }): QueueRow[] {
  const now = ctx.now ?? Date.now();
  const sorted = [...recs].sort((a, b) => (b.startedMs ?? 0) - (a.startedMs ?? 0));
  // The worker sends oldest first: that's the one in flight.
  const sendingId = ctx.online && ctx.busy
    ? [...recs].filter((r) => r.waiting > 0 && !r.live && !(r.nextAt && r.nextAt > now)).sort((a, b) => a.sessionId - b.sessionId)[0]?.sessionId ?? null
    : null;
  const title = (r: { startedMs: number | null }) => (r.startedMs
    ? `Recording · ${new Date(r.startedMs).toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time(r.startedMs)}`
    : "Recording");
  const rows: QueueRow[] = sorted.map((r) => {
    const parts = plural(r.parts, "part");
    if (r.live) return { sessionId: r.sessionId, state: "recording", title: title(r), detail: `Recording now · ${parts} so far`, retry: false };
    if (r.failed > 0 && r.waiting === 0) return { sessionId: r.sessionId, state: "failed", title: title(r), detail: `${plural(r.failed, "part")} couldn't be transcribed by ${ctx.computer}`, retry: true };
    if (r.notesFailed) return { sessionId: r.sessionId, state: "failed", title: title(r), detail: `Sent — but ${ctx.computer} couldn't write the notes`, retry: true };
    if (r.waiting > 0 && r.sessionId === sendingId) return { sessionId: r.sessionId, state: "sending", title: title(r), detail: `Sending ${plural(r.waiting, "part")} to ${ctx.computer}…`, retry: false };
    if (r.waiting > 0 && r.nextAt && r.nextAt > now) return { sessionId: r.sessionId, state: "retrying", title: title(r), detail: `Trying again at ${time(r.nextAt)}${r.failed ? ` · ${r.failed} failed` : ""}`, retry: true };
    if (r.waiting > 0) return { sessionId: r.sessionId, state: "waiting", title: title(r), detail: ctx.online ? `${plural(r.waiting, "part")} queued` : `${plural(r.waiting, "part")} · waiting for ${ctx.computer}`, retry: false };
    return { sessionId: r.sessionId, state: "writing", title: title(r), detail: `Sent · ${ctx.computer} is writing the notes`, retry: false };
  });
  for (const s of ctx.sent ?? []) {
    if (!recs.some((r) => r.sessionId === s.sessionId)) rows.push({ sessionId: s.sessionId, state: "sent", title: title(s), detail: `Sent to ${ctx.computer}`, retry: false });
  }
  return rows;
}

/** "3 recordings waiting for Studio" / "Sending 1 recording to Studio" / "All sent". */
export function queueHeadline(rows: readonly QueueRow[], computer: string): string {
  const open = rows.filter((r) => r.state !== "sent" && r.state !== "writing");
  if (!open.length) return rows.length ? `All sent to ${computer}` : "Nothing waiting";
  if (open.some((r) => r.state === "sending")) return `Sending ${plural(open.length, "recording")} to ${computer}`;
  return `${plural(open.length, "recording")} waiting for ${computer}`;
}
