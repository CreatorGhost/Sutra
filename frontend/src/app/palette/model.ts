// PURE: the command palette's matching and ranking. Items come from meetings, people, projects, actions
// and settings sections; a query scores each one (prefix > word start > substring > letters in order)
// and the results come back grouped, best group first. Tested in __tests__/palette.test.ts.

export type PaletteGroup = "Actions" | "Meetings" | "People" | "Projects" | "Settings";
export const GROUP_ORDER: PaletteGroup[] = ["Actions", "Meetings", "People", "Projects", "Settings"];

export interface PaletteItem {
  id: string;
  group: PaletteGroup;
  label: string;
  /** Quiet text on the right (a date, "Settings"). */
  hint?: string;
  /** Extra words that should find it ("record", "mic"). */
  keywords?: string;
  /** Shown when the query is empty. */
  suggested?: boolean;
  /** Higher sorts first among equal scores (newer meetings). */
  boost?: number;
}

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");

/** How well `q` matches `text`: 0 = no match. */
export function scoreText(text: string, q: string): number {
  const t = norm(text), s = norm(q).trim();
  if (!s) return 1;
  if (t === s) return 120;
  if (t.startsWith(s)) return 100;
  const words = t.split(/[\s/·:,.()_-]+/).filter(Boolean);
  if (words.some((w) => w.startsWith(s))) return 80;
  if (t.includes(s)) return 60;
  // Every query word at a word start, in any order ("plan farha" → "Sprint planning with Farha").
  const qs = s.split(/\s+/).filter(Boolean);
  if (qs.length > 1 && qs.every((x) => words.some((w) => w.startsWith(x)))) return 70;
  if (qs.length > 1 && qs.every((x) => t.includes(x))) return 50;
  // Letters in order ("sppl" → "sprint planning"), only for short queries without spaces.
  if (!/\s/.test(s) && s.length <= 12) {
    let i = 0;
    for (const ch of t) if (ch === s[i]) i++;
    if (i === s.length) return 20;
  }
  return 0;
}

export function scoreItem(item: PaletteItem, q: string): number {
  const label = scoreText(item.label, q);
  const kw = item.keywords ? scoreText(item.keywords, q) * 0.8 : 0;
  return Math.max(label, kw);
}

export interface RankedGroup { group: PaletteGroup; items: PaletteItem[] }

/** Matching items, grouped; groups ordered by their best match (ties keep GROUP_ORDER). An empty query
 *  lists the suggested items. `perGroup` caps each group. */
export function rankPalette(items: readonly PaletteItem[], q: string, perGroup = 6): RankedGroup[] {
  const query = q.trim();
  const scored = items
    .map((it, i) => ({ it, i, s: query ? scoreItem(it, query) : it.suggested ? 1 : 0 }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || (b.it.boost ?? 0) - (a.it.boost ?? 0) || a.i - b.i);
  const groups = new Map<PaletteGroup, { best: number; items: PaletteItem[] }>();
  for (const x of scored) {
    const g = groups.get(x.it.group) ?? { best: x.s, items: [] };
    if (g.items.length < perGroup) g.items.push(x.it);
    groups.set(x.it.group, g);
  }
  return [...groups.entries()]
    .sort((a, b) => (query ? b[1].best - a[1].best : 0) || GROUP_ORDER.indexOf(a[0]) - GROUP_ORDER.indexOf(b[0]))
    .map(([group, g]) => ({ group, items: g.items }));
}

/** The flat order the arrow keys move through. */
export const flatten = (groups: readonly RankedGroup[]): PaletteItem[] => groups.flatMap((g) => g.items);

/** Next highlighted index for ↑/↓, wrapping. */
export function moveIndex(i: number, d: 1 | -1, n: number): number {
  if (n <= 0) return 0;
  return (i + d + n) % n;
}
