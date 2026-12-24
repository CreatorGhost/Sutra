// Where the transcript has holes: stretches of a recording that couldn't be transcribed (yet). PURE —
// tested in __tests__/gaps.test.ts.

const pad = (n: number) => String(n).padStart(2, "0");

/** "4:05" / "1:02:03" for a millisecond offset. */
export function offsetClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** The stretch a gap covers: as offsets into the meeting when its start is known ("12:30–13:15"),
 *  else as wall-clock times ("14:05–14:06"). */
export function gapRange(startMs: number, durationMs: number, meetingStartMs?: number | null, locale?: string): string {
  const end = startMs + Math.max(0, durationMs);
  if (meetingStartMs != null && Number.isFinite(meetingStartMs) && startMs >= meetingStartMs - 1000) {
    const a = offsetClock(startMs - meetingStartMs), b = offsetClock(end - meetingStartMs);
    return a === b ? a : `${a}–${b}`;
  }
  const t = (ms: number) => new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  const a = t(startMs), b = t(end);
  return a === b ? a : `${a}–${b}`;
}

/** "about 45 s" / "about 2 min" of audio. */
export function audioLength(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${Math.max(1, s)} s`;
  return `${Math.round(s / 60)} min`;
}

/** PURE: where each gap goes among the turns — the index of the first turn that starts after it
 *  (turns.length = after the last). Turns without a known start keep their place; gaps stay in time order. */
export function placeGaps(turnStartsMs: readonly (number | null | undefined)[], gapStartsMs: readonly number[]): number[] {
  return gapStartsMs.map((g) => {
    for (let i = 0; i < turnStartsMs.length; i++) {
      const t = turnStartsMs[i];
      if (t != null && Number.isFinite(t) && t > g) return i;
    }
    return turnStartsMs.length;
  });
}

/** PURE: turns and gaps as one list in time order, for rendering. */
export function interleave<T, G>(turns: readonly T[], gaps: readonly G[], turnStart: (t: T, i: number) => number | null | undefined, gapStart: (g: G) => number): ({ turn: T; index: number } | { gap: G })[] {
  const sorted = [...gaps].sort((a, b) => gapStart(a) - gapStart(b));
  const at = placeGaps(turns.map((t, i) => turnStart(t, i)), sorted.map(gapStart));
  const out: ({ turn: T; index: number } | { gap: G })[] = [];
  let g = 0;
  turns.forEach((turn, index) => {
    while (g < sorted.length && at[g] === index) out.push({ gap: sorted[g++] });
    out.push({ turn, index });
  });
  while (g < sorted.length) out.push({ gap: sorted[g++] });
  return out;
}
