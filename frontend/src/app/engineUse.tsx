// Which AI engine answered (and, after a fallback, why the first choice didn't): a small, quiet line
// under an answer or a meeting's notes. Fed by AI_ENGINE_EVENT (agentProvider.ts); the engine that wrote
// each meeting's notes this session is remembered when its NOTES_READY_EVENT fires.
import { useEffect, useState } from "react";
import { AI_ENGINE_EVENT, type EngineUse } from "../providers/agentProvider";
import { NOTES_READY_EVENT } from "../local/extraction";
import { AGENTS } from "../shared/agentProtocol";

/** An answer announced longer ago than this isn't the one we're looking at. */
const FRESH_MS = 15_000;

let last: { use: EngineUse; at: number } | null = null;
const byConversation = new Map<number, EngineUse>();
const subs = new Set<() => void>();

if (typeof window !== "undefined") {
  window.addEventListener(AI_ENGINE_EVENT, (e) => {
    const use = (e as CustomEvent<EngineUse>).detail;
    if (use?.engine) last = { use, at: Date.now() };
  });
  window.addEventListener(NOTES_READY_EVENT, (e) => {
    const cid = (e as CustomEvent<{ conversationId?: number }>).detail?.conversationId;
    const use = recentEngineUse();
    if (cid != null && use) { byConversation.set(cid, use); for (const f of subs) f(); }
  });
}

/** The last engine that answered, if it answered just now. */
export function recentEngineUse(now = Date.now()): EngineUse | null {
  return last && now - last.at <= FRESH_MS ? last.use : null;
}

/** The engine that answered at or after `since` (ms epoch), if any — i.e. during a run that began then. */
export function engineUseSince(since: number): EngineUse | null {
  return last && last.at >= since ? last.use : null;
}

/** Remember that `use` wrote this meeting's notes (e.g. after a manual retry or regenerate). */
export function rememberNotesEngine(cid: number, use: EngineUse | null = recentEngineUse()): void {
  if (!use) return;
  byConversation.set(cid, use);
  for (const f of subs) f();
}

/** The engine that wrote this meeting's notes in this session, if known. */
export function useNotesEngine(cid: number): EngineUse | null {
  const [, bump] = useState(0);
  useEffect(() => {
    const f = () => bump((n) => n + 1);
    subs.add(f);
    return () => { subs.delete(f); };
  }, []);
  return byConversation.get(cid) ?? null;
}

/** PURE: the quiet line's text. */
export function engineLineText(use: EngineUse, verb = "Answered"): string {
  return use.notice ?? `${verb} with ${AGENTS[use.engine]?.label ?? "your AI engine"}`;
}

export function EngineLine({ use, verb }: { use: EngineUse | null | undefined; verb?: string }) {
  if (!use) return null;
  return <p className={`engine-line${use.notice ? " fallback" : ""}`}>{engineLineText(use, verb)}</p>;
}
