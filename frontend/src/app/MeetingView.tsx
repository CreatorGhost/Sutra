import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, AudioLines, Camera, Copy, FileText, Hash, Loader2, Pin, PinOff, RotateCcw, ScrollText, Share, Sparkles, Tag as TagIcon, Trash2, Users, Wand2, X } from "lucide-react";
import { api } from "../local/sutra";
import { minutesToMarkdown } from "../local/minutes";
import { toSlack } from "../local/notes";
import { speakerName } from "../local/speakers";
import { notifyDataChanged, useDataVersion } from "./events";
import { duration, longDate, offsetLabel, parseTs } from "./format";
import { AppIcon, Popover, friendlyError, useAppIcon, useToast } from "./ui";
import { ProjectChip, useProjects } from "./meeting/ProjectChip";
import { projectName } from "./projects/model";
import { Additions, pathOpener, useMeetingChat } from "./meeting/MeetingChat";
import { OnScreen, RecordingBanner, ShotViewer, shotOffset, shotTime, useMeetingVisual } from "./meeting/MeetingMedia";
import { CiteContext, type Cites } from "./Markdown";
import type { MeetingImage } from "../local/repo";
import { NOTES_READY_EVENT } from "../local/extraction";
import type { PendingPart } from "../capture/pendingAudio";
import { GapMarker, PendingAudioBar, gapReason, usePendingAudio } from "./PendingAudio";
import { interleave } from "./gaps";
import { rememberNotesEngine, useNotesEngine } from "./engineUse";
import { failReason } from "./FailedNotes";
import { plainMessage, sentence } from "./messages";
import { useIncremental } from "./windowing";
import { Avatar, DotsMenu, Sheet, Skeleton, Tabs, type MenuItem } from "./ui/kit";
import { useMedia } from "./settings/kit";
import { pinnedIds, togglePin } from "./library/model";
import { AskPanel } from "./meeting/AskPanel";
import { NotesBody, NotesSkeleton } from "./meeting/NotesBody";
import { PartsChip, PeopleChips, SpeakerBar } from "./meeting/MeetingHeader";
import { partsSummary, speakerKey, speakerStats, type SpeakerStat } from "./meeting/model";
import "./features.css";

const RAIL_KEY = "sutra.askRailWidth";
const RAIL_W = 360;
import { LiveQuestionsSection } from "./live/LiveQuestionsSection";

/** Notes that haven't appeared after this long get a message and a Retry instead of an endless spinner. */
export const NOTES_WAIT_MS = 4 * 60_000;
/** While waiting, look again this often in case an event was missed (notes written elsewhere). */
const NOTES_RECHECK_MS = 15_000;

type Detail = NonNullable<Awaited<ReturnType<typeof api.conversation>>>;

/** The transcript's speakers (for "same person as…") and the speaker filter, without threading them
 *  through every memoised row's props. */
const SpeakersContext = createContext<{ stats: SpeakerStat[]; filter: string | null }>({ stats: [], filter: null });

