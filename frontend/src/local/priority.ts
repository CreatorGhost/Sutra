// Which AI calls a person is waiting on and which run in the background. Every provider call in
// src/local that could queue behind (or ahead of) another goes through prioritized(), so when the agent
// engines accept a priority (interactive jobs jump the queue) wiring it is a change to this one function.
import { withPriority, type Provider } from "../providers/provider";

/** interactive: Ask, meeting chat, detailed notes, an action's draft, the notes right after a recording.
 *  background: clean-up, translation, automatic minutes, launch-time recovery. */
export type JobPriority = "interactive" | "background";

/** The provider to use for a job of this priority: its calls carry the priority to the engine queue,
 *  so a person waiting on Ask or fresh notes isn't stuck behind clean-up or translation. */
export function prioritized<P extends Provider>(provider: P, priority: JobPriority): P {
  return withPriority(provider, priority);
}
