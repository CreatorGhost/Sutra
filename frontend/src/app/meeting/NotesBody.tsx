// The Notes tab, in the same order for every meeting: Overview → Action items → Decisions (and open
// questions) → Topics with timestamps → Minutes. While the notes are being written the same sections
// show as skeletons that fill in when NOTES_READY_EVENT / the data event reloads the meeting.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { Bell, CalendarPlus, Check, ChevronDown, Clock3, Flag, Layers, ListChecks, Loader2, RotateCcw, ScrollText, Sparkles } from "lucide-react";
import { api } from "../../local/sutra";
import type { DetailedNotes } from "../../local/notes";
import type { Minutes as MinutesData } from "../../local/minutes";
import { desktop } from "../../desktop/bridge";
import { EngineLine, engineUseSince } from "../engineUse";
import type { EngineUse } from "../../providers/agentProvider";
import { offsetLabel, parseTs } from "../format";
import { friendlyError } from "../ui";
import { Chip, DotsMenu, Section, Skeleton, Avatar, type MenuItem } from "../ui/kit";
import { MinutesNotes } from "./Minutes";
import { dueLabel, overdue, topicTurns, visibleActions } from "./model";
import "./meeting.css";

// The model sometimes writes "none" as an item; that's an empty list.
export const realItems = (xs?: string[]) => (xs ?? []).filter((x) => !/^\s*(none|n\/a|nil|-+)\.?\s*$/i.test(String(x)));

function Bullets({ items }: { items: string[] }) {
  return <ul className="bullets">{items.map((x, i) => <li key={i}>{x}</li>)}</ul>;
}

/** Notes still being written: the sections they'll fill, as skeletons, and what's happening. */
export function NotesSkeleton({ note }: { note?: ReactNode }) {
  return (
    <div className="notes-writing" aria-busy="true">
      <p className="notes-writing-line" role="status"><Loader2 size={14} className="spin" aria-hidden /> {note ?? "Writing your notes — the transcript is saved."}</p>
      <Section title="Overview"><Skeleton lines={3} widths={[98, 94, 70]} /></Section>
      <Section title="Action items" icon={ListChecks}><Skeleton lines={2} widths={[72, 58]} /></Section>
      <Section title="Decisions" icon={Flag}><Skeleton lines={2} widths={[64, 48]} /></Section>
    </div>
  );
}

interface Action { id?: number; text: string; owner?: string | null; due?: string | null; status?: string | null }

export function NotesBody({ cid, memory, actions, events, minutes, turns, startedAt, title, isMeeting, engine, onTime, toast }: {
  cid: number; memory: any; actions: Action[]; events: any[]; minutes: MinutesData | null; turns: any[]; startedAt: string | null;
  title: string; isMeeting: boolean; engine: EngineUse | null; onTime: (sec: number) => void; toast: (m: string) => void;
}) {
  const decisions = realItems(memory?.decisions);
  const questions = realItems(memory?.open_questions);
  return (
    <div className="notes">
      <Section title="Overview" className="notes-overview">
        {memory?.summary ? <p className="notes-lead">{memory.summary}</p> : <p className="muted">No summary for this meeting.</p>}
        <EngineLine use={engine} verb="Written" />
      </Section>
      <ActionItems actions={actions} events={events} toast={toast} />
      <Section title="Decisions" icon={Flag} count={decisions.length || null}>
        {decisions.length ? <Bullets items={decisions} /> : <p className="notes-none">No decisions recorded.</p>}
        {questions.length > 0 && (
          <div className="notes-sub">
            <h3>Still open</h3>
            <Bullets items={questions} />
          </div>
        )}
      </Section>
      <Topics cid={cid} turns={turns} startedAt={startedAt} onTime={onTime} />
      <MinutesSection cid={cid} minutes={minutes} title={title} isMeeting={isMeeting} toast={toast} />
    </div>
  );
}

/** Action items: a checkbox per row, the owner and due date as chips, "only open" and a "…" menu for
 *  sending them to Reminders / Calendar (macOS). */