export function MeetingView() {
  const { id } = useParams();
  const cid = Number(id);
  const nav = useNavigate();
  const version = useDataVersion();
  const [detail, setDetail] = useState<Detail | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"notes" | "transcript">("notes");
  const [toast, showToast] = useToast();
  // Citations: the screenshot open full size, and the transcript moment to scroll to ({ n } re-fires the same time).
  const [shot, setShot] = useState<MeetingImage | null>(null);
  const [focus, setFocus] = useState<{ sec: number; n: number } | null>(null);
  // Ask: the right rail on a wide window, a bottom sheet otherwise.
  const wide = useMedia("(min-width: 1180px)");
  const [askOpen, setAskOpen] = useState(false);
  // The rail: drag its edge to resize (remembered), or expand the chat over the whole page.
  const [railW, setRailW] = useState(() => { try { return Number(localStorage.getItem(RAIL_KEY)) || RAIL_W; } catch { return RAIL_W; } });
  const [askFull, setAskFull] = useState(false);
  const layoutRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { try { localStorage.setItem(RAIL_KEY, String(railW)); } catch { /* no storage: just this session */ } }, [railW]);
  const clampRail = (w: number) => Math.round(Math.min(Math.max(w, 300), (layoutRef.current?.clientWidth ?? 1200) - 360));
  const dragRail = (e: React.PointerEvent) => {
    e.preventDefault();
    const right = layoutRef.current?.getBoundingClientRect().right ?? window.innerWidth;
    const move = (ev: PointerEvent) => setRailW(clampRail(right - ev.clientX));
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); document.body.classList.remove("rail-resizing"); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    document.body.classList.add("rail-resizing");
  };
  const [speakerFilter, setSpeakerFilter] = useState<string | null>(null);
  const [pinned, setPinned] = useState<number[]>([]);
  const projects = useProjects(version);
  const chat = useMeetingChat(cid);
  const visual = useMeetingVisual(cid, version);
  const projectId: number | null = (detail as any)?.conversation?.project_id ?? null;
  const [folders, setFolders] = useState<string[]>([]);
  useEffect(() => {
    if (projectId == null) { setFolders([]); return; }
    void api.getProject(projectId).then((p: any) => setFolders(p?.code_access === false ? [] : p?.folders ?? [])).catch(() => setFolders([]));
  }, [projectId, version]);
  useEffect(() => { void api.getSettings().then((s) => setPinned(pinnedIds(s))).catch(() => {}); }, [version]);

  const load = useCallback(async () => {
    try { setDetail(await api.conversation(cid)); setError(null); }
    catch (e) { setError(friendlyError(e)); setDetail(null); }
  }, [cid]);

  useEffect(() => { setDetail(undefined); setTab("notes"); setShot(null); setFocus(null); setAskOpen(false); setSpeakerFilter(null); }, [cid]);
  useEffect(() => { void load(); }, [load, version]);

  // While notes are still being written: reload when they're ready (NOTES_READY_EVENT; any other change
  // arrives as the data event above), look again now and then in case an event was missed, and after
  // NOTES_WAIT_MS stop waiting and say so, with Retry.
  const pending = !!detail && !detail.memory && (detail.conversation as any).status !== "failed";
  const [waitedOut, setWaitedOut] = useState(false);
  useEffect(() => {
    setWaitedOut(false);
    if (!pending) return;
    const onReady = (e: Event) => { if ((e as CustomEvent<{ conversationId?: number }>).detail?.conversationId === cid) void load(); };
    window.addEventListener(NOTES_READY_EVENT, onReady);
    const recheck = setInterval(() => void load(), NOTES_RECHECK_MS);
    const giveUp = setTimeout(() => { clearInterval(recheck); setWaitedOut(true); }, NOTES_WAIT_MS);
    return () => { window.removeEventListener(NOTES_READY_EVENT, onReady); clearInterval(recheck); clearTimeout(giveUp); };
  }, [pending, load, cid]);
  // Audio of this meeting still waiting to be transcribed (desktop): gaps in the transcript + Retry.
  const sessionId: number | null = (detail as any)?.conversation?.session_id ?? null;
  const pendingAudio = usePendingAudio(detail ? sessionId : null);
  const notesEngine = useNotesEngine(cid);
  const turns = useMemo(() => (detail?.turns ?? []) as any[], [detail]);
  const stats = useMemo(() => speakerStats(turns), [turns]);
  const parts = useMemo(() => partsSummary(turns.map((t) => t.window_index), pendingAudio.parts ?? []), [turns, pendingAudio.parts]);
  const speakers = useMemo(() => ({ stats, filter: speakerFilter }), [stats, speakerFilter]);

  if (detail === undefined) return <PaneSkeleton />;
  if (!detail) {
    return (
      <div className="center">
        <div>
          <p className="hero-title">Meeting not found</p>
          <p className="hero-text">{error ?? "It may have been deleted."}</p>
          <button className="btn" onClick={() => nav("/")}>Back to Home</button>
        </div>
      </div>
    );
  }

  const c: any = detail.conversation;
  const m: any = detail.memory;
  const openPath = pathOpener(folders, showToast);
  const title = m?.title || c.title || (pending ? "Writing notes…" : "Untitled meeting");
  const project = projects.find((p) => p.id === c.project_id);
  const minutesMd = minutesToMarkdown(title, detail.minutes as any);
  const isPinned = pinned.includes(cid);

  const copy = async () => {
    try { showToast((await api.copyText(await api.notesMarkdown(cid, "brief"))) ? "Notes copied" : "Couldn't copy"); }
    catch (e) { showToast(`Couldn't copy — ${plainMessage(e)}`); }
  };
  const copySlack = async () => {
    try { showToast((await api.copyText(toSlack(await api.notesMarkdown(cid, "brief")))) ? "Copied for Slack" : "Couldn't copy"); }
    catch (e) { showToast(`Couldn't copy — ${plainMessage(e)}`); }
  };
  const copyMinutes = async () => showToast(minutesMd && (await api.copyText(minutesMd)) ? "Minutes copied" : "Couldn't copy");
  const exportMd = async () => {
    try {
      const md = await api.notesMarkdown(cid, "brief", true);
      const safe = String(title).replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "meeting";
      await api.exportText(`${safe}.md`, md);
    } catch (e) { showToast(`Couldn't export — ${plainMessage(e)}`); }
  };
  const pin = async () => {
    try {
      const next = togglePin(pinnedIds(await api.getSettings()), cid);
      await api.putSettings({ pinned_meetings: next });
      setPinned(next);
      notifyDataChanged();
      showToast(next.includes(cid) ? "Pinned to the sidebar" : "Unpinned");
    } catch (e) { showToast(`Couldn't pin it — ${plainMessage(e)}`); }
  };
  const images = visual.v?.images ?? [];
  const startedAt: string | null = c.started_at ?? null;
  const openTime = (sec: number) => { setShot(null); setTab("transcript"); setSpeakerFilter(null); setFocus((f) => ({ sec, n: (f?.n ?? 0) + 1 })); };
  const cites: Cites = {
    image: (id) => { const img = images.find((i) => i.id === id); return img ? { time: shotTime(img, startedAt), caption: img.caption } : null; },
    openImage: (id) => setShot(images.find((i) => i.id === id) ?? null),
    openTime,
  };
  const remove = async () => {
    if (!window.confirm(`Delete “${title}”? This removes its notes and transcript.`)) return;
    try { await api.deleteConversation(cid); }
    catch (e) { showToast(`Couldn't delete it — ${plainMessage(e)}`); return; }
    notifyDataChanged();
    nav("/");
  };
  const menu: MenuItem[] = [
    { label: "Copy for Slack", icon: <Hash size={14} />, onSelect: () => void copySlack() },
    ...(minutesMd ? [{ label: "Copy minutes", icon: <ScrollText size={14} />, onSelect: () => void copyMinutes() }] : []),
    { label: "Export as Markdown", icon: <Share size={14} />, onSelect: () => void exportMd() },
    { label: isPinned ? "Unpin from sidebar" : "Pin to sidebar", icon: isPinned ? <PinOff size={14} /> : <Pin size={14} />, onSelect: () => void pin() },
    { label: "Delete meeting", icon: <Trash2 size={14} />, danger: true, onSelect: () => void remove() },
  ];
  const people = ((detail as any).participants ?? []) as { id: number; canonical_name: string; is_me?: number }[];
  const failed = c.status === "failed" && !m;
  const ask = <AskPanel cid={cid} chat={chat} onPath={openPath} toast={showToast} autoFocus={!wide && askOpen} heading={wide}
    full={askFull} onToggleFull={wide ? () => setAskFull((f) => !f) : undefined} />;

  return (
    <>
      <div className="pane-top drag">
        <button className="icon-btn ghost sm back-btn" onClick={() => nav("/")} aria-label="Back"><ArrowLeft size={18} /></button>
        <span className="crumb">{project?.name || "Meetings"}<span className="faint"> / </span><span className="crumb-cur">{title}</span></span>
        <div className="spacer" />
        <div className="top-actions">
          <button className="icon-btn ghost sm" onClick={() => void copy()} aria-label="Copy notes" title="Copy notes"><Copy size={15} /></button>
          <DotsMenu label="More actions" items={menu} />
        </div>
      </div>
      <div ref={layoutRef} className={`meeting-layout${wide ? " with-rail" : ""}${wide && askFull ? " ask-full" : ""}`}>
        <div className="scroll meeting-main">
          <article className="doc meeting-doc">
            <header className="meeting-head">
              <div className="ph-eyebrow m-when">
                {[longDate(c.started_at ?? c.created_at), duration(c.started_at, c.ended_at)].filter(Boolean).join(" · ")}
                {c.source_app && <> · <SourceApp name={c.source_app} /></>}
                {c.is_meeting && <span title="Sutra detected a meeting"> · Meeting</span>}
                {isPinned && <span> · <Pin size={11} style={{ verticalAlign: -1 }} aria-hidden /> Pinned</span>}
              </div>
              <EditableTitle key={cid} value={title} disabled={!m} onSave={async (t) => {
                try { await api.setTitle(cid, t); notifyDataChanged(); } catch (e) { showToast(`Couldn't rename it — ${plainMessage(e)}`); }
              }} />
              {(m?.subtitle || m?.summary) && <p className="m-sub">{m.subtitle || firstSentence(m.summary)}</p>}
              <div className="meta">
                <ProjectChip cid={cid} conversation={c} projects={projects} onError={showToast} />
                <PeopleChips people={people} />
                <TagEditor cid={cid} tags={c.tags ?? []} onError={showToast} />
                {parts && sessionId != null && <PartsChip summary={parts} sessionId={sessionId} onOpen={() => setTab("transcript")} />}
              </div>
            </header>

            {!pending && <RecordingBanner cid={cid} v={visual.v} startedAt={c.started_at ?? null} onChanged={() => { void visual.reload(); void load(); }} toast={showToast} />}

            <Tabs label="Meeting" value={tab} onChange={setTab} items={[
              { id: "notes", label: "Notes", icon: FileText },
              { id: "transcript", label: "Transcript", icon: AudioLines, count: turns.length || null },
            ]} />

            <CiteContext.Provider value={cites}>
            {tab === "notes" ? (
              <>
                {pending ? (waitedOut ? <Failed cid={cid} onDone={load} slow /> : <NotesSkeleton />)
                  : failed ? <Failed cid={cid} onDone={load} reason={failReason(c)} tries={c.fail_count} />
                  : <NotesBody cid={cid} memory={m} actions={detail.actions as any[]} events={(detail as any).events ?? []} minutes={detail.minutes as any}
                      turns={turns} startedAt={startedAt} title={title} isMeeting={!!c.is_meeting} engine={notesEngine} onTime={openTime} toast={showToast} />}
                {!pending && <OnScreen cid={cid} images={images} startedAt={startedAt} onChanged={() => void visual.reload()} onOpen={setShot} />}
                {!pending && <LiveQuestionsSection conversationId={cid} startedAt={startedAt} />}
                {!pending && <Additions chat={chat} onPath={openPath} onOpenChat={() => (wide ? document.querySelector<HTMLTextAreaElement>(".meeting-rail textarea")?.focus() : setAskOpen(true))} />}
              </>
            ) : (
              <SpeakersContext.Provider value={speakers}>
                <TranscriptTools cid={cid} conversation={c} glossaryFrom={projects.find((p) => p.id === c.project_id && p.context_enabled !== false && p.terms?.length)} toast={showToast} />
                {sessionId != null && <PendingAudioBar sessionId={sessionId} parts={pendingAudio.parts ?? []} />}
                {stats.length > 1 && <SpeakerBar stats={stats} filter={speakerFilter} onFilter={setSpeakerFilter} />}
                <Transcript turns={turns} startedAt={c.started_at} cid={cid} images={images} focus={focus} onShot={setShot} gaps={speakerFilter ? [] : pendingAudio.parts ?? []} toast={showToast} />
              </SpeakersContext.Provider>
            )}
            </CiteContext.Provider>
          </article>
        </div>
        {wide && (
          <aside className="meeting-rail" aria-label="Ask about this meeting" style={askFull ? undefined : { flexBasis: railW }}>
            {!askFull && (
              <div className="rail-grip" role="separator" aria-orientation="vertical" aria-label="Resize the chat" tabIndex={0}
                title="Drag to resize · double-click to reset" onPointerDown={dragRail} onDoubleClick={() => setRailW(RAIL_W)}
                onKeyDown={(e) => { if (e.key === "ArrowLeft") setRailW((w) => clampRail(w + 24)); else if (e.key === "ArrowRight") setRailW((w) => clampRail(w - 24)); }} />
            )}
            {ask}
          </aside>
        )}
      </div>
      {!wide && !askOpen && (
        <button type="button" className="ask-fab" onClick={() => setAskOpen(true)}>
          <Sparkles size={15} aria-hidden /> Ask about this meeting
        </button>
      )}
      {!wide && <Sheet open={askOpen} onClose={() => setAskOpen(false)} title="Ask about this meeting" className="ask-sheet">{ask}</Sheet>}
      {shot && <ShotViewer cid={cid} img={shot} startedAt={startedAt} onClose={() => setShot(null)} onTranscript={openTime} />}
      {toast}
    </>
  );
}

