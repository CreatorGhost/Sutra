// PURE: everything Sutra knows about one person, put together from the meeting list and action items —
// the meetings they were in, the open actions involving them, and when they last spoke. Tested in
// __tests__/peopleModel.test.ts.
import { parseTs } from "../format";

export interface PersonRow { id: number; canonical_name: string; is_me?: number | boolean | null; provisional?: number | boolean | null; has_voiceprint?: number | boolean | null }
export interface MeetingRowLite { id: number; title?: string | null; summary?: string | null; subtitle?: string | null; started_at?: string | null; created_at?: string | null; ended_at?: string | null; participant_person_ids?: number[] | null; project_id?: number | null; status?: string | null }
export interface ActionRow { id: number; text: string; owner?: string | null; due?: string | null; status?: string | null; source_conversation?: number | null }

const when = (m: MeetingRowLite) => parseTs(m.started_at ?? m.created_at)?.getTime() ?? 0;

/** The meetings someone was in, newest first. */
export function meetingsWith<T extends MeetingRowLite>(personId: number, rows: readonly T[]): T[] {
  return rows.filter((m) => (m.participant_person_ids ?? []).includes(personId)).sort((a, b) => when(b) - when(a));
}

const clean = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").trim();

/** Does an action item's owner name this person? Full name, or first name when it's unambiguous. */
export function ownedBy(owner: string | null | undefined, name: string, firstNameUnique = true): boolean {
  const o = clean(String(owner ?? ""));
  const n = clean(name);
  if (!o || !n) return false;
  if (o === n) return true;
  const first = n.split(/\s+/)[0];
  if (!firstNameUnique || first.length < 2) return false;
  return o.split(/[\s,&/]+|\band\b/).map((x) => x.trim()).filter(Boolean).some((w) => w === first);
}

/** Open action items they own, or that came out of a meeting they were in and mention them by name. */
export function actionsFor(person: PersonRow, actions: readonly ActionRow[], meetingIds: ReadonlySet<number>, firstNameUnique = true): ActionRow[] {
  const first = clean(person.canonical_name).split(/\s+/)[0];
  const mention = first.length >= 2 ? new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i") : null;
  return actions.filter((a) => a.status !== "done" && (
    ownedBy(a.owner, person.canonical_name, firstNameUnique)
    || (!!mention && a.source_conversation != null && meetingIds.has(a.source_conversation) && mention.test(clean(a.text)))
  ));
}

export interface PersonSummary {
  person: PersonRow;
  meetings: number;
  /** ISO time of the newest meeting they were in. */
  lastSeen: string | null;
  openActions: number;
}

/** Is a first name shared by two people (then it can't be used to match owners)? */
export function uniqueFirstNames(people: readonly PersonRow[]): Set<string> {
  const count = new Map<string, number>();
  for (const p of people) { const f = clean(p.canonical_name).split(/\s+/)[0]; count.set(f, (count.get(f) ?? 0) + 1); }
  return new Set([...count.entries()].filter(([, n]) => n === 1).map(([f]) => f));
}

/** One line per person for the People list: you first, then most recently seen. Unnamed speakers last. */
export function peopleSummary(people: readonly PersonRow[], rows: readonly MeetingRowLite[], actions: readonly ActionRow[]): PersonSummary[] {
  const unique = uniqueFirstNames(people);
  return people.map((person) => {
    const ms = meetingsWith(person.id, rows);
    const ids = new Set(ms.map((m) => m.id));
    const first = clean(person.canonical_name).split(/\s+/)[0];
    return {
      person,
      meetings: ms.length,
      lastSeen: ms[0] ? ms[0].started_at ?? ms[0].created_at ?? null : null,
      openActions: actionsFor(person, actions, ids, unique.has(first)).length,
    };
  }).sort((a, b) =>
    Number(!!b.person.is_me) - Number(!!a.person.is_me)
    || Number(!!a.person.provisional) - Number(!!b.person.provisional)
    || (parseTs(b.lastSeen)?.getTime() ?? 0) - (parseTs(a.lastSeen)?.getTime() ?? 0)
    || a.person.canonical_name.localeCompare(b.person.canonical_name));
}

/** "Today", "Yesterday", "3 days ago", "Nov 4" — when they last spoke. */
export function lastSpokeLabel(ts: string | null | undefined, now = new Date()): string {
  const d = parseTs(ts);
  if (!d) return "Never";
  const day = 864e5;
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.floor((startToday - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / day);
  if (diff <= 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff < 7) return `${diff} days ago`;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
}
