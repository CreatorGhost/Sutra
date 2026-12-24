// The shared start-recording control: [● Record][Project ▾]. One click records with the suggested project
// (live/projectSuggest.ts: a project the meeting names, the one used lately, or Auto); the selector beside
// it picks another — searchable, with "Auto", "No project" and "New project…" (created inline). The same
// selector is the project chip in the live header, where it changes the project mid-recording.
// Keyboard: the record shortcut starts with the default; ⌘/Ctrl+Shift+P opens the selector.
// Reusable on any screen: <RecordButton onStarted={() => nav("/live")} />.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check, ChevronDown, Plus, Search, Square } from "lucide-react";
import { api } from "../../local/sutra";
import type { ProjectChoice } from "../../local/liveAssistProjects";
import { desktop } from "../../desktop/bridge";
import { pairingActive } from "../../pairing/model";
import { useRecorder } from "../recorder";
import { useDataVersion, notifyDataChanged } from "../events";
import { projectColor, projectName } from "../projects/model";
import { matchesShortcut, RECORD_SHORTCUT, shortcutLabel, type Shortcut } from "../platform";
import { pickNextProject, useSuggestion } from "./projectSuggest";
import "./live.css";

/** ⌘⇧P / Ctrl+Shift+P: open the project selector. */
export const PROJECT_SHORTCUT: Shortcut = { key: "P", shift: true };
/** Window event: open the project selector of the Record control on screen (the pill's chevron). */
export const OPEN_PROJECT_PICKER = "sutra:pick-project";

// Only the most recently mounted control answers the shortcut / the event.
const stack: number[] = [];
let nextId = 1;

/** All projects, refreshed when app data changes. */
export function useProjectList(): any[] {
  const v = useDataVersion();
  const [list, setList] = useState<any[]>([]);
  useEffect(() => {
    let alive = true;
    api.listProjects().then((ps) => { if (alive) setList(ps as any[]); }).catch(() => {});
    return () => { alive = false; };
  }, [v]);
  return list;
}

/** Projects aren't offered on a phone that sends its recordings to a paired computer: that computer
 *  writes the notes, with its own projects. */
export function useProjectsOffered(): boolean {
  const [ok, setOk] = useState(true);
  useEffect(() => {
    if (desktop) return;
    void api.getSettings().then((s) => setOk(!pairingActive(s))).catch(() => {});
  }, []);
  return ok;
}

export function choiceLabel(choice: ProjectChoice, projects: any[]): string {
  if (choice === "auto") return "Auto";
  if (choice === null) return "No project";
  const p = projects.find((x) => Number(x.id) === choice);
  return p ? projectName(p) : "Project";
}

export function ChoiceDot({ choice, projects }: { choice: ProjectChoice; projects: any[] }) {
  if (choice === "auto") return <span className="la-pdot auto" aria-hidden />;
  if (choice === null) return <span className="la-pdot none" aria-hidden />;
  const p = projects.find((x) => Number(x.id) === choice);
  return <span className="la-pdot" style={{ ["--pc" as any]: projectColor(p ?? { id: choice }) }} aria-hidden />;
}

/** The searchable project list. `onPick` gets the choice; `onClose` when dismissed. */
export function ProjectPicker({ value, onPick, onClose, placement = "" }: {
  value: ProjectChoice; onPick: (c: ProjectChoice) => void; onClose: () => void; placement?: "" | "up" | "right" | "up right";
}) {
  const projects = useProjectList();
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => { input.current?.focus(); }, [creating === null]);
  useEffect(() => {
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [onClose]);
  const q = query.trim().toLowerCase();
  const matches = useMemo(() => projects.filter((p) => !q || projectName(p).toLowerCase().includes(q)), [projects, q]);
  const options: { key: string; choice: ProjectChoice | "new"; label: string; sub?: string }[] = [
    ...(!q ? [{ key: "auto", choice: "auto" as const, label: "Auto", sub: "decide from what's said" }, { key: "none", choice: null, label: "No project" }] : []),
    ...matches.map((p) => ({ key: `p${p.id}`, choice: Number(p.id) as ProjectChoice, label: projectName(p) })),
    { key: "new", choice: "new" as const, label: q ? `New project “${query.trim()}”` : "New project…" },
  ];
  const pick = (o: (typeof options)[number]) => {
    if (o.choice === "new") { setCreating(query.trim()); return; }
    onPick(o.choice);
  };
  const create = async () => {
    const name = (creating ?? "").trim();
    if (!name) return;
    try {
      const id = await api.createProject(name);
      notifyDataChanged();
      onPick(id);
    } catch (e) { console.warn("[sutra] project not created", e); }
  };
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (creating !== null) setCreating(null); else onClose(); return; }
    if (creating !== null) { if (e.key === "Enter") { e.preventDefault(); void create(); } return; }
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(options.length - 1, a + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); const o = options[Math.min(active, options.length - 1)]; if (o) pick(o); }
  };
  useEffect(() => { setActive(0); }, [q]);
  return (
    <div className={`la-picker ${placement}`} ref={ref} role="dialog" aria-label="Project for this recording" onKeyDown={onKey}>
      {creating === null ? (
        <>
          <div style={{ position: "relative" }}>
            <input ref={input} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a project…" aria-label="Find a project"
              role="combobox" aria-expanded aria-controls="la-proj-list" aria-activedescendant={options[active] ? `la-opt-${options[active].key}` : undefined} />
            <Search size={13} aria-hidden style={{ position: "absolute", right: 10, top: 10, color: "var(--text-3)" }} />
          </div>
          <div className="list" id="la-proj-list" role="listbox">
            {options.map((o, i) => (
              <button key={o.key} id={`la-opt-${o.key}`} type="button" role="option" className={`la-opt${i === active ? " active" : ""}`}
                aria-selected={o.choice !== "new" && o.choice === value} onMouseEnter={() => setActive(i)} onClick={() => pick(o)}>
                <span className="tick">{o.choice !== "new" && o.choice === value ? <Check size={13} /> : null}</span>
                {o.choice === "new" ? <Plus size={13} aria-hidden /> : <ChoiceDot choice={o.choice} projects={projects} />}
                <span className="lbl">{o.label}</span>
                {o.sub && <span className="sub">{o.sub}</span>}
              </button>
            ))}
          </div>
          {!projects.length && <p className="hint">No projects yet. Auto writes the notes without one, as before.</p>}
        </>
      ) : (
        <div className="la-new">
          <input ref={input} value={creating} onChange={(e) => setCreating(e.target.value)} placeholder="Project name" aria-label="New project name" />
          <button type="button" className="btn primary sm" disabled={!creating.trim()} onClick={() => void create()}>Create</button>
        </div>
      )}
    </div>
  );
}