function SourceApp({ name }: { name: string }) {
  const icon = useAppIcon(name);
  return <span className="app-inline">{icon && <AppIcon src={icon} name={name} size={16} className="" />}{name}</span>;
}

function firstSentence(s: string): string {
  const m = String(s ?? "").match(/^.*?[.!?](\s|$)/);
  return (m ? m[0] : s).trim();
}

function PaneSkeleton() {
  return (
    <div className="doc meeting-doc" style={{ paddingTop: 66 }} aria-busy="true">
      <div className="skel" style={{ height: 12, width: "28%", marginBottom: 12 }} />
      <div className="skel" style={{ height: 28, width: "62%", marginBottom: 14 }} />
      <div className="skel" style={{ height: 14, width: "80%", marginBottom: 28 }} />
      <div className="skel" style={{ height: 1, marginBottom: 28 }} />
      <Skeleton lines={4} />
    </div>
  );
}

function EditableTitle({ value, onSave, disabled }: { value: string; onSave: (v: string) => Promise<void>; disabled?: boolean }) {
  const [v, setV] = useState(value);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => setV(value), [value]);
  // Auto-grow so long titles wrap instead of clipping (textarea, since an <input> can't wrap).
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [v]);
  const commit = () => { const t = v.replace(/\s+/g, " ").trim(); if (t && t !== value) void onSave(t); else setV(value); };
  return (
    <textarea
      ref={ref}
      rows={1}
      className="m-title"
      value={v}
      disabled={disabled}
      aria-label="Meeting title"
      onChange={(e) => setV(e.target.value.replace(/\n/g, ""))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLTextAreaElement).blur(); }
        if (e.key === "Escape") { setV(value); (e.target as HTMLTextAreaElement).blur(); }
      }}
    />
  );
}

