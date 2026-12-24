// ⌘K / Ctrl+K: one box to go anywhere and do anything — meetings (by title, notes or what was said),
// people, projects, actions (Start recording, Ask Sutra, Pair a phone…) and Settings sections. Arrow keys
// move, Enter runs, Esc closes. Ranking is in palette/model.ts.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { CircleCheck, FolderClosed, Home as HomeIcon, Laptop, MessageSquareQuote, Moon, Search, Settings2, Smartphone, Sparkles, Sun, UserRound, Users, Waypoints } from "lucide-react";
import { api } from "../../local/sutra";
import { desktop } from "../../desktop/bridge";
import { useRecorder } from "../recorder";
import { useSuggestion } from "../live/projectSuggest";
import { applyTheme, readTheme } from "../theme";
import { shortDate } from "../format";
import { projectName } from "../projects/model";
import { RECORD_SHORTCUT, SETTINGS_SHORTCUT, shortcutLabel } from "../platform";
import { searchWords, snippetAround } from "../library/model";
import { flatten, moveIndex, rankPalette, type PaletteItem, type RankedGroup } from "./model";
import "./palette.css";

type Run = () => void;
interface Item extends PaletteItem { run: Run; icon?: ReactNode; kbd?: string }

const SETTINGS: { id: string; label: string; keywords?: string; desktopOnly?: boolean; phoneOnly?: boolean }[] = [
  { id: "general", label: "General", keywords: "name microphone theme appearance dark light language detect" },
  { id: "intelligence", label: "Intelligence", keywords: "ai engine model transcription speech whisper download claude codex" },
  { id: "people", label: "People", keywords: "speakers voices rename" },
  { id: "context", label: "Your context", keywords: "priors profile beliefs" },
  { id: "connections", label: "Connections", keywords: "mcp tools integrations" },
  { id: "phones", label: "Phones", keywords: "pair phone qr relay", desktopOnly: true },
  { id: "mac", label: "Your computer", keywords: "pair computer mac queue", phoneOnly: true },
  { id: "backup", label: "Backup & restore", keywords: "export import" },
  { id: "recap", label: "Daily recap", keywords: "notification summary" },
  { id: "advanced", label: "Advanced", keywords: "debug pending audio" },
];