/** Opens on ⌘/Ctrl+Shift+P and on OPEN_PROJECT_PICKER while this control is the newest one on screen. */
function usePickerShortcut(open: () => void, enabled = true): void {
  const id = useRef(0);
  const fn = useRef(open);
  fn.current = open;
  useEffect(() => {
    if (!enabled) return;
    id.current = nextId++;
    stack.push(id.current);
    const top = () => stack[stack.length - 1] === id.current;
    const onKey = (e: KeyboardEvent) => { if (top() && matchesShortcut(e, PROJECT_SHORTCUT)) { e.preventDefault(); fn.current(); } };
    const onEvt = () => { if (top()) fn.current(); };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_PROJECT_PICKER, onEvt);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_PROJECT_PICKER, onEvt);
      const i = stack.indexOf(id.current);
      if (i >= 0) stack.splice(i, 1);
    };
  }, [enabled]);
}

/**
 * Record (with the project selector beside it), or Stop while recording. `onStarted` runs right after the
 * click (e.g. open the live view). `app`: the detected meeting app, when the caller knows it.
 */
export function RecordButton({ onStarted, app = null, size = "lg", label = "Record", showStop = true, placement = "" }: {
  onStarted?: () => void; app?: string | null; size?: "lg" | "sm"; label?: string; showStop?: boolean; placement?: "" | "up" | "right" | "up right";
}) {
  const { state, startRecording, stop } = useRecorder();
  const projects = useProjectList();
  const offered = useProjectsOffered();
  const sug = useSuggestion();
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((o) => !o), []);
  usePickerShortcut(useCallback(() => setOpen(true), []), offered && state.capture === "idle");
  const go = () => {
    void startRecording({ app, projectId: offered ? sug.choice : "auto" });
    onStarted?.();
  };
  if (state.capture !== "idle" && showStop) {
    return (
      <button className={`btn stop ${size}`} onClick={() => void stop()} disabled={state.capture === "starting"} title={`Stop (${shortcutLabel(RECORD_SHORTCUT)})`}>
        <Square size={12} fill="currentColor" /> {state.capture === "starting" ? "Starting…" : "Stop & write notes"}
      </button>
    );
  }
  const name = sug.choice === "auto" ? "Auto" : sug.name ?? choiceLabel(sug.choice, projects);
  return (
    <div className={`la-record ${size}`}>
      <button className={`btn thread ${size}`} onClick={go} disabled={state.capture !== "idle"}
        title={`Start recording${sug.choice !== "auto" ? ` for ${name}` : ""} (${shortcutLabel(RECORD_SHORTCUT)})`}>
        <span className="rec-ring" /> {label}
      </button>
      {offered && (
        <button className={`btn thread ${size} la-proj-btn`} onClick={toggle} aria-haspopup="dialog" aria-expanded={open}
          title={`Project for this recording (${shortcutLabel(PROJECT_SHORTCUT)})`} aria-label={`Project: ${name}. Change`}>
          <ChoiceDot choice={sug.choice} projects={projects} />
          <span className="name">{name}</span>
          <ChevronDown size={14} aria-hidden />
        </button>
      )}
      {open && <ProjectPicker value={sug.choice} placement={placement} onClose={() => setOpen(false)} onPick={(c) => { pickNextProject(c); setOpen(false); }} />}
    </div>
  );
}
/** Alias for screens that read better with it. */
export const StartRecording = RecordButton;

/** The live header's project chip: the recording's project; click to change it mid-recording. */
export function LiveProjectChip() {
  const { state, setProject } = useRecorder();
  const projects = useProjectList();
  const offered = useProjectsOffered();
  const [open, setOpen] = useState(false);
  usePickerShortcut(useCallback(() => setOpen(true), []), offered);
  if (!offered) return null;
  const name = state.project === "auto" ? "Auto project" : state.projectName ?? choiceLabel(state.project, projects);
  return (
    <div className="la-record" style={{ position: "relative" }}>
      <button className="la-chip" onClick={() => setOpen((o) => !o)} aria-haspopup="dialog" aria-expanded={open}
        title={state.project === "auto" ? "Sutra picks the project from what's said. Click to choose one now." : "Change this recording's project"}>
        <ChoiceDot choice={state.project} projects={projects} />
        <span>{name}</span>
        <ChevronDown size={13} aria-hidden />
      </button>
      {open && <ProjectPicker value={state.project} onClose={() => setOpen(false)} onPick={(c) => { setOpen(false); void setProject(c); }} />}
    </div>
  );
}
