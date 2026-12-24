// People: everyone Sutra has heard (list), and a page per person — the meetings they were in, the open
// actions that involve them, and when they last spoke. Renaming, merging and voices are managed in
// Settings → People; this is where you look someone up.
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, ArrowUpRight, AudioLines, Check, ListChecks, Settings2, Sparkles, Users } from "lucide-react";
import { api } from "../../local/sutra";
import { useDataVersion } from "../events";
import { duration, shortDate } from "../format";
import { friendlyError } from "../ui";
import { MeetingTile } from "../meetingTile";
import { Avatar, Chip, DotsMenu, EmptyState, PageHeader, Section, Skeleton, Tabs } from "../ui/kit";
import { libraryGroups } from "../library/model";
import { dueLabel } from "../meeting/model";
import { actionsFor, lastSpokeLabel, meetingsWith, peopleSummary, uniqueFirstNames, type ActionRow, type PersonRow } from "./model";
import "./people.css";

const openSettings = (section: string) => window.dispatchEvent(new CustomEvent("sutra:open-settings", { detail: section }));

function usePeopleData() {
  const version = useDataVersion();
  const [people, setPeople] = useState<PersonRow[] | null>(null);
  const [rows, setRows] = useState<any[]>([]);
  const [actions, setActions] = useState<ActionRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    Promise.all([api.listPeople(), api.listConversations({ limit: 2000 }), api.actionItems("open")])
      .then(([p, r, a]) => { if (!alive) return; setPeople(p as PersonRow[]); setRows(r as any[]); setActions(a as ActionRow[]); setError(null); })
      .catch((e) => { if (alive) { setPeople([]); setError(friendlyError(e)); } });
    return () => { alive = false; };
  }, [version]);
  return { people, rows, actions, error };
}

export function PeoplePage() {
  const nav = useNavigate();
  const { people, rows, actions, error } = usePeopleData();
  const list = useMemo(() => (people ? peopleSummary(people, rows, actions) : null), [people, rows, actions]);
  const named = list?.filter((x) => !x.person.provisional) ?? [];
  const unnamed = list?.filter((x) => x.person.provisional) ?? [];
  return (
    <>
      <div className="pane-top drag"><button className="icon-btn ghost sm back-btn" onClick={() => nav("/")} aria-label="Back"><ArrowLeft size={18} /></button></div>
      <div className="scroll">
        <div className="doc">
          <PageHeader title="People" meta={list ? <span>{named.length} {named.length === 1 ? "person" : "people"}{unnamed.length ? ` · ${unnamed.length} unnamed speaker${unnamed.length === 1 ? "" : "s"}` : ""}</span> : null}
            actions={<button className="btn sm" onClick={() => openSettings("people")}><Settings2 size={13} /> Manage</button>} />
          {error && <div className="notice err"><div className="grow">{error}</div></div>}
          {list === null ? <Skeleton lines={5} height={40} widths={[100]} />
            : !named.length ? (
              <EmptyState icon={Users} title="No one yet"
                action={<button className="btn primary" onClick={() => openSettings("people")}>Add yourself</button>}>
                Name a speaker in any transcript and Sutra learns their voice. Everyone you meet shows up here, with your meetings and open actions together.
              </EmptyState>
            ) : (
              <div className="klist">
                {named.map((s) => (
                  <button key={s.person.id} className="krow person-row" onClick={() => nav(`/people/${s.person.id}`)}>
                    <Avatar name={s.person.canonical_name} colorKey={s.person.id} size={32} me={!!s.person.is_me} />
                    <span className="grow">
                      <span className="t">{s.person.canonical_name}{s.person.is_me ? <span className="faint"> · you</span> : null}</span>
                      <span className="d">{s.meetings} meeting{s.meetings === 1 ? "" : "s"}{s.openActions ? ` · ${s.openActions} open action${s.openActions === 1 ? "" : "s"}` : ""}</span>
                    </span>
                    <span className="when">{s.lastSeen ? lastSpokeLabel(s.lastSeen) : "—"}</span>
                  </button>
                ))}
              </div>
            )}
          {unnamed.length > 0 && (
            <Section title="Unnamed speakers" count={unnamed.length} className="people-unnamed">
              <p className="notes-none">Open a meeting's transcript and click a speaker's name to say who they are — Sutra remembers the voice next time.</p>
            </Section>
          )}
        </div>
      </div>
    </>
  );
}

