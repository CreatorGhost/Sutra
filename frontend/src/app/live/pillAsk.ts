// PURE: what the pill / notch island shows of an "Asked to you" card. The main window publishes the newest
// card while it isn't in front (RecorderSnapshot.ask); the pill shows it for PILL_ASK_MS, or until the
// user dismisses it, and never brings a dismissed or expired card back (the snapshot is re-sent ~8×/s
// with the level). No imports: the pill window loads no database.

export interface PillAskCard { key: string; question: string; answer: string; speaker?: string | null; at: number }
export interface PillAskState { shown: PillAskCard | null; done: string[] }
export type PillAskEvent =
  | { type: "state"; ask: PillAskCard | null | undefined; now: number }
  | { type: "tick"; now: number }
  | { type: "dismiss" };

/** How long a question stays in the pill. */
export const PILL_ASK_MS = 20_000;
export const PILL_ASK_INITIAL: PillAskState = { shown: null, done: [] };

const remember = (done: string[], key: string) => (done.includes(key) ? done : [...done, key].slice(-20));

export function pillAskReducer(s: PillAskState, e: PillAskEvent): PillAskState {
  switch (e.type) {
    case "state": {
      const a = e.ask;
      if (!a) return s.shown ? { ...s, shown: null } : s;
      if (s.done.includes(a.key)) return s.shown ? { ...s, shown: null } : s;
      if (e.now - a.at >= PILL_ASK_MS) return { shown: null, done: remember(s.done, a.key) };
      if (s.shown?.key === a.key && s.shown.answer === a.answer) return s;
      return { ...s, shown: a };
    }
    case "tick":
      if (s.shown && e.now - s.shown.at >= PILL_ASK_MS) return { shown: null, done: remember(s.done, s.shown.key) };
      return s;
    case "dismiss":
      return s.shown ? { shown: null, done: remember(s.done, s.shown.key) } : s;
  }
}
