import { memo, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Check, ChevronRight, FolderClosed, FolderOpen, House, Laptop, List, ListFilter, Loader2, Pin, Search, Settings as Gear, Sparkles, Square, Users, X } from "lucide-react";
import { api } from "../local/sutra";
import { setMeetingFilter, useMeetingFilter } from "./projects/filter";
import { projectColor, projectFolders, projectName, type ProjectLike } from "./projects/model";
import "./features.css";
import { desktop, type DetectionState } from "../desktop/bridge";
import { useDataVersion } from "./events";
import { clock, shortDate } from "./format";
import { useNow, useRecorder } from "./recorder";
import { AppIcon, Popover, friendlyError } from "./ui";
import { MeetingTile } from "./meetingTile";
import { useMac, useQueueStats } from "../pairing/runtime";
import { computerName, RECORD_SHORTCUT, SEARCH_SHORTCUT, SETTINGS_SHORTCUT, shortcutLabel } from "./platform";
import { useIncremental } from "./windowing";
import { RecordButton } from "./live/RecordButton";
import { ReadinessDot } from "./ready/Readiness";
import { OPEN_SEND_QUEUE_EVENT, SendQueueButton } from "./pairing/SendQueue";
import { NO_FILTER, activeFilterCount, libraryGroups, passesFilter, pinnedIds, searchLibrary, searchWords, snippetAround, type LibraryFilter } from "./library/model";

interface MeetingRow {
  id: number;
  title: string | null;
  subtitle: string | null;
  summary: string | null;
  started_at: string | null;
  created_at: string | null;
  status: string | null;
  tags: string[];
  source_app: string | null;
  project_id: number | null;
  participant_person_ids?: number[];
}

// Graph lives under Projects (and in ⌘K); the sidebar keeps the four places people go every day.
const NAV: { to: string; label: string; icon: typeof House; on: (path: string) => boolean }[] = [
  { to: "/", label: "Home", icon: House, on: (p) => p === "/" },
  { to: "/ask", label: "Ask Sutra", icon: Sparkles, on: (p) => p.startsWith("/ask") },
  { to: "/people", label: "People", icon: Users, on: (p) => p.startsWith("/people") },
  { to: "/projects", label: "Projects", icon: FolderClosed, on: (p) => p.startsWith("/projects") || p.startsWith("/graph") },
];

/** Open the ⌘K palette from anywhere (App listens). */
export const OPEN_PALETTE_EVENT = "sutra:open-palette";