export function PersonPage() {
  const nav = useNavigate();
  const { id } = useParams();
  const pid = Number(id);
  const { people, rows, actions, error } = usePeopleData();
  const [tab, setTab] = useState<"overview" | "meetings" | "actions">("overview");
  const [done, setDone] = useState<Set<number>>(new Set());
  useEffect(() => { setTab("overview"); setDone(new Set()); }, [pid]);
  const person = people?.find((p) => p.id === pid) ?? null;
  const meetings = useMemo(() => (person ? meetingsWith(person.id, rows) : []), [person, rows]);
  const open = useMemo(() => {
    if (!person || !people) return [];
    const first = person.canonical_name.toLowerCase().split(/\s+/)[0];
    return actionsFor(person, actions, new Set(meetings.map((m) => m.id)), uniqueFirstNames(people).has(first)).filter((a) => !done.has(a.id));
  }, [person, people, actions, meetings, done]);

  if (people === null) return <div className="doc" style={{ paddingTop: 66 }}><Skeleton lines={4} /></div>;
  if (!person) {
    return (
      <div className="center">
        <EmptyState icon={Users} title="Person not found" action={<button className="btn" onClick={() => nav("/people")}>All people</button>}>
          {error ?? "They may have been deleted or merged with someone else."}
        </EmptyState>
      </div>
    );
  }
  const name = person.canonical_name;
  const first = name.split(/\s+/)[0];
  const last = meetings[0];
  const markDone = async (a: ActionRow) => {
    setDone((s) => new Set(s).add(a.id));
    try { await api.updateAction(a.id, "done"); }
    catch { setDone((s) => { const n = new Set(s); n.delete(a.id); return n; }); }
  };
  const askUrl = `/ask?q=${encodeURIComponent(person.is_me ? "What did I commit to recently?" : `What's the latest with ${name}? What do we owe each other?`)}`;

  const meetingRows = (ms: any[]) => (
    <div className="klist">
      {ms.map((m) => (
        <button key={m.id} className="krow" onClick={() => nav(`/m/${m.id}`)}>
          <MeetingTile m={m} writing={!m.title && m.status !== "failed"} />
          <span className="grow">
            <span className="t">{m.title || "Untitled meeting"}</span>
            <span className="d">{m.subtitle || m.summary || ""}</span>
          </span>
          <span className="when"><span>{shortDate(m.started_at ?? m.created_at)}</span>{duration(m.started_at, m.ended_at) && <span className="faint"> · {duration(m.started_at, m.ended_at)}</span>}</span>
        </button>
      ))}
    </div>
  );
  const actionRows = (as: ActionRow[]) => (
    <div className="klist">
      {as.map((a) => (
        <div key={a.id} className="krow home-todo">
          <button className="check" role="checkbox" aria-checked={false} aria-label={`Done: ${a.text}`} onClick={() => void markDone(a)} />
          <span className="grow home-todo-text">{a.text}</span>
          {a.owner && <span className="kchip owner-chip"><Avatar name={a.owner} size={16} />{a.owner}</span>}
          {a.due && <span className="kchip">{dueLabel(a.due)}</span>}
          {a.source_conversation != null && <button className="icon-btn ghost sm" onClick={() => nav(`/m/${a.source_conversation}`)} aria-label="Open the meeting" title="Open the meeting"><ArrowUpRight size={15} /></button>}
        </div>
      ))}
    </div>
  );

  return (
    <>
      <div className="pane-top drag">
        <button className="icon-btn ghost sm back-btn" onClick={() => nav(-1)} aria-label="Back"><ArrowLeft size={18} /></button>
        <span className="crumb"><button className="crumb-link" onClick={() => nav("/people")}>People</button><span className="faint"> / </span><span className="crumb-cur">{name}</span></span>
      </div>
      <div className="scroll">
        <div className="doc">
          <div className="person-head">
            <Avatar name={name} colorKey={person.id} size={48} me={!!person.is_me} />
            <PageHeader title={name}
              meta={<>
                {person.is_me ? <Chip>You</Chip> : person.has_voiceprint ? <Chip icon={Check}>Recognised by voice</Chip> : null}
                <span>{meetings.length} meeting{meetings.length === 1 ? "" : "s"}</span>
                <span className="sep">Last spoke {lastSpokeLabel(last?.started_at ?? last?.created_at)}</span>
              </>}
              actions={<>
                <button className="btn sm primary" onClick={() => nav(askUrl)}><Sparkles size={13} /> Ask about {person.is_me ? "me" : first}</button>
                <DotsMenu label={`${name} options`} items={[{ label: "Rename, merge or forget voice…", icon: <Settings2 size={14} />, onSelect: () => openSettings("people") }]} />
              </>} />
          </div>
          <Tabs label={`${name}`} value={tab} onChange={setTab} items={[
            { id: "overview", label: "Overview" },
            { id: "meetings", label: "Meetings", count: meetings.length },
            { id: "actions", label: "Actions", count: open.length },
          ]} />
          {tab === "overview" && (
            <>
              <Section title="Open actions" icon={ListChecks} count={open.length || null}
                aside={open.length > 3 ? <button className="link-btn quiet sm-link" onClick={() => setTab("actions")}>All {open.length}</button> : null}>
                {open.length ? actionRows(open.slice(0, 3)) : <p className="notes-none">Nothing open that involves {person.is_me ? "you" : first}.</p>}
              </Section>
              <Section title="Recent meetings" icon={AudioLines} count={meetings.length || null}
                aside={meetings.length > 5 ? <button className="link-btn quiet sm-link" onClick={() => setTab("meetings")}>All {meetings.length}</button> : null}>
                {meetings.length ? meetingRows(meetings.slice(0, 5))
                  : <p className="notes-none">No meetings yet. {person.is_me ? "" : `When ${first} speaks in a recording and you name them, it shows up here.`}</p>}
              </Section>
            </>
          )}
          {tab === "meetings" && (meetings.length
            ? libraryGroups(meetings).map((g) => <Section key={g.label} title={g.label} count={g.items.length}>{meetingRows(g.items)}</Section>)
            : <EmptyState compact icon={AudioLines} title="No meetings yet">Meetings appear when {first} is named as a speaker.</EmptyState>)}
          {tab === "actions" && (open.length ? actionRows(open) : <EmptyState compact icon={ListChecks} title="Nothing open">Action items {person.is_me ? "you own" : `${first} owns or is mentioned in`} show up here.</EmptyState>)}
        </div>
      </div>
    </>
  );
}
