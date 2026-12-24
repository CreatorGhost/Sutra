// PURE: the meeting library — grouping by day, the sidebar's filters, and text + transcript search.
// Tested in __tests__/library.test.ts.
import { parseTs } from "../format";

export interface LibraryRow {
  id: number;
  title?: string | null;
  subtitle?: string | null;
  summary?: string | null;
  tags?: string[] | null;
  source_app?: string | null;
  started_at?: string | null;
  created_at?: string | null;
  project_id?: number | null;
  participant_person_ids?: number[] | null;
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const whenOf = (r: LibraryRow) => parseTs(r.started_at ?? r.created_at);

/** Today · Yesterday · This week · Last week · "November 2026". */
export function libraryLabel(ts: string | null | undefined, now = new Date()): string {
  const d = parseTs(ts);
  if (!d) return "Earlier";
  const today = startOfDay(now);
  if (d >= today) return "Today";
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (d >= yesterday) return "Yesterday";
  const week = new Date(today); week.setDate(today.getDate() - ((today.getDay() + 6) % 7)); // Monday
  if (d >= week) return "This week";
  const lastWeek = new Date(week); lastWeek.setDate(week.getDate() - 7);
  if (d >= lastWeek) return "Last week";
  return d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

/** Rows (newest first) in ordered sections. */
export function libraryGroups<T extends LibraryRow>(rows: readonly T[], now = new Date()): { label: string; items: T[] }[] {
  const out: { label: string; items: T[] }[] = [];
  for (const r of rows) {
    const label = libraryLabel(r.started_at ?? r.created_at, now);
    const last = out[out.length - 1];
    if (last && last.label === label) last.items.push(r);
    else out.push({ label, items: [r] });
  }
  return out;
}

export interface LibraryFilter {
  projectId: number | null;
  personId: number | null;
  thisWeek: boolean;
  openActions: boolean;
}
export const NO_FILTER: LibraryFilter = { projectId: null, personId: null, thisWeek: false, openActions: false };

export const activeFilterCount = (f: LibraryFilter): number =>
  (f.projectId != null ? 1 : 0) + (f.personId != null ? 1 : 0) + (f.thisWeek ? 1 : 0) + (f.openActions ? 1 : 0);

/** Does a meeting pass the filter? `withOpenActions` = meetings that still have open action items. */
export function passesFilter(r: LibraryRow, f: LibraryFilter, withOpenActions: ReadonlySet<number>, now = new Date()): boolean {
  if (f.projectId != null && r.project_id !== f.projectId) return false;
  if (f.personId != null && !(r.participant_person_ids ?? []).includes(f.personId)) return false;
  if (f.openActions && !withOpenActions.has(r.id)) return false;
  if (f.thisWeek) {
    const d = whenOf(r);
    if (!d || d.getTime() < now.getTime() - 7 * 864e5) return false;
  }
  return true;
}

/** Every word of the query appears in the meeting's title, summary, tags or app. */
export function matchesText(r: LibraryRow, q: string): boolean {
  const hay = `${r.title ?? ""} ${r.subtitle ?? ""} ${r.summary ?? ""} ${(r.tags ?? []).join(" ")} ${r.source_app ?? ""}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

/** The words a transcript search looks for: lowercased, 2+ letters, at most 8. */
export function searchWords(q: string): string[] {
  return [...new Set((q.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []))].slice(0, 8);
}

export interface Hit<T> { row: T; snippet: string | null }

/** Search: meetings whose notes match first (newest first), then meetings that only match in what was
 *  said, with the line that matched. `said` maps a meeting to its best matching transcript line. */
export function searchLibrary<T extends LibraryRow>(rows: readonly T[], q: string, said: ReadonlyMap<number, string>): Hit<T>[] {
  const query = q.trim();
  if (!query) return rows.map((row) => ({ row, snippet: null }));
  const byNotes: Hit<T>[] = [], bySaid: Hit<T>[] = [];
  for (const row of rows) {
    if (matchesText(row, query)) byNotes.push({ row, snippet: said.get(row.id) ?? null });
    else if (said.has(row.id)) bySaid.push({ row, snippet: said.get(row.id)! });
  }
  return [...byNotes, ...bySaid];
}

/** A short piece of a transcript line around the first matching word. */
export function snippetAround(text: string, words: readonly string[], radius = 48): string {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  const low = t.toLowerCase();
  let at = -1;
  for (const w of words) { const i = low.indexOf(w); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0 || t.length <= radius * 2) return t.length > radius * 2 ? `${t.slice(0, radius * 2)}…` : t;
  const a = Math.max(0, at - radius), b = Math.min(t.length, at + radius);
  return `${a > 0 ? "…" : ""}${t.slice(a, b).trim()}${b < t.length ? "…" : ""}`;
}

/** Pinned meeting ids from the settings row (tolerates junk). */
export function pinnedIds(settings: Record<string, unknown> | null | undefined): number[] {
  const v = settings?.["pinned_meetings"];
  return Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [];
}

/** Pin or unpin: the new list (most recently pinned first). */
export function togglePin(ids: readonly number[], id: number): number[] {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [id, ...ids];
}