function matches(m: MeetingRow, q: string): boolean {
  const hay = `${m.title ?? ""} ${m.subtitle ?? ""} ${m.summary ?? ""} ${(m.tags ?? []).join(" ")} ${m.source_app ?? ""}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

/** The running clock, in its own component so only it re-renders every second. */
function Clock({ since, className, style }: { since: number | null; className?: string; style?: CSSProperties }) {
  const now = useNow(since != null);
  return <span className={className} style={style}>{since ? clock(now - since) : ""}</span>;
}

/** One meeting in the list. Memoised: the list re-renders on search and data changes, not per row. */
const MeetingItem = memo(function MeetingItem({ m, active, project, onOpen, snippet }: {
  m: MeetingRow; active: boolean; project: ProjectLike | undefined; onOpen: (id: number) => void; snippet?: string | null;
}) {
  return (
    <button className={`item has-tile${active ? " active" : ""}`} onClick={() => onOpen(m.id)} aria-current={active ? "page" : undefined}>
      <MeetingTile m={m} writing={!m.title && m.status !== "failed"} projectColor={project ? projectColor(project) : null} />
      <span className="item-body">
        <span className="item-head">
          <span className="item-title">{m.title || (m.status === "failed" ? "Couldn't write notes" : "Writing notes…")}</span>
          <span className="item-date">{shortDate(m.started_at ?? m.created_at)}</span>
        </span>
        <span className="item-sub">
          {m.status === "failed" && <span className="dot" style={{ background: "var(--warn)" }} />}
          {snippet ? <span className="item-said">“{snippet}”</span> : <>
            {project && (
              <span className="item-proj" style={{ ["--pc" as any]: projectColor(project) }}>
                {projectName(project)} ·{" "}
              </span>
            )}
            {m.subtitle || m.summary || (m.status === "failed" ? "Open to retry." : "Transcribed — notes are on the way.")}
          </>}
        </span>
      </span>
    </button>
  );
});

export function Sidebar({ onOpenSettings, banner }: { onOpenSettings: () => void; banner?: ReactNode }) {
  const nav = useNavigate();
  const { pathname } = useLocation();
  const version = useDataVersion();
  const { state: rec, startRecording, stop, cancelStart } = useRecorder();
  const [rows, setRows] = useState<MeetingRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [detection, setDetection] = useState<DetectionState>({ active: null, visible: false });
  const [projects, setProjects] = useState<Map<number, ProjectLike>>(new Map());
  const filter = useMeetingFilter();
  // The library filter: project (shared with Projects pages), person, this week, has open actions.
  const [more, setMore] = useState<Omit<LibraryFilter, "projectId">>({ personId: null, thisWeek: false, openActions: false });
  const libFilter: LibraryFilter = { ...more, projectId: filter };
  const [filterOpen, setFilterOpen] = useState(false);
  const [people, setPeople] = useState<{ id: number; canonical_name: string; provisional?: number }[]>([]);
  const [openActionMeetings, setOpenActionMeetings] = useState<Set<number>>(new Set());
  const [pinned, setPinned] = useState<number[]>([]);
  // What was said: transcript lines that match the search, one per meeting.
  const [said, setSaid] = useState<Map<number, string>>(new Map());
  useEffect(() => {
    const words = searchWords(query).filter((w) => w.length >= 3);
    if (!words.length) { setSaid(new Map()); return; }
    let alive = true;
    const t = setTimeout(() => {
      void api.searchTranscripts(words, 80).then((hits: any[]) => {
        if (!alive) return;
        const m = new Map<number, string>();
        for (const h of hits) if (!m.has(Number(h.conversation_id))) m.set(Number(h.conversation_id), snippetAround(String(h.text ?? ""), words, 36));
        setSaid(m);
      }).catch(() => { if (alive) setSaid(new Map()); });
    }, 180);
    return () => { alive = false; clearTimeout(t); };
  }, [query, version]);
  // How the meeting list is grouped: by date, or in project folders (Projects pages open the folders).
  const [list, setList] = useState<"meetings" | "projects">(pathname.startsWith("/projects") ? "projects" : "meetings");
  useEffect(() => { if (pathname.startsWith("/projects")) setList("projects"); }, [pathname]);
  // The project in view: the open project page, or the open meeting's project.
  const openProjectId = (() => {
    const p = Number(pathname.match(/^\/projects\/(\d+)/)?.[1] ?? NaN);
    if (Number.isFinite(p)) return p;
    const mid = Number(pathname.match(/^\/m\/(\d+)/)?.[1] ?? NaN);
    return (rows ?? []).find((r) => r.id === mid)?.project_id ?? null;
  })();

  useEffect(() => {
    let alive = true;
    api.listConversations()
      .then((r: any[]) => { if (alive) { setRows(r as MeetingRow[]); setLoadError(null); } })
      .catch((e) => { if (alive) { setRows([]); setLoadError(friendlyError(e)); } });
    // Project names + colours for the list items (a mapped meeting shows its project).
    api.listProjects()
      .then((ps: any[]) => { if (alive) setProjects(new Map(ps.map((p) => [p.id, p]))); })
      .catch(() => {});
    api.listPeople().then((ps: any[]) => { if (alive) setPeople(ps.filter((p) => !p.provisional)); }).catch(() => {});
    api.actionItems("open").then((a: any[]) => { if (alive) setOpenActionMeetings(new Set(a.map((x) => Number(x.source_conversation)).filter(Number.isFinite))); }).catch(() => {});
    api.getSettings().then((s) => { if (alive) setPinned(pinnedIds(s)); }).catch(() => {});
    return () => { alive = false; };
  }, [version, rec.status]);

  useEffect(() => {
    if (!desktop) return;
    void desktop.detection.get().then(setDetection).catch(() => {});
    return desktop.detection.onChange(setDetection);
  }, []);

  const hits = useMemo(
    () => searchLibrary((rows ?? []).filter((m) => passesFilter(m, libFilter, openActionMeetings)), query, said),
    [rows, query, said, filter, more, openActionMeetings], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const filtered = useMemo(() => hits.map((h) => h.row), [hits]);
  const snippets = useMemo(() => new Map(hits.filter((h) => h.snippet).map((h) => [h.row.id, h.snippet!])), [hits]);
  const filterProject = filter != null ? projects.get(filter) : undefined;
  const filterCount = activeFilterCount(libFilter);
  const narrowed = filterCount > 0 || !!query.trim();
  const groups = useMemo(() => (query.trim() ? (filtered.length ? [{ label: `${filtered.length} result${filtered.length === 1 ? "" : "s"}`, items: filtered }] : []) : libraryGroups(filtered)), [filtered, query]);
  const pinnedRows = useMemo(() => (narrowed ? [] : pinned.map((id) => (rows ?? []).find((r) => r.id === id)).filter((r): r is MeetingRow => !!r)), [pinned, rows, narrowed]);
  const clearFilters = () => { setMeetingFilter(null); setMore({ personId: null, thisWeek: false, openActions: false }); };
  // Hundreds of meetings: render the first ones, more as the list scrolls (a new search starts over).
  const win = useIncremental(filtered.length, { initial: 80, step: 80, resetKey: `${query}|${filter}|${JSON.stringify(more)}` });
  const openMeeting = useMemo(() => (id: number) => nav(`/m/${id}`), [nav]);
  const activeId = Number(pathname.match(/^\/m\/(\d+)/)?.[1] ?? NaN);
  const recording = rec.status === "recording" || rec.status === "starting";

  // In the Projects view, Enter asks within the project in view (if any); elsewhere across everything.
  const askScope = list === "projects" && openProjectId != null && projects.has(openProjectId) ? openProjectId : null;
  const askUrl = (projectId: number | null) => `/ask?q=${encodeURIComponent(query.trim())}${projectId != null ? `&project=${projectId}` : ""}`;
  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && query.trim()) nav(askUrl(askScope));
    if (e.key === "Escape") setQuery("");
  };

  return (
    <aside className="sidebar">
      <div className="side-top drag"><span className="side-brand"><img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" />Sutra</span></div>
      <label className="search side-search">
        <Search size={14} />
        <input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onSearchKey} placeholder={list === "projects" ? "Filter projects" : "Search meetings"} aria-label={list === "projects" ? "Search projects and meetings" : "Search meetings, including what was said"} />
        {query ? <button className="icon-btn ghost sm" onClick={() => setQuery("")} aria-label="Clear search"><X size={13} /></button>
          : <button type="button" className="kbd-btn" onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))} title="Search everything and run commands" aria-label="Open the command palette"><kbd>{shortcutLabel(SEARCH_SHORTCUT)}</kbd></button>}
      </label>
      <nav className="side-nav" aria-label="Sections">
        {NAV.map(({ to, label, icon: Icon, on }) => (
          <button key={to} aria-current={on(pathname) ? "page" : undefined} onClick={() => nav(to)}>
            <Icon size={15} /> {label}
          </button>
        ))}
      </nav>
      {banner}

      {recording ? (
        <div className="banner rec">
          <span className="live-dot" />
          <span className="grow">
            Recording{rec.app ? <span className="muted"> · {rec.app}</span> : null}
          </span>
          <Clock since={rec.status === "recording" ? rec.startedAt : null} className="faint" style={{ fontFamily: "var(--mono)", fontSize: 12.5 }} />
          {pathname !== "/live" && <button className="link" onClick={() => nav("/live")}>Open</button>}
        </div>
      ) : rec.status === "processing" ? (
        <div className="banner"><Loader2 size={15} className="spin" /><span className="grow">Writing your notes…</span></div>
      ) : detection.visible && detection.active ? (
        <div className="banner">
          <AppIcon src={detection.active.icon} name={detection.active.app} size={18} className="app-icon" />
          <span className="grow">{detection.active.app} <span className="muted">in call</span></span>
          <button className="link" onClick={() => { void startRecording({ app: detection.active!.app }); nav("/live"); }}>Record</button>
          <button className="x" aria-label="Dismiss" onClick={() => desktop?.pill.action("dismiss")}><X size={14} /></button>
        </div>
      ) : !desktop ? <MacChip /> : null}

      <div className="side-section">
        <span>{list === "projects" ? "By project" : "Meetings"}</span>
        <span className="side-section-tools">
          {list === "meetings" && (
            <Popover open={filterOpen} onOpenChange={setFilterOpen} trigger={
              <button className={`side-filter-btn${filterCount ? " on" : ""}`} onClick={() => setFilterOpen((v) => !v)} aria-haspopup="menu" aria-expanded={filterOpen}
                aria-label={filterCount ? `Filters, ${filterCount} on` : "Filter meetings"} title="Filter meetings">
                <ListFilter size={13} />{filterCount > 0 && <span className="side-filter-n">{filterCount}</span>}
              </button>
            }>
              <FilterMenu filter={libFilter} projects={[...projects.values()]} people={people}
                onProject={(id) => setMeetingFilter(id)} onChange={(p) => setMore((m) => ({ ...m, ...p }))} onClear={clearFilters} />
            </Popover>
          )}
          <span className="side-view" role="group" aria-label="Group meetings">
            <button aria-pressed={list === "meetings"} onClick={() => setList("meetings")} title="By date" aria-label="By date"><List size={13} /></button>
            <button aria-pressed={list === "projects"} onClick={() => setList("projects")} title="By project" aria-label="By project"><FolderClosed size={13} /></button>
          </span>
        </span>
      </div>
      {list === "meetings" && filterCount > 0 && (
        <div className="side-chips" aria-label="Active filters">
          {filter != null && <FilterChip label={projectName(filterProject)} dot={projectColor(filterProject)} onClear={() => setMeetingFilter(null)} />}
          {more.personId != null && <FilterChip label={people.find((p) => p.id === more.personId)?.canonical_name ?? "Person"} onClear={() => setMore((m) => ({ ...m, personId: null }))} />}
          {more.thisWeek && <FilterChip label="This week" onClear={() => setMore((m) => ({ ...m, thisWeek: false }))} />}
          {more.openActions && <FilterChip label="Has open actions" onClear={() => setMore((m) => ({ ...m, openActions: false }))} />}
        </div>
      )}
      {list === "projects" ? (
        <ProjectTree rows={rows} projects={[...projects.values()]} query={query} activeId={activeId} openProjectId={openProjectId}
          askScope={askScope != null ? projects.get(askScope) ?? null : null} onAsk={(pid) => nav(askUrl(pid))} />
      ) : (
      <nav className="list" aria-label="Meetings">
        {rows === null ? (
          <div style={{ padding: 8 }}>{[0, 1, 2].map((i) => <div key={i} className="skel" style={{ height: 50, margin: "8px 0" }} />)}</div>
        ) : groups.length === 0 ? (
          <div className="list-empty" role={loadError ? "alert" : undefined}>
            {loadError ? `Couldn't load your meetings — ${loadError}`
              : narrowed ? <>
                  <p>No meetings match{query.trim() ? ` “${query.trim()}”` : " these filters"}.</p>
                  <div className="list-empty-actions">
                    {query.trim() && <button className="btn sm" onClick={() => nav(`/ask?q=${encodeURIComponent(query.trim())}`)}><Sparkles size={13} /> Ask Sutra instead</button>}
                    {filterCount > 0 && <button className="btn sm" onClick={clearFilters}>Clear filters</button>}
                  </div>
                </>
              : "Your meetings will appear here. Press Record, or let Sutra notice your next call."}
          </div>
        ) : (
          <>
            {query.trim() && (
              <button className="item side-ask" onClick={() => nav(`/ask?q=${encodeURIComponent(query.trim())}`)}>
                <span className="item-head"><span className="item-title"><Sparkles size={13} /> Ask Sutra “{query.trim()}”</span></span>
              </button>
            )}
            {filterCount > 0 && !query.trim() && <div className="group-label">{filtered.length} meeting{filtered.length === 1 ? "" : "s"}</div>}
            {pinnedRows.length > 0 && (
              <section aria-label="Pinned">
                <div className="group-label"><Pin size={11} aria-hidden /> Pinned</div>
                {pinnedRows.map((m) => (
                  <MeetingItem key={`pin-${m.id}`} m={m} active={m.id === activeId} onOpen={openMeeting}
                    project={m.project_id != null ? projects.get(m.project_id) : undefined} />
                ))}
              </section>
            )}
            {(() => {
              let left = win.limit;
              return groups.map((g) => {
                if (left <= 0) return null;
                const items = g.items.slice(0, left);
                left -= items.length;
                return (
                  <section key={g.label}>
                    <div className="group-label">{g.label}</div>
                    {items.map((m) => (
                      <MeetingItem key={m.id} m={m} active={m.id === activeId} onOpen={openMeeting} snippet={snippets.get(m.id)}
                        project={m.project_id != null ? projects.get(m.project_id) : undefined} />
                    ))}
                  </section>
                );
              });
            })()}
            {win.more && <div ref={win.sentinel} className="list-more" aria-hidden />}
          </>
        )}
      </nav>
      )}

      <div className="side-bottom">
        {rec.status === "starting" ? (
          <button className="record-btn is-recording" onClick={cancelStart} title="Cancel" aria-label="Starting — cancel">
            <Loader2 size={16} className="spin" /> Starting…{rec.slowStart && <span className="timer">Cancel</span>}
          </button>
        ) : recording ? (
          <button className="record-btn is-recording" onClick={() => void stop()} title={`Stop (${shortcutLabel(RECORD_SHORTCUT)})`}>
            <Square size={14} fill="currentColor" />
            Stop <Clock since={rec.startedAt} className="timer" />
          </button>
        ) : (
          <RecordButton size="sm" placement="up" app={detection.active?.app ?? null} onStarted={() => nav("/live")} showStop={false} />
        )}
        <button className="icon-btn ghost" onClick={onOpenSettings} aria-label="Settings" title={`Settings (${shortcutLabel(SETTINGS_SHORTCUT)})`}><Gear size={17} /></button>
      </div>
      <div className="side-status">
        <ReadinessDot onOpen={() => nav("/setup")} />
        {!desktop && <SendQueueButton />}
      </div>
    </aside>
  );
}