function ActionItems({ actions, events, toast }: { actions: Action[]; events: any[]; toast: (m: string) => void }) {
  const nav = useNavigate();
  const [local, setLocal] = useState(actions);
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => setLocal(actions), [actions]);
  const toggle = async (a: Action) => {
    if (a.id == null) return;
    const status = a.status === "done" ? "open" : "done";
    setLocal((xs) => xs.map((x) => (x.id === a.id ? { ...x, status } : x)));
    // Not saved: put the tick back, so the list never shows what isn't stored.
    try { await api.updateAction(a.id, status); }
    catch (e) { console.warn("[sutra] action item not saved", e); setLocal((xs) => xs.map((x) => (x.id === a.id ? { ...x, status: a.status } : x))); toast("Couldn't save that — try again"); }
  };
  const open = local.filter((a) => a.status !== "done");
  const dated = events.filter((e) => e.start_ts);
  const apple = desktop?.platform === "darwin" ? desktop.apple : undefined;
  const send = async (kind: "reminders" | "calendar") => {
    if (!apple) return;
    setBusy(true);
    try {
      const items = kind === "reminders"
        ? open.map((a) => ({ title: a.text, notes: a.owner ? `Owner: ${a.owner}` : "", at: a.due ?? null }))
        : dated.map((e) => ({ title: e.title, notes: e.when_text ?? "", at: e.start_ts }));
      const n = await apple.add(kind, items);
      toast(kind === "reminders" ? `Added ${n} to Reminders` : `Added ${n} to Calendar`);
    } catch (e) { toast(friendlyError(e)); }
    finally { setBusy(false); }
  };
  const menu: MenuItem[] = [
    ...(apple && open.length ? [{ label: `Add ${open.length} to Reminders`, icon: <Bell size={14} />, disabled: busy, onSelect: () => void send("reminders") }] : []),
    ...(apple && dated.length ? [{ label: `Add ${dated.length} event${dated.length === 1 ? "" : "s"} to Calendar`, icon: <CalendarPlus size={14} />, disabled: busy, onSelect: () => void send("calendar") }] : []),
    { label: "All open action items", icon: <ListChecks size={14} />, onSelect: () => nav("/") },
  ];
  const shown = visibleActions(local, onlyOpen);
  return (
    <Section title="Action items" icon={ListChecks} count={local.length ? `${open.length} open of ${local.length}` : null}
      aside={local.length > 0 && <>
        <Chip onClick={() => setOnlyOpen((v) => !v)} active={onlyOpen} title="Show only the open ones">Only open</Chip>
        <DotsMenu label="Action item options" items={menu} />
      </>}>
      {!local.length ? <p className="notes-none">No action items came out of this meeting.</p>
        : !shown.length ? <p className="notes-none">All done.</p>
        : (
          <div className="actions-list" role="list" aria-label={`${open.length} of ${local.length} open`}>
            {shown.map((a, i) => {
              const done = a.status === "done";
              const due = dueLabel(a.due);
              return (
                <div key={a.id ?? i} role="listitem" className={`action-row${done ? " done" : ""}`}>
                  <button type="button" className={`check${done ? " on" : ""}`} onClick={() => void toggle(a)} disabled={a.id == null}
                    role="checkbox" aria-checked={done} aria-label={`${done ? "Reopen" : "Done"}: ${a.text}`}>
                    {done && <Check size={12} strokeWidth={3} />}
                  </button>
                  <span className="action-text">{a.text}</span>
                  <span className="action-meta">
                    {a.owner && <span className="kchip owner-chip"><Avatar name={a.owner} size={16} />{a.owner}</span>}
                    {due && <Chip icon={Clock3} tone={!done && overdue(a.due) ? "rec" : undefined} title={a.due ?? undefined}>{due}</Chip>}
                  </span>
                </div>
              );
            })}
          </div>
        )}
    </Section>
  );
}

/** Topics with where they came up. Read from notes already written; writing them is one click (it asks
 *  the AI engine), so opening a meeting never starts a request by itself. */
