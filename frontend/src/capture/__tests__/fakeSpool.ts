// In-memory stand-in for the desktop's pending-audio spool (tests only).
import { vi } from "vitest";
import type { AudioSpool, SpoolEntryInput } from "../uploader";

export function fakeSpool(over: Partial<AudioSpool> = {}) {
  const entries = new Map<string, SpoolEntryInput & { sessionId: number; windowIndex: number; failed?: boolean; lastError?: string | null; attempts?: number }>();
  const partials: { sid: number; index: number; part: number }[] = [];
  const committed: { sid: number; index: number; n: number }[] = [];
  const stopped: number[] = [];
  let n = 0;
  const spool: AudioSpool = {
    begin: vi.fn(async () => {}),
    partial: vi.fn(async (sid: number, index: number, part: number) => { partials.push({ sid, index, part }); }),
    commit: vi.fn(async (sid: number, index: number, list: SpoolEntryInput[]) => {
      committed.push({ sid, index, n: list.length });
      return list.map((e) => { const id = `${sid}-${index}-${n++}`; entries.set(id, { ...e, sessionId: sid, windowIndex: index }); return id; });
    }),
    update: vi.fn(async (id: string, patch: object) => { const e = entries.get(id); if (e) Object.assign(e, patch); }),
    remove: vi.fn(async (ids: string[]) => { for (const id of ids) entries.delete(id); }),
    markStopped: vi.fn(async (sid: number) => { stopped.push(sid); }),
    ...over,
  };
  return { spool, entries, partials, committed, stopped };
}

