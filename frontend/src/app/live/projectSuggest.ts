// The project the next recording will use — one value for the whole app, so the Record button, the record
// shortcut and the pill ("Record · Acme") always agree:
//   1. what the user picked in the selector (for the next ~10 minutes), else
//   2. a project named by the detected meeting (window title / app), else
//   3. the project used in the last ~2 hours, else Auto.
// See src/local/liveAssistProjects.ts for the rules.
import { useSyncExternalStore } from "react";
import { api } from "../../local/sutra";
import type { MeetingHint, ProjectChoice } from "../../local/liveAssistProjects";
import { desktop, type DetectionState } from "../../desktop/bridge";
import { projectName } from "../projects/model";

export interface Suggestion { choice: ProjectChoice; name: string | null; why: "picked" | "meeting" | "recent" | "auto" }
const AUTO: Suggestion = { choice: "auto", name: null, why: "auto" };
/** A pick in the selector is the default for this long (then the suggestion takes over again). */
export const PICK_TTL_MS = 10 * 60_000;

let value: Suggestion = AUTO;
const subs = new Set<() => void>();
const set = (v: Suggestion) => {
  if (v.choice === value.choice && v.name === value.name && v.why === value.why) return;
  value = v;
  for (const f of subs) { try { f(); } catch { /* listener */ } }
};
let hint: MeetingHint | null = null;
let picked: { choice: ProjectChoice; at: number } | null = null;

const nameOf = async (id: number) => {
  const p = ((await api.listProjects().catch(() => [])) as any[]).find((x) => Number(x.id) === id);
  return p ? projectName(p) : null;
};

export async function refreshSuggestion(): Promise<Suggestion> {
  try {
    if (picked && Date.now() - picked.at < PICK_TTL_MS) {
      const c = picked.choice;
      if (typeof c === "number") {
        const name = await nameOf(c);
        if (name != null) { set({ choice: c, name, why: "picked" }); return value; }
        picked = null; // deleted since
      } else { set({ choice: c, name: c === null ? "No project" : null, why: "picked" }); return value; }
    } else picked = null;
    const d = await api.defaultProject(hint);
    if (typeof d.choice === "number") set({ choice: d.choice, name: await nameOf(d.choice), why: d.why === "meeting" ? "meeting" : "recent" });
    else set(AUTO);
  } catch { set(AUTO); }
  return value;
}

/** The user picked a project for the next recording. */
export function pickNextProject(choice: ProjectChoice): void {
  picked = { choice, at: Date.now() };
  void refreshSuggestion();
}

/** Starting a recording: the choice to use now (and the pick is spent). */
export async function takeSuggestion(app?: string | null): Promise<ProjectChoice> {
  if (app && !hint?.app) hint = { app };
  const v = await refreshSuggestion();
  picked = null;
  return v.choice;
}

export const getSuggestion = () => value;
export const subscribeSuggestion = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export function useSuggestion(): Suggestion {
  return useSyncExternalStore(subscribeSuggestion, getSuggestion, getSuggestion);
}

let started = false;
/** Follow the meeting detector and data changes (idempotent). */
export function startSuggesting(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  const onDetect = (s: DetectionState | null) => {
    const a = s?.active;
    hint = a ? { app: a.app, service: a.service ?? null, key: a.key, title: (a as { title?: string }).title ?? null } : null;
    void refreshSuggestion();
  };
  if (desktop) {
    void desktop.detection.get().then(onDetect).catch(() => {});
    desktop.detection.onChange(onDetect);
  }
  window.addEventListener("sutra:data", () => void refreshSuggestion());
  void refreshSuggestion();
}