function Topics({ cid, turns, startedAt, onTime }: { cid: number; turns: any[]; startedAt: string | null; onTime: (sec: number) => void }) {
  const [notes, setNotes] = useState<DetailedNotes | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [engine, setEngine] = useState<EngineUse | null>(null);
  useEffect(() => {
    let alive = true;
    setNotes(undefined); setErr(null);
    api.cachedDetailedNotes(cid).then((n) => { if (alive) setNotes(n); }).catch(() => { if (alive) setNotes(null); });
    return () => { alive = false; };
  }, [cid]);
  const write = useCallback(async (force: boolean) => {
    setBusy(true); setErr(null);
    const before = Date.now();
    try { setNotes(await api.detailedNotes(cid, force)); setEngine(engineUseSince(before)); }
    catch (e) { setErr(friendlyError(e)); }
    finally { setBusy(false); }
  }, [cid]);
  const at = useMemo(() => (notes?.topics?.length ? topicTurns(notes.topics, turns) : []), [notes, turns]);
  const t0 = parseTs(startedAt)?.getTime();

  const timeOf = (i: number) => {
    const t = at[i] >= 0 ? turns[at[i]] : null;
    const abs = parseTs(t?.abs_start)?.getTime();
    if (t == null || abs == null || t0 == null) return null;
    return { label: offsetLabel(startedAt, t.abs_start), sec: Math.max(0, Math.floor((abs - t0) / 1000)) };
  };

  return (
    <Section title="Topics" icon={Layers} count={notes?.topics?.length || null}
      aside={notes?.topics?.length ? <button type="button" className="link-btn quiet sm-link" onClick={() => void write(true)} disabled={busy}>
        {busy ? <Loader2 size={13} className="spin" /> : <RotateCcw size={13} />} Rewrite</button> : null}>
      {notes === undefined ? <Skeleton lines={2} widths={[60, 44]} />
        : busy && !notes ? <><p className="notes-writing-line"><Loader2 size={14} className="spin" aria-hidden /> Breaking the meeting into topics…</p><Skeleton lines={4} /></>
        : notes?.topics?.length ? (
          <>
            {!!notes.omitted_lines && <p className="notes-none">This meeting is very long: {notes.omitted_lines} lines from the middle didn't fit, so topics may miss part of it.</p>}
            <ol className="topics">
              {notes.topics.map((t, i) => {
                const time = timeOf(i);
                return (
                  <li key={i} className="topic">
                    <div className="topic-head">
                      <span className="topic-title">{t.heading}</span>
                      {time && <button type="button" className="cite topic-time" onClick={() => onTime(time.sec)} title="Jump to this moment in the transcript">{time.label}</button>}
                    </div>
                    {realItems(t.points).length > 0 && <Bullets items={realItems(t.points)} />}
                  </li>
                );
              })}
            </ol>
            <EngineLine use={engine} verb="Written" />
          </>
        ) : (
          <div className="notes-offer">
            <span className="grow muted">{err ?? "Break this meeting into topics, each with the moment it came up."}</span>
            <button type="button" className="btn sm" onClick={() => void write(false)} disabled={busy || !turns.length}>
              {busy ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />} {err ? "Try again" : "Write topics"}
            </button>
          </div>
        )}
    </Section>
  );
}

/** Formal minutes, folded: they repeat the notes in a shareable shape. */
function MinutesSection({ cid, minutes, title, isMeeting, toast }: { cid: number; minutes: MinutesData | null; title: string; isMeeting: boolean; toast: (m: string) => void }) {
  const has = !!minutes && Object.keys(minutes).some((k) => k !== "generated_at");
  const [open, setOpen] = useState(false);
  return (
    <Section title="Minutes" icon={ScrollText}
      aside={has && <button type="button" className="link-btn quiet sm-link" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? "Hide" : "Show"} <ChevronDown size={13} className={open ? "rot" : ""} /></button>}>
      {has && !open ? <p className="notes-none">Formal minutes — attendees, agenda, decisions, owners — ready to share.</p>
        : <div className="minutes-body"><MinutesNotes cid={cid} minutes={minutes as any} meetingTitle={title} isMeeting={isMeeting} toast={toast} /></div>}
    </Section>
  );
}