const TOP = 5;

/** Projects view: a folder per project with its latest meetings (all of them on "Show all"), and search
 *  that narrows every folder at once — plus Ask, inside the project in view or across all meetings. */
function ProjectTree({ rows, projects, query, activeId, openProjectId, askScope, onAsk }: {
  rows: MeetingRow[] | null; projects: ProjectLike[]; query: string; activeId: number; openProjectId: number | null;
  askScope: ProjectLike | null; onAsk: (projectId: number | null) => void;
}) {
  const nav = useNavigate();
  // Folders the user opened or closed by hand; that wins over the automatic opening below.
  const [open, setOpen] = useState<Map<string, boolean>>(new Map());
  const [full, setFull] = useState<Set<string>>(new Set());
  const q = query.trim();
  const folders = useMemo(() => projectFolders(rows ?? [], projects, q, matches), [rows, projects, q]);
  const keyOf = (p: ProjectLike | null) => (p ? String(p.id) : "none");
  // The project in view is open; while searching, every folder with a hit is.
  const isOpen = (p: ProjectLike | null) => open.get(keyOf(p)) ?? (!!q || (p != null && p.id === openProjectId));
  const flip = (p: ProjectLike | null) => setOpen((m) => new Map(m).set(keyOf(p), !isOpen(p)));
  const toggle = (set: Set<string>, k: string) => { const n = new Set(set); if (n.has(k)) n.delete(k); else n.add(k); return n; };

  if (rows === null) return <div className="list" style={{ padding: 8 }}>{[0, 1, 2].map((i) => <div key={i} className="skel" style={{ height: 40, margin: "8px 0" }} />)}</div>;
  return (
    <nav className="list ptree" aria-label="Projects">
      {q && (
        <>
          {askScope && (
            <button className="item" onClick={() => onAsk(askScope.id)}>
              <div className="item-head"><span className="item-title" style={{ display: "flex", gap: 8, alignItems: "center" }}><Sparkles size={14} /> Ask in {projectName(askScope)}</span></div>
              <div className="item-sub">“{q}” in this project’s meetings</div>
            </button>
          )}
          <button className="item" onClick={() => onAsk(null)}>
            <div className="item-head"><span className="item-title" style={{ display: "flex", gap: 8, alignItems: "center" }}><Sparkles size={14} /> Ask Sutra</span></div>
            <div className="item-sub">“{q}” across all your meetings</div>
          </button>
        </>
      )}
      {!folders.length && <div className="list-empty">{q ? "No projects or meetings match." : "No projects yet."}</div>}
      {folders.map(({ project: p, meetings, total }) => {
        const k = keyOf(p), expanded = isOpen(p);
        const shown = full.has(k) || q ? meetings : meetings.slice(0, TOP);
        const Icon = expanded ? FolderOpen : FolderClosed;
        return (
          <section key={k} className="pfolder" style={{ ["--pc" as any]: projectColor(p) }}>
            <div className={`pfolder-head${p && p.id === openProjectId ? " active" : ""}`}>
              <button className="pfolder-toggle" aria-expanded={expanded} aria-label={expanded ? "Collapse" : "Expand"}
                onClick={() => flip(p)}><ChevronRight size={14} /></button>
              <button className="pfolder-name" onClick={() => (p ? nav(`/projects/${p.id}`) : flip(p))}>
                <Icon size={15} className="pfolder-icon" />
                <span className="grow">{p ? projectName(p) : "Not in a project"}</span>
                <span className="pfolder-count">{q && meetings.length !== total ? `${meetings.length}/${total}` : total}</span>
              </button>
            </div>
            {expanded && (
              <div className="pfolder-body">
                {!meetings.length && <div className="pfolder-empty">No meetings yet</div>}
                {shown.map((m) => (
                  <button key={m.id} className={`item${m.id === activeId ? " active" : ""}`} onClick={() => nav(`/m/${m.id}`)}>
                    <div className="item-head">
                      <span className="item-title">{m.title || (m.status === "failed" ? "Couldn't write notes" : "Writing notes…")}</span>
                      <span className="item-date">{shortDate(m.started_at ?? m.created_at)}</span>
                    </div>
                  </button>
                ))}
                {!q && meetings.length > TOP && (
                  <button className="pfolder-more" onClick={() => setFull((s) => toggle(s, k))}>
                    {full.has(k) ? "Show fewer" : `Show all ${meetings.length}`}
                  </button>
                )}
              </div>
            )}
          </section>
        );
      })}
    </nav>
  );
}