function TagEditor({ cid, tags, onError }: { cid: number; tags: string[]; onError: (m: string) => void }) {
  const [draft, setDraft] = useState("");
  const save = async (next: string[]) => {
    try { await api.setTags(cid, next); notifyDataChanged(); } catch (e) { onError(`Couldn't save the tags — ${plainMessage(e)}`); }
  };
  const add = () => {
    const t = draft.trim().replace(/^#/, "");
    setDraft("");
    if (t && !tags.some((x) => x.toLowerCase() === t.toLowerCase())) void save([...tags, t]);
  };
  return (
    <span className="tags">
      <TagIcon size={15} />
      {tags.map((t) => (
        <span key={t} className="tag">{t}<button aria-label={`Remove ${t}`} onClick={() => void save(tags.filter((x) => x !== t))}><X size={12} /></button></span>
      ))}
      <input
        className="tag-input"
        value={draft}
        placeholder={tags.length ? "" : "Add a tag…"}
        aria-label="Add a tag"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); } }}
        onBlur={add}
      />
    </span>
  );
}

/** Notes that failed (with why), or that are taking far longer than they should (`slow`): Retry. */
function Failed({ cid, onDone, reason, tries, slow }: { cid: number; onDone: () => void; reason?: string; tries?: number; slow?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const retry = async () => {
    setBusy(true); setErr(null);
    try { await api.reprocessConversation(cid); rememberNotesEngine(cid); notifyDataChanged(); onDone(); }
    catch (e) { setErr(sentence(friendlyError(e))); notifyDataChanged(); }
    finally { setBusy(false); }
  };
  const openEngines = () => window.dispatchEvent(new CustomEvent("sutra:open-settings", { detail: "intelligence" }));
  return (
    <div className={`notice${slow ? "" : " err"}`} role={slow ? "status" : "alert"}>
      <div className="grow">
        <div style={{ fontWeight: 600 }}>{slow ? "Writing the notes is taking much longer than usual" : "Couldn't write notes for this meeting"}</div>
        <div className="muted">
          {err ?? (slow
            ? "The transcript is saved. Your AI engine may be busy or stuck — retry, or check it in Settings → Intelligence."
            : `${reason ?? "The AI engine didn't answer."}${tries && tries > 1 ? ` Tried ${tries} times.` : ""} The transcript is safe.`)}
        </div>
      </div>
      <div className="actions">
        <button className="btn sm" onClick={openEngines}>AI engine settings</button>
        <button className="btn" onClick={retry} disabled={busy}>{busy ? <Loader2 size={14} className="spin" /> : <RotateCcw size={14} />} {busy ? "Writing…" : "Retry"}</button>
      </div>
    </div>
  );
}

/** Raw / Cleaned switch and "Clean up transcript". Cleaning keeps the raw text, uses the project's
 *  glossary (refinement service) and rebuilds the notes, so the whole view refreshes afterwards. */
/** Clean-ups in flight, by meeting: they outlive the tab (switching to Notes and back still shows
 *  "Cleaning…", and a second click joins the running one instead of starting another). */
const cleaning = new Map<number, Promise<{ ok: boolean; reason?: string; error?: string; partial?: boolean }>>();

function TranscriptTools({ cid, conversation: c, glossaryFrom, toast }: { cid: number; conversation: any; glossaryFrom?: any; toast: (m: string) => void }) {
  const [busy, setBusy] = useState<null | "clean" | "raw" | "cleaned">(cleaning.has(cid) ? "clean" : null);
  const [err, setErr] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    const running = cleaning.get(cid);
    if (running) { setBusy("clean"); void running.finally(() => { if (live.current) setBusy(null); }); }
    return () => { live.current = false; };
  }, [cid]);
  const clean = async () => {
    setBusy("clean"); setErr(null);
    let run = cleaning.get(cid);
    if (!run) {
      run = api.cleanConversation(cid).then((r) => {
        if (r.ok) { toast(r.partial ? "Part of the transcript cleaned · notes updated" : "Transcript cleaned · notes updated"); notifyDataChanged(); }
        else if (r.reason === "unchanged") toast("Nothing needed cleaning — the transcript is unchanged");
        return r;
      }).finally(() => cleaning.delete(cid));
      cleaning.set(cid, run);
    }
    try {
      const r = await run;
      if (!r.ok && r.reason !== "unchanged" && live.current) setErr(r.reason === "cloud-only" ? "Clean-up needs an AI engine — connect one in Settings → Intelligence."
        : r.reason === "empty" ? "There's no transcript to clean yet."
        : `Couldn't clean the transcript${r.error ? ` — ${sentence(plainMessage(r.error))}` : "."} Try again.`);
    } catch (e) { if (live.current) setErr(friendlyError(e)); }
    finally { if (live.current) setBusy(null); }
  };
  // Switching re-derives the notes from the chosen text; the flag flips first, so a failed refresh
  // (offline) still shows the text the user picked.
  const show = async (cleaned: boolean) => {
    if (cleaned === !!c.refined) return;
    setBusy(cleaned ? "cleaned" : "raw"); setErr(null);
    try { await api.setConversationRefined(cid, cleaned); }
    catch (e) { console.warn("[sutra] notes not refreshed after switching transcript", e); toast("Switched — notes will refresh once your AI engine is available"); }
    finally { setBusy(null); notifyDataChanged(); }
  };
  return (
    <>
      <div className="tx-tools">
        {c.hasClean && (
          <span className="mini-seg" role="group" aria-label="Transcript text">
            <button aria-pressed={!c.refined} onClick={() => void show(false)} disabled={!!busy}>{busy === "raw" ? <Loader2 size={12} className="spin" /> : null} Raw</button>
            <button aria-pressed={!!c.refined} onClick={() => void show(true)} disabled={!!busy}>{busy === "cleaned" ? <Loader2 size={12} className="spin" /> : null} Cleaned</button>
          </span>
        )}
        <button className="btn" onClick={() => void clean()} disabled={!!busy}>
          {busy === "clean" ? <Loader2 size={14} className="spin" /> : <Wand2 size={14} />}
          {busy === "clean" ? "Cleaning…" : c.hasClean ? "Clean again" : "Clean up transcript"}
        </button>
        <span className="faint grow">
          {busy === "clean" ? "Fixing mishearings and filler, then rewriting the notes — this can take a minute."
            : glossaryFrom ? `Uses the ${projectName(glossaryFrom)} glossary.` : c.hasClean ? "" : "Fixes mishearings and filler. The original is kept."}
        </span>
      </div>
      {err && <div className="notice err"><div className="grow">{err}</div></div>}
    </>
  );
}

