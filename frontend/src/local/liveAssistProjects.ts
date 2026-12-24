// Which project a new recording should default to, so Record stays one click:
//   1. a project whose name or glossary terms appear in the detected meeting (its window title, app or
//      service), else
//   2. the project used in the last ~2 hours (picked for a recording, or set on a meeting), else
//   3. Auto — Sutra decides after the notes, as before.
// The matching is PURE (suggestFromMeeting); defaultProjectChoice reads the database.
import * as repo from "./repo";
import { parseProjectTerms } from "./repo";

export interface MeetingHint { app?: string | null; service?: string | null; title?: string | null; key?: string | null }
export interface ProjectRow { id: number; name?: string | null; terms?: unknown }

/** The project choice for a recording: a project id, null = no project, "auto" = Sutra decides. */
export type ProjectChoice = number | null | "auto";

/** How long "the project I just used" stays the default. */
export const RECENT_PROJECT_MS = 2 * 3600_000;

const GENERIC = new Set(["meet", "meeting", "call", "zoom", "teams", "google", "chrome", "safari", "edge", "firefox", "browser", "slack", "webex", "whatsapp", "facetime", "discord", "project", "untitled project", "general"]);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** PURE: the project the meeting's title/app names (whole word, any case; the longest match wins). */
export function suggestFromMeeting(hint: MeetingHint | null | undefined, projects: ProjectRow[]): number | null {
  const hay = [hint?.title, hint?.app, hint?.service, hint?.key].filter(Boolean).join("   ");
  if (!hay.trim()) return null;
  let best: { id: number; len: number } | null = null;
  for (const p of projects) {
    const names = [String(p.name ?? ""), ...parseProjectTerms(p.terms).flatMap((t) => [t.canonical, ...t.heardAs])]
      .map((s) => s.trim()).filter((s) => s.length >= 3 && !GENERIC.has(s.toLowerCase()));
    for (const n of names) {
      if (new RegExp(`(^|[^\\p{L}\\p{N}])${escape(n)}($|[^\\p{L}\\p{N}])`, "iu").test(hay) && (!best || n.length > best.len)) best = { id: Number(p.id), len: n.length };
    }
  }
  return best?.id ?? null;
}

/** The default choice for a recording about to start. Never throws (Auto on any trouble). */
export async function defaultProjectChoice(hint?: MeetingHint | null, now = Date.now()): Promise<{ choice: ProjectChoice; why: "meeting" | "recent" | "auto" }> {
  try {
    const projects = (await repo.listProjects()) as ProjectRow[];
    if (!projects.length) return { choice: "auto", why: "auto" };
    const m = suggestFromMeeting(hint, projects);
    if (m != null) return { choice: m, why: "meeting" };
    const r = await repo.recentProjectId(RECENT_PROJECT_MS, now);
    if (r != null && projects.some((p) => Number(p.id) === r)) return { choice: r, why: "recent" };
  } catch (e) { console.warn("[sutra] project suggestion skipped", e); }
  return { choice: "auto", why: "auto" };
}

/** ProjectChoice → what createSession / setSessionProject take (undefined = Auto). */
export const choiceToSession = (c: ProjectChoice | undefined): number | null | undefined => (c === "auto" || c === undefined ? undefined : c);
/** …and back. */
export const sessionToChoice = (p: number | null | undefined): ProjectChoice => (p === undefined ? "auto" : p);