export function CommandPalette({ onClose, openSettings }: { onClose: () => void; openSettings: (section?: string) => void }) {
  const nav = useNavigate();
  const { state: rec, startRecording, stop } = useRecorder();
  const suggestion = useSuggestion();
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [meetings, setMeetings] = useState<any[]>([]);
  const [people, setPeople] = useState<any[]>([]);
  const [projects, setProjects] = useState<any[]>([]);
  const [said, setSaid] = useState<{ cid: number; text: string }[]>([]);
  const input = useRef<HTMLInputElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    input.current?.focus();
    void api.listConversations({ limit: 400 }).then((r: any[]) => setMeetings(r)).catch(() => {});
    void api.listPeople().then((r: any[]) => setPeople(r.filter((p) => !p.provisional))).catch(() => {});
    void api.listProjects().then((r: any[]) => setProjects(r)).catch(() => {});
  }, []);

  // What was said: a transcript search once the query has a real word in it.
  useEffect(() => {
    const words = searchWords(q).filter((w) => w.length >= 3);
    if (!words.length) { setSaid([]); return; }
    const t = setTimeout(() => {
      void api.searchTranscripts(words, 30).then((rows: any[]) => {
        const seen = new Set<number>();
        const out: { cid: number; text: string }[] = [];
        for (const r of rows) {
          const cid = Number(r.conversation_id);
          if (seen.has(cid)) continue;
          seen.add(cid);
          out.push({ cid, text: snippetAround(String(r.text ?? ""), words, 40) });
        }
        setSaid(out.slice(0, 6));
      }).catch(() => setSaid([]));
    }, 160);
    return () => clearTimeout(t);
  }, [q]);

  const go = (path: string) => () => nav(path);
  const items: Item[] = useMemo(() => {
    const recording = rec.capture !== "idle";
    // The projects used most recently (meetings come newest first).
    const last = new Map<number, string>();
    for (const m of meetings) if (m.project_id != null && !last.has(Number(m.project_id))) last.set(Number(m.project_id), String(m.started_at ?? m.created_at ?? ""));
    const recent = [...projects].sort((a, b) => (last.get(Number(b.id)) ?? "").localeCompare(last.get(Number(a.id)) ?? "")).slice(0, 3);
    const actions: Item[] = [
      recording
        ? { id: "a:stop", group: "Actions", label: "Stop recording and write notes", keywords: "stop end", suggested: true, run: () => void stop(), icon: <span className="rec-dot" />, kbd: shortcutLabel(RECORD_SHORTCUT) }
        : { id: "a:rec", group: "Actions", label: `Start recording${suggestion.choice !== "auto" && suggestion.name ? ` · ${suggestion.name}` : ""}`, keywords: "record new meeting mic capture",
            suggested: true, run: () => { void startRecording({ projectId: suggestion.choice }); nav("/live"); }, icon: <span className="rec-ring" />, kbd: shortcutLabel(RECORD_SHORTCUT) },
      ...(!recording ? recent.map((p): Item => ({
        id: `a:rec-${p.id}`, group: "Actions", label: `Start recording in ${projectName(p)}`, keywords: "record project",
        run: () => { void startRecording({ projectId: Number(p.id) }); nav("/live"); }, icon: <span className="rec-ring" />,
      })) : []),
      { id: "a:ask", group: "Actions", label: q.trim() ? `Ask Sutra “${q.trim()}”` : "Ask Sutra", keywords: "question chat answer", suggested: true,
        run: () => nav(q.trim() ? `/ask?q=${encodeURIComponent(q.trim())}` : "/ask"), icon: <Sparkles size={15} /> },
      { id: "a:home", group: "Actions", label: "Go to Home", keywords: "home start", run: go("/"), icon: <HomeIcon size={15} /> },
      { id: "a:people", group: "Actions", label: "Go to People", keywords: "people contacts", run: go("/people"), icon: <Users size={15} /> },
      { id: "a:projects", group: "Actions", label: "Go to Projects", keywords: "projects folders", run: go("/projects"), icon: <FolderClosed size={15} /> },
      { id: "a:graph", group: "Actions", label: "Open the graph", keywords: "graph connections map", run: go("/graph"), icon: <Waypoints size={15} /> },
      { id: "a:ready", group: "Actions", label: "Check setup — Ready to record", keywords: "setup permissions microphone ready checklist", run: go("/setup"), icon: <CircleCheck size={15} /> },
      desktop
        ? { id: "a:pair", group: "Actions", label: "Pair a phone", keywords: "phone qr mobile", suggested: true, run: () => openSettings("phones"), icon: <Smartphone size={15} /> }
        : { id: "a:pair", group: "Actions", label: "Pair with your computer", keywords: "computer mac qr", run: () => openSettings("mac"), icon: <Laptop size={15} /> },
      { id: "a:theme", group: "Actions", label: readTheme() === "dark" ? "Switch to light theme" : "Switch to dark theme", keywords: "theme appearance dark light",
        run: () => applyTheme(readTheme() === "dark" ? "light" : "dark", true), icon: readTheme() === "dark" ? <Sun size={15} /> : <Moon size={15} /> },
    ];
    const ms: Item[] = meetings.map((m, i) => ({
      id: `m:${m.id}`, group: "Meetings", label: m.title || "Untitled meeting", hint: shortDate(m.started_at ?? m.created_at),
      keywords: `${m.subtitle ?? ""} ${(m.tags ?? []).join(" ")} ${m.source_app ?? ""}`, suggested: i < 3, boost: meetings.length - i,
      run: go(`/m/${m.id}`),
    }));
    const ps: Item[] = people.map((p) => ({ id: `p:${p.id}`, group: "People", label: p.canonical_name, hint: p.is_me ? "You" : undefined, run: go(`/people/${p.id}`), icon: <UserRound size={15} /> }));
    const pr: Item[] = projects.map((p) => ({ id: `j:${p.id}`, group: "Projects", label: projectName(p), run: go(`/projects/${p.id}`), icon: <FolderClosed size={15} /> }));
    const st: Item[] = SETTINGS.filter((s) => (s.desktopOnly ? !!desktop : s.phoneOnly ? !desktop : true))
      .map((s) => ({ id: `s:${s.id}`, group: "Settings", label: s.label, hint: "Settings", keywords: s.keywords, run: () => openSettings(s.id), icon: <Settings2 size={15} />, kbd: s.id === "general" ? shortcutLabel(SETTINGS_SHORTCUT) : undefined }));
    return [...actions, ...ms, ...ps, ...pr, ...st];
  }, [meetings, people, projects, rec.capture, suggestion, q, startRecording, stop]); // eslint-disable-line react-hooks/exhaustive-deps

  const groups: RankedGroup[] = useMemo(() => {
    const ranked = rankPalette(items, q, q.trim() ? 6 : 4);
    if (!said.length) return ranked;
    // Meetings that match only in what was said, with the line.
    const byId = new Map(meetings.map((m) => [Number(m.id), m]));
    const extra: Item[] = said.map((s) => {
      const m = byId.get(s.cid);
      return { id: `t:${s.cid}`, group: "Meetings", label: m?.title || "Untitled meeting", hint: `“${s.text}”`, run: go(`/m/${s.cid}`), icon: <MessageSquareQuote size={15} /> };
    });
    const mg = ranked.find((g) => g.group === "Meetings");
    const have = new Set((mg?.items ?? []).map((x) => x.id.slice(2)));
    const add = extra.filter((x) => !have.has(x.id.slice(2)));
    if (!add.length) return ranked;
    if (mg) return ranked.map((g) => (g === mg ? { ...g, items: [...g.items, ...add].slice(0, 9) } : g));
    return [...ranked, { group: "Meetings", items: add }];
  }, [items, q, said, meetings]); // eslint-disable-line react-hooks/exhaustive-deps

  const flat = flatten(groups) as Item[];
  useEffect(() => { setActive(0); }, [q]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const run = (it: Item | undefined) => { if (!it) return; onClose(); it.run(); };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => moveIndex(i, 1, flat.length)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => moveIndex(i, -1, flat.length)); }
    else if (e.key === "Enter") { e.preventDefault(); run(flat[active]); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
  };

  let i = -1;
  return (
    <div className="cmdk-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cmdk" role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={onKey}>
        <div className="cmdk-input">
          <Search size={16} aria-hidden />
          <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search meetings, people, projects, or type a command…"
            role="combobox" aria-expanded aria-controls="cmdk-list" aria-activedescendant={flat[active] ? `cmdk-${flat[active].id}` : undefined} aria-autocomplete="list" />
          <kbd className="kbd">esc</kbd>
        </div>
        <div className="cmdk-list" id="cmdk-list" role="listbox" ref={list} aria-label="Results">
          {!flat.length && (
            <div className="cmdk-empty">
              <p>Nothing matches “{q.trim()}”.</p>
              <button className="btn sm" onClick={() => run({ id: "x", group: "Actions", label: "", run: () => nav(`/ask?q=${encodeURIComponent(q.trim())}`) })}><Sparkles size={13} /> Ask Sutra instead</button>
            </div>
          )}
          {groups.map((g) => (
            <div key={g.group} role="group" aria-label={g.group} className="cmdk-group">
              <div className="cmdk-label">{g.group}</div>
              {(g.items as Item[]).map((it) => {
                i++;
                const n = i;
                return (
                  <div key={it.id} id={`cmdk-${it.id}`} data-i={n} role="option" aria-selected={n === active}
                    className={`cmdk-item${n === active ? " active" : ""}`} onMouseMove={() => setActive(n)} onClick={() => run(it)}>
                    <span className="cmdk-ic" aria-hidden>{it.icon ?? <span className="cmdk-dot" />}</span>
                    <span className="cmdk-text">{it.label}</span>
                    {it.hint && <span className="cmdk-hint">{it.hint}</span>}
                    {it.kbd && <kbd className="kbd">{it.kbd}</kbd>}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="cmdk-foot" aria-hidden>
          <span><kbd className="kbd">↑</kbd><kbd className="kbd">↓</kbd> move</span>
          <span><kbd className="kbd">↵</kbd> open</span>
          <span><kbd className="kbd">esc</kbd> close</span>
        </div>
      </div>
    </div>
  );
}