function Transcript({ turns, startedAt, cid, images, focus, onShot, gaps, toast }: {
  turns: any[]; startedAt?: string | null; cid: number; images: MeetingImage[]; focus: { sec: number; n: number } | null; onShot: (img: MeetingImage) => void;
  gaps: PendingPart[]; toast: (m: string) => void;
}) {
  const [renamed, setRenamed] = useState(false);
  const { filter } = useContext(SpeakersContext);
  const ref = useRef<HTMLDivElement | null>(null);
  const t0 = parseTs(startedAt)?.getTime() ?? NaN;
  const absMs = useMemo(() => turns.map((t) => parseTs(t.abs_start)?.getTime() ?? null), [turns]);
  const offsets = useMemo(() => absMs.map((a) => (a != null && Number.isFinite(t0) ? Math.max(0, a - t0) : null)), [absMs, t0]);
  // The turn a time falls in: the last one starting at or before it; one second of slack for rounding
  // only when none does (a time just before the first turn).
  const turnAt = (ms: number) => {
    let hit = -1, near = -1;
    offsets.forEach((o, i) => { if (o != null && o <= ms) hit = i; else if (o != null && near < 0 && o <= ms + 1000) near = i; });
    return hit >= 0 ? hit : near;
  };
  const shotsByTurn = useMemo(() => {
    const m = new Map<number, MeetingImage[]>();
    for (const img of images) {
      const o = shotOffset(img, startedAt ?? null);
      const i = o == null ? -1 : Math.max(0, turnAt(o));
      if (o != null && turns.length) m.set(i, [...(m.get(i) ?? []), img]);
    }
    return m;
  }, [images, startedAt, offsets]); // eslint-disable-line react-hooks/exhaustive-deps
  // A long meeting has thousands of lines: render them a few hundred at a time as you scroll.
  const win = useIncremental(turns.length, { initial: 200, step: 200, resetKey: cid });
  // Holes where audio is still waiting to be transcribed (or failed), in time order among the lines.
  const items = useMemo(() => interleave(turns, gaps, (_t, i) => absMs[i], (g) => g.startMs), [turns, gaps, absMs]);
  useEffect(() => {
    if (!focus) return;
    // A cited time is whole seconds (the transcript the AI read is): the first turn in that second, else the one running then.
    const inSecond = offsets.findIndex((o) => o != null && Math.floor(o / 1000) === focus.sec);
    const target = inSecond >= 0 ? inSecond : Math.max(0, turnAt(focus.sec * 1000));
    win.ensure(target);
    // After the rows up to it are rendered.
    const t = setTimeout(() => {
      const el = ref.current?.querySelector<HTMLElement>(`[data-turn="${target}"]`);
      if (!el) return;
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      el.classList.remove("turn-hit"); void el.offsetWidth; el.classList.add("turn-hit");
    }, 30);
    return () => clearTimeout(t);
  }, [focus]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!turns.length && !gaps.length) {
    return <EmptyTranscript />;
  }
  return (
    <>
      {renamed && (
        <div className="notice">
          <div className="grow">Speaker renamed. Refresh the notes so they use the new name?</div>
          <RefreshNotes cid={cid} onDone={() => setRenamed(false)} toast={toast} />
        </div>
      )}
      <div className={`transcript${filter ? " filtered" : ""}`} ref={ref}>
        {items.map((it, k) => {
          if ("gap" in it) {
            const g = it.gap;
            // A gap after rows not rendered yet waits for them.
            const before = items.slice(0, k).reduce((n, x) => ("turn" in x ? x.index + 1 : n), 0);
            if (before > win.limit) return null;
            return <GapMarker key={`gap-${g.id}`} startMs={g.startMs} durationMs={g.durationMs} meetingStartMs={Number.isFinite(t0) ? t0 : null} reason={gapReason(g)} />;
          }
          if (it.index >= win.limit) return null;
          const t = it.turn;
          if (filter && speakerKey(t) !== filter) return null;
          return (
            <TurnRow key={t.id} turn={t} index={it.index} time={offsetLabel(startedAt, t.abs_start)} shots={shotsByTurn.get(it.index)}
              startedAt={startedAt ?? null} onShot={onShot} onRenamed={setRenamedTrue(setRenamed)} />
          );
        })}
        {win.more && <div ref={win.sentinel} className="list-more" aria-hidden />}
      </div>
    </>
  );
}