/** Phone paired with a computer: a quiet line when it's out of reach or recordings are waiting for it. */
function MacChip() {
  const mac = useMac();
  const stats = useQueueStats(!!mac.pairing);
  if (!mac.pairing) return null;
  const waiting = stats?.recordings ?? 0;
  const state = mac.status.state;
  const host = computerName(mac.pairing.hostName);
  const text = state === "revoked" ? `Removed by ${host}`
    : state === "online" ? (waiting ? `Sending ${waiting} to ${host}…` : null)
    : state === "connecting" ? (waiting ? `${waiting} waiting for ${host}` : null)
    : `${computerName(mac.pairing.hostName, true)} not reachable${waiting ? ` · ${waiting} waiting` : ""}`;
  if (!text) return null;
  return (
    <div className="banner">
      <Laptop size={15} />
      <span className="grow">{text}</span>
      <button className="link" onClick={() => window.dispatchEvent(new CustomEvent(OPEN_SEND_QUEUE_EVENT))}>Details</button>
    </div>
  );
}

/** The sidebar filter: project, person, this week, has open actions. */
function FilterMenu({ filter, projects, people, onProject, onChange, onClear }: {
  filter: LibraryFilter; projects: ProjectLike[]; people: { id: number; canonical_name: string }[];
  onProject: (id: number | null) => void; onChange: (p: Partial<Omit<LibraryFilter, "projectId">>) => void; onClear: () => void;
}) {
  const tick = (on: boolean) => <span className="filter-tick" aria-hidden>{on ? <Check size={13} /> : null}</span>;
  return (
    <div className="filter-menu">
      <button role="menuitemcheckbox" aria-checked={filter.thisWeek} onClick={() => onChange({ thisWeek: !filter.thisWeek })}>{tick(filter.thisWeek)}This week</button>
      <button role="menuitemcheckbox" aria-checked={filter.openActions} onClick={() => onChange({ openActions: !filter.openActions })}>{tick(filter.openActions)}Has open actions</button>
      {projects.length > 0 && <>
        <div className="sep" role="separator" />
        <div className="filter-label">Project</div>
        <div className="menu-scroll">
          {projects.map((p) => (
            <button key={p.id} role="menuitemradio" aria-checked={filter.projectId === p.id} onClick={() => onProject(filter.projectId === p.id ? null : p.id)}>
              {tick(filter.projectId === p.id)}<span className="pdot" style={{ ["--pc" as any]: projectColor(p) }} />{projectName(p)}
            </button>
          ))}
        </div>
      </>}
      {people.length > 0 && <>
        <div className="sep" role="separator" />
        <div className="filter-label">Person</div>
        <div className="menu-scroll">
          {people.map((p) => (
            <button key={p.id} role="menuitemradio" aria-checked={filter.personId === p.id} onClick={() => onChange({ personId: filter.personId === p.id ? null : p.id })}>
              {tick(filter.personId === p.id)}{p.canonical_name}
            </button>
          ))}
        </div>
      </>}
      {activeFilterCount(filter) > 0 && <>
        <div className="sep" role="separator" />
        <button onClick={onClear}><span className="filter-tick" />Clear filters</button>
      </>}
    </div>
  );
}

function FilterChip({ label, dot, onClear }: { label: string; dot?: string; onClear: () => void }) {
  return (
    <span className="kchip side-chip">
      {dot && <span className="pdot" style={{ ["--pc" as any]: dot }} />}{label}
      <button aria-label={`Remove filter: ${label}`} onClick={onClear}><X size={11} /></button>
    </span>
  );
}