const renamedSetters = new WeakMap<(v: boolean) => void, () => void>();
/** A stable "renamed" callback per Transcript, so memoised rows don't re-render for it. */
function setRenamedTrue(set: (v: boolean) => void): () => void {
  let f = renamedSetters.get(set);
  if (!f) { f = () => set(true); renamedSetters.set(set, f); }
  return f;
}

/** One transcript line. Memoised: a long transcript re-renders only the rows that changed. */
const TurnRow = memo(function TurnRow({ turn: t, index, time, shots, startedAt, onShot, onRenamed }: {
  turn: any; index: number; time: string; shots?: MeetingImage[]; startedAt: string | null; onShot: (img: MeetingImage) => void; onRenamed: () => void;
}) {
  return (
    <div data-turn={index} className="turn with-avatar">
      <Avatar name={speakerName(t)} colorKey={t.person_id ?? t.session_speaker_label} size={24} me={!!t.is_me || (!t.person_name && t.session_speaker_label === "me")} />
      <div className="turn-head">
        <SpeakerButton turn={t} onRenamed={onRenamed} />
        <span className="turn-time">{time}</span>
        {(shots ?? []).map((img) => (
          <button key={img.id} type="button" className="cite" onClick={() => onShot(img)} title={`Screenshot${img.caption ? `: ${img.caption}` : ""}`}>
            <Camera size={11} />{shotTime(img, startedAt)}
          </button>
        ))}
      </div>
      <div className="turn-text">{t.text}</div>
    </div>
  );
});

function RefreshNotes({ cid, onDone, toast }: { cid: number; onDone: () => void; toast: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <button className="btn" disabled={busy} onClick={async () => {
      setBusy(true);
      try { await api.reprocessConversation(cid); rememberNotesEngine(cid); notifyDataChanged(); onDone(); }
      catch (e) { toast(`Couldn't refresh the notes — ${plainMessage(e)}`); notifyDataChanged(); }
      finally { setBusy(false); }
    }}>{busy ? <Loader2 size={14} className="spin" /> : <RotateCcw size={14} />} Refresh notes</button>
  );
}

/** The speaker's name; its menu renames them for the whole meeting, says "this is me", or merges them
 *  with another named speaker in this meeting (same person, split by the diarizer). */
function SpeakerButton({ turn, onRenamed }: { turn: any; onRenamed: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const { stats } = useContext(SpeakersContext);
  const label = speakerName(turn);
  const mine = speakerKey(turn);
  const others = stats.filter((s) => s.key !== mine && s.personId != null && !s.me);
  const relabel = async (body: Record<string, unknown>) => {
    setErr(null);
    try {
      await api.relabel(turn.session_id, turn.session_speaker_label, body);
      setOpen(false);
      notifyDataChanged();
      onRenamed();
    } catch (e) { setErr(friendlyError(e)); }
  };
  const save = async (body: { name: string; is_me?: boolean }) => {
    if (!body.name.trim()) return;
    // "This is me" maps to the owner's person row (named in Settings) when one exists.
    const me = body.is_me ? ((await api.listPeople()) as any[]).find((p) => p.is_me) : null;
    await relabel(me ? { person_id: me.id } : { name: body.name.trim(), is_me: body.is_me });
  };
  return (
    <Popover open={open} onOpenChange={setOpen} trigger={
      <button className="speaker" onClick={() => { setName(turn.person_name ?? ""); setErr(null); setOpen((o) => !o); }} title="Rename or merge this speaker" aria-haspopup="menu" aria-expanded={open}>
        {label}
      </button>
    }>
      <form onSubmit={(e) => { e.preventDefault(); void save({ name }); }} style={{ padding: 4 }}>
        <input autoFocus value={name} placeholder={`Who is ${label}?`} onChange={(e) => setName(e.target.value)} aria-label="Speaker name" />
      </form>
      <button onClick={() => void save({ name })} disabled={!name.trim()}>Rename everywhere in this meeting</button>
      <button onClick={() => void save({ name: "Me", is_me: true })}>This is me</button>
      {others.length > 0 && <div className="sep" role="separator" />}
      {others.map((s) => (
        <button key={s.key} onClick={() => void relabel({ person_id: s.personId })}>
          <Avatar name={s.name} colorKey={s.personId} size={16} /> Same person as {s.name}
        </button>
      ))}
      {err && <p className="menu-err" role="alert">{err}</p>}
    </Popover>
  );
}

function EmptyTranscript() {
  return (
    <div className="kempty compact">
      <span className="kempty-ic" aria-hidden><AudioLines size={16} /></span>
      <div className="kempty-title">No transcript for this meeting</div>
      <div className="kempty-text">Nothing was transcribed — the recording may have been silent or too short.</div>
    </div>
  );
}
