import type { Provider } from "../providers/provider";
import { LANGS, isFullTextEngine, type Lang } from "../providers";
import { EXTRACTION_JSON_SCHEMA, EXTRACT_SYSTEM } from "./aiPrompts";
import { batch, persist, type BatchStatement } from "./db";
import * as graph from "./graph";
import * as people from "./people";
import * as repo from "./repo";
import { segmentSession } from "./segmentation";
import { clusterAndIdentify } from "./speakerId";
import { buildSpeakerDisplay, detectLang, fitTranscript, normName, wordCount } from "./util";
import { captureExtraction } from "./training";
import { generateMinutes } from "./minutes";
import { deriveSessionPriors } from "./priors";
import { buildAttributionHints, scoreProjects, type AttributionHint } from "./projectContext";
import { visualPass } from "./visual";
import { emit, emitDataChanged } from "./events";
import { prioritized } from "./priority";
import { translateSession } from "./translation";

const clamp = (x: any) => Math.max(0, Math.min(1, Number(x) || 0.5));

/** Window event the moment a conversation's notes are saved — before auto-map, minutes, translation and
 *  priors, which follow in the background. `detail`: { sessionId, conversationId }. */
export const NOTES_READY_EVENT = "sutra:notes-ready";

/** A transcript longer than this many words must not come back as blank notes. */
export const EMPTY_NOTES_MIN_WORDS = 40;

/** PURE: the engine's reply has no notes in it (no summary, facts, decisions or action items). */
export function isEmptyNotes(data: any): boolean {
  const has = (v: unknown) => Array.isArray(v) && v.some((x) => (typeof x === "string" ? x.trim() : x));
  return !String(data?.summary ?? "").trim() && !has(data?.facts) && !has(data?.decisions) && !has(data?.action_items);
}

/** `minutesFollow`: the caller will (re)write this conversation's minutes right after, so speaker names
 *  found here don't queue a minutes refresh of their own. */
export async function extractConversation(convId: number, provider: Provider, screenFacts?: string[] | null, opts: { minutesFollow?: boolean } = {}) {
  // Redaction-safe source: redacted turns must not be absorbed into memory summaries/facts, which the
  // MCP read layer exposes via search_memory / list_conversations / get_conversation.memory.
  const detail = await repo.conversationDetailSafe(convId);
  const turns = (detail?.turns ?? []) as any[];
  if (!turns.length) return null;
  // Show the model clean "Speaker N" (not raw cluster ids "c1") for unnamed speakers, preferring the
  // enrolled person_name. We invert this map below to translate the model's returned label back to cN.
  // The meeting-capture owner channel ("me") is always "Me".
  const display = buildSpeakerDisplay(turns);
  const lines = turns.map((t) => `${t.is_me || t.session_speaker_label === "me" ? `${t.person_name || "Me"} (me)` : t.person_name || display.get(t.session_speaker_label) || "Speaker"}: ${t.text}`);
  const transcript = lines.join("\n");
  // A very long meeting is shortened with a visible marker instead of failing with an engine error.
  const fitted = fitTranscript(lines).text;

  // Give the model the conversation's date so it can resolve relative times ("kal 11 baje" -> ISO datetime).
  const convDate = String((detail as any)?.conversation?.started_at ?? "").slice(0, 10);
  // What the screenshots showed that the transcript doesn't say (visual.ts) — saved, so a re-run reuses it.
  const facts = screenFacts ?? (await repo.getMeetingVisual(convId).catch(() => null))?.facts ?? [];
  const screenText = facts.join("\n").toLowerCase();
  const onScreen = facts.length ? `\n\n# On screen during the meeting (from screenshots; use it where it makes the notes more precise)\n${facts.map((f) => `- ${f.replace(/^\[(?:img:\d+|S\d+)\]\s*/i, "")}`).join("\n")}` : "";
  const userContent = (convDate ? `Today's date: ${convDate}.\n\n` : "") + fitted + onScreen;
  const data = await provider.extract(EXTRACTION_JSON_SCHEMA, EXTRACT_SYSTEM, userContent);
  // Blank notes for a real conversation are a failure (so it's retried / shown as failed), not a memory
  // nothing would ever revisit.
  const words = wordCount(turns.map((t) => t.text).join(" "));
  if (isEmptyNotes(data) && words > EMPTY_NOTES_MIN_WORDS) throw new Error(`The AI engine returned empty notes for a ${words}-word conversation.`);
  const entities = (data.entities ?? []) as any[];
  const entTexts = entities.map((e) => `${e.name} (${e.type}): ${e.description ?? ""}`.trim());
  const summary = data.summary ?? "";
  // Never embed the literal "(empty)" (it pollutes semantic search) — fall back to title/first fact.
  const seed = summary.trim() || String(data.title ?? "").trim() || String(data.facts?.[0] ?? "").trim() || "conversation";
  // Embeddings power semantic search; engines that can't embed (local agents) fall back to keywords.
  let vecs: number[][] = [];
  if (provider.canEmbed !== false) {
    try { vecs = await provider.embed([seed, ...entTexts]); } catch (e) { console.warn("embeddings skipped", e); }
  }
  const memVec = vecs[0], entVecs = vecs.slice(1);

  // Auto speaker-name attribution: apply high-confidence names (self-introductions) the extractor
  // inferred, mapping the per-call diarization label -> a person. Low-confidence address cues ("Hey
  // Mark") are intentionally NOT auto-applied — they need user confirmation to avoid mislabeling.
  // Project roster (when this conversation is mapped to a project with local context ON): a voice-linked
  // member is preferred and an extractor-returned name is canonicalized to the roster's exact spelling
  // ("salendra" -> "Salendra"). The HIGH=auto / LOW=suggested rule is unchanged — a LOW-confidence cue is
  // still NOT applied here (its confirm UI is P3).
  let roster: AttributionHint[] = [];
  try {
    const project: any = await repo.projectForConversation(convId);
    if (project && project.context_enabled !== false) roster = buildAttributionHints(project);
  } catch (e) { console.warn("project roster lookup skipped", convId, e); }
  const rosterByName = new Map<string, AttributionHint>();
  for (const h of roster) rosterByName.set(h.name.toLowerCase(), h);

  const sessionId = turns[0]?.session_id;
  // Several names found at once would each queue a minutes refresh: hold them into one (or none, when the
  // caller is about to write the minutes anyway), released once the notes are saved.
  const releaseMinutes = sessionId != null ? people.holdMinutesRegen(sessionId, { skip: !!opts.minutesFollow }) : () => {};
  try {
    if (sessionId != null) {
      // The model sees display labels ("Speaker 1") — translate its returned speaker back to the RAW cN
      // cluster label (the DB key relabelSpeaker is keyed on) via the inverse of the display map. Accept
      // both "Speaker 1" and the bare "1" form; fall through to the raw label if it already is one.
      const rawByDisplay = new Map<string, string>();
      for (const [raw, disp] of display) {
        rawByDisplay.set(disp.toLowerCase(), raw);                       // "speaker 1" -> "c1"
        rawByDisplay.set(disp.replace(/^speaker\s+/i, "").trim(), raw);  // "1" -> "c1"
      }
      for (const sn of (data.speaker_names ?? []) as any[]) {
        let name = String(sn?.name ?? "").trim();
        if (!name || sn?.confidence !== "high") continue;
        // Canonicalize a HIGH-confidence name to the project roster's exact spelling when it matches, and
        // map a roster "Me" member straight to the device owner. (Voice-linked members are preferred upstream
        // by speaker-ID clustering; here the roster only fixes the NAME, never lowers the confidence bar.)
        const hit = rosterByName.get(name.toLowerCase());
        if (hit) name = hit.name;
        const returned = String(sn?.speaker ?? "").trim();
        const stripped = returned.replace(/^speaker\s+/i, "").trim();
        const label = rawByDisplay.get(returned.toLowerCase()) ?? rawByDisplay.get(stripped) ?? stripped;
        if (!label) continue;
        const isMe = /^(me|myself)$/i.test(name) || !!hit?.isMe;
        // A roster name came from the call's display names (whatever participants typed): label this
        // meeting only — no voiceprint learned, never the owner (see relabelSpeaker's untrusted).
        // Trust follows where the name came from, not the model's stated basis: any name the screen
        // showed is untrusted, and a roster match only fixes its spelling, never raises its trust.
        const fromScreen = sn?.basis === "screen_roster" || screenText.includes(name.toLowerCase());
        if (fromScreen && isMe) continue;
        // The owner: their existing person row (named in Settings), never a second person called "Me".
        const ownerId = isMe ? ((await repo.listPeople().catch(() => [])) as any[]).find((p) => p.is_me)?.id : undefined;
        try { await people.relabelSpeaker(sessionId, label, isMe ? (ownerId != null ? { person_id: ownerId } : { name: "Me", is_me: true }) : { name, ...(fromScreen ? { untrusted: true } : {}) }); }
        catch (e) { console.warn("auto speaker-name skipped", label, e); }
      }
    }

    // Entities are found or created first (their ids are needed below); a new one is created already
    // counted for this conversation. Everything else is ONE transaction, so a crash leaves either the old
    // notes or the new ones complete — never a memory without its action items or graph.
    const nameToId: Record<string, number> = {};
    const st: BatchStatement[] = [];
    for (let i = 0; i < entities.length; i++) {
      const e = entities[i];
      const r = await graph.resolveEntity(e.type, e.name, e.description ?? null, entVecs[i] ?? null, convId);
      if (!r.id) continue;
      nameToId[normName(e.name)] = r.id;
      if (!r.created) st.push(...graph.mentionStatements(r.id, convId, r.exact));
    }
    for (const rel of (data.relations ?? []) as any[]) {
      const s = nameToId[normName(rel.src ?? "")], d = nameToId[normName(rel.dst ?? "")];
      // Compact evidence: the conversation plus the few lines that name either end.
      const edge = s && d ? graph.edgeStatement(s, d, String(rel.relation ?? "related_to"), convId, graph.evidenceTurnIds(turns, [rel.src, rel.dst])) : null;
      if (edge) st.push(edge);
    }
    // Scheduled / time-bound events (meetings, deadlines) — replace any prior set for this conversation.
    st.push({ sql: "DELETE FROM events WHERE conversation_id=?", params: [convId] });
    for (const ev of (data.events ?? []) as any[]) {
      if (ev && ev.title) st.push({ sql: "INSERT INTO events(conversation_id,title,when_text,start_ts,kind) VALUES(?,?,?,?,?)", params: [convId, ev.title, ev.when ?? null, ev.datetime ?? null, ev.kind ?? null] });
    }
    // Action items: replaced, but one the user already ticked off (or drafted) keeps that when it's still there.
    st.push(...await repo.actionStatements(convId, (data.action_items ?? []) as any[]));
    // Meeting detection: flag drives the "Meeting" chip + (optional) auto Minutes-of-Meeting generation.
    // A recording made with meeting capture is always a meeting, whatever the model says.
    const isMeeting = !!data.is_meeting || !!(detail as any)?.conversation?.is_meeting;
    st.push({ sql: "UPDATE conversations SET title=?, is_meeting=? WHERE id=?", params: [data.title ?? "Untitled conversation", isMeeting ? 1 : 0, convId] });
    // Notes derived from the old extraction (e.g. a cached Detailed style) are stale now.
    st.push({ sql: "DELETE FROM notes WHERE conversation_id=?", params: [convId] });
    // Last: the memory (what "has notes" means) and the done status, failure bookkeeping cleared.
    st.push(...await repo.memoryStatements({
      conversation_id: convId, title: data.title ?? "Untitled", subtitle: data.subtitle ?? null, summary,
      facts: data.facts ?? [], action_items: data.action_items ?? [], decisions: data.decisions ?? [],
      open_questions: data.open_questions ?? [],
      importance: clamp(data.importance_score), type_tags: data.type_tags ?? [], embed_model: provider.id,
    }, memVec));
    st.push({ sql: "UPDATE conversations SET status='done', fail_reason=NULL, fail_count=0, last_attempt_at=datetime('now') WHERE id=?", params: [convId] });
    await batch(st);
    await persist();

    try {
      await captureExtraction({ conversation_id: convId, lang: detectLang(transcript), model_id: provider.id, transcript, extraction_raw: data });
    } catch (e) { console.warn("training capture skipped", convId, e); }
    const memId = await repo.conversationMemoryId(convId);
    return { conversation_id: convId, memory_id: memId, title: data.title, entities: Object.keys(nameToId).length,
             action_items: (data.action_items ?? []).length, importance: clamp(data.importance_score), is_meeting: isMeeting };
  } finally {
    releaseMinutes();
  }
}

/** Map a freshly-extracted conversation to a project. Runs the PURE scorer over the conversation's
 *  signals (enrolled people present + transcript text) vs every context-enabled project, then:
 *    HIGH + lone clear winner -> set project_id SILENTLY (project_auto=1, so the UI shows an undo).
 *    MEDIUM (or a tie that can't earn HIGH) -> leave UNMAPPED, record a one-tap suggestion.
 *    LOW / none -> leave fully unmapped (today's behavior).
 *  NEVER overwrites a user choice (project_id already set, or project_auto=0 with a project). Best-effort:
 *  swallows every error so it can never fail session processing. */
export async function autoMapConversation(convId: number): Promise<void> {
  try {
    const mapping = await repo.conversationMapping(convId);
    // A user-set mapping (mapped & NOT a prior auto-map) is sacred — never touch it. A prior silent
    // auto-map MAY be refreshed (re-extraction), but a real user choice is left alone.
    if (mapping.project_id != null && !mapping.project_auto) return;
    const projects = await repo.scorableProjects();
    if (!projects.length) return;
    const detail = await repo.conversationDetailSafe(convId);
    const turns = (detail?.turns ?? []) as any[];
    const transcript = turns.map((t) => String(t.text ?? "")).join("\n");
    const presentPersonIds = await repo.conversationPersonIds(convId);
    const scores = scoreProjects({ presentPersonIds, transcript }, projects);
    const top = scores[0];
    if (!top) return;
    if (top.confidence === "high") {
      await repo.setConversationProject(convId, top.projectId, true); // silent; project_auto=1 -> undo
    } else if (top.confidence === "medium") {
      // Don't clobber an existing silent auto-map with a weaker suggestion; only suggest when unmapped.
      if (mapping.project_id == null) await repo.setConversationProjectSuggestion(convId, top.projectId);
    } else if (mapping.project_id != null && mapping.project_auto) {
      // A prior auto-map no longer scores high (e.g. project edited) — retract it rather than keep a
      // possibly-wrong silent map. Conservative: prefer UNMAPPED over a confident-wrong map.
      await repo.setConversationProject(convId, null, true);
    }
  } catch (e) { console.warn("auto-map skipped", convId, e); }
}

/** `projectId`: what the user said the meeting was for when they stopped (null = no project); left
 *  undefined, Sutra maps it itself after the notes. */
/** What processing is doing now, for the recording view: window event `sutra:processing` {sessionId, step}. */
export const PROCESS_EVENT = "sutra:processing";
const step = (sessionId: number, text: string | null) => emit(PROCESS_EVENT, { sessionId, step: text });

/** How long the notes wait for the screenshots to be looked at. Past this they're written from the
 *  transcript, and "Look at the screen again" can add what was on screen later. */
export const VISUAL_WAIT_MS = 150_000;
const VISUAL_TOO_SLOW = "Looking at the screenshots took too long, so these notes come from the transcript. Use “Look at the screen again” to add what was on screen.";

/** The screenshot pass, capped at `waitMs`: on time-out it is told to drop its result (so a late answer
 *  can't overwrite what the notes say they used) and the notes go on without it. */
export async function visualPassCapped(cid: number, sessionId: number, provider: Provider, waitMs = VISUAL_WAIT_MS): Promise<string[] | null> {
  const cancel = { cancelled: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((res) => { timer = setTimeout(() => res("late"), waitMs); });
  try {
    const r = await Promise.race([visualPass(cid, sessionId, provider, cancel).catch(() => null), late]);
    if (r !== "late") return r;
    cancel.cancelled = true;
    await repo.setMeetingVisual(cid, { session_id: sessionId, error: VISUAL_TOO_SLOW }).catch(() => {});
    return null;
  } finally { clearTimeout(timer); }
}

const errText = (e: unknown) => String((e as any)?.message ?? e ?? "Unknown error");

/** Write one conversation's notes; a failure is recorded on the conversation (reason, count, when) and
 *  rethrown. Fires NOTES_READY_EVENT + data-changed as soon as the notes are saved. */
async function notesFor(cid: number, sessionId: number | null, provider: Provider, facts: string[] | null, opts: { autoClean?: boolean; minutesFollow?: boolean } = {}) {
  try {
    let r: any = null;
    // "Clean the transcript before the notes": the clean-up writes the notes itself, once, from the
    // cleaned text; if it fails the notes come from the raw transcript as usual.
    if (opts.autoClean && sessionId != null) {
      step(sessionId, "Cleaning the transcript");
      const { cleanConversation } = await import("./refinement");
      const c = await cleanConversation(cid, provider, { minutesFollow: opts.minutesFollow });
      r = c.ok ? c.extracted ?? null : null;
    }
    if (!r) { if (sessionId != null) step(sessionId, "Writing the notes"); r = await extractConversation(cid, provider, facts, { minutesFollow: opts.minutesFollow }); }
    if (r) {
      emit(NOTES_READY_EVENT, { sessionId, conversationId: cid });
      emitDataChanged();
    }
    return r;
  } catch (e) {
    await repo.recordConversationFailure(cid, errText(e)).catch(() => {});
    emitDataChanged();
    throw e;
  }
}

/** `recovery`: launch-time recovery — conversations that already failed 3 times, or failed under an hour
 *  ago, are left for a manual retry, and every call is a background job. */
export async function processSession(sessionId: number, provider: Provider, projectId?: number | null, opts: { recovery?: boolean } = {}) {
  // Notes right after a recording: someone is waiting. Recovery and everything after the notes: background.
  const notesEngine = prioritized(provider, opts.recovery ? "background" : "interactive");
  const background = prioritized(provider, "background");
  // The mic hearing the call (speakers) duplicates every remote line as "Me"; drop those copies first.
  step(sessionId, "Sorting out who said what");
  await repo.dropMicBleed(sessionId).catch((e) => console.warn("mic bleed check skipped", e));
  // Speaker-ID first (hybrid only; no-ops on-device): cluster turns by voiceprint into stable per-session
  // speakers and auto-tag enrolled people, so segmentation/extraction/display see corrected speakers.
  const speakers = await clusterAndIdentify(sessionId);
  // Idempotent: segmentSession only touches turns with conversation_id IS NULL, so re-running just
  // segments NEW orphan turns (never duplicating assigned ones). We then extract any conversation in
  // this session that still has no memory — covering both fresh and previously-failed conversations.
  const newConvIds = await segmentSession(sessionId);
  const memoryless = await repo.sessionConversationsWithoutMemory(sessionId);
  let toExtract = Array.from(new Set<number>([...newConvIds, ...memoryless]));
  if (opts.recovery) {
    const ok = new Set((await repo.conversationAttempts(toExtract)).filter((c) => repo.autoRetryAllowed(c)).map((c) => c.id));
    toExtract = toExtract.filter((id) => ok.has(id));
  }
  // The project picked before (or during) the recording, when the caller didn't say: it maps the meeting
  // and skips the auto-map guess. Auto (nothing picked) leaves projectId undefined, as before.
  if (projectId === undefined) projectId = await repo.sessionProjectChoice(sessionId).catch(() => undefined);
  // Before the notes, so the project's brief, people and code folders shape them.
  if (projectId !== undefined) for (const cid of newConvIds) await repo.setConversationProject(cid, projectId, false);
  const settings = await repo.getSettings().catch(() => ({} as Record<string, unknown>));
  const fullText = isFullTextEngine(provider);
  const autoClean = fullText && settings.auto_clean === true;
  const autoMinutes = fullText && settings.auto_minutes !== false;
  const extracted: any[] = [];
  let lastError: string | null = null;
  for (const cid of toExtract) {
    // Screenshots of this recording (desktop, when on): the engine looks at them first; what it saw on
    // screen goes into the notes. Best-effort and capped — the notes never wait long on it.
    step(sessionId, "Reading the screenshots");
    const facts = await visualPassCapped(cid, sessionId, notesEngine).catch(() => null);
    try {
      // A meeting's minutes are written below; speaker names found while writing the notes don't need
      // their own minutes refresh then.
      const r = await notesFor(cid, sessionId, notesEngine, facts, { autoClean, minutesFollow: autoMinutes });
      if (r) extracted.push(r);
    } catch (e: any) {
      lastError = errText(e);
      console.error("extraction failed", cid, e);
    }
  }
  // Everything below is background work on notes the user can already read; each step that changes what
  // they see fires the data-changed event. Best-effort — none of it fails processing.
  // Project auto-mapping: score each freshly-extracted conversation against the user's projects and
  // SILENTLY map a lone clear winner (HIGH), suggest a MEDIUM, leave the rest unmapped. Runs BEFORE
  // auto-minutes so a high-confidence map grounds the minutes (right glossary + roster).
  let mapped = false;
  for (const r of extracted) {
    if (r?.conversation_id == null || projectId !== undefined) continue;
    await autoMapConversation(r.conversation_id);
    mapped = true;
  }
  if (mapped) emitDataChanged();
  // Auto Minutes-of-Meeting: for conversations the extractor flagged as meetings, generate minutes
  // unless the user turned auto-generation off (default ON). Cloud or an agent engine (on-device extract isn't tuned
  // for the minutes schema; manual generation stays available everywhere). generateMinutes fires data-changed.
  if (autoMinutes) {
    for (const r of extracted) {
      if (!r?.is_meeting) continue;
      step(sessionId, "Writing the minutes");
      try { await generateMinutes(r.conversation_id, background); }
      catch (e) { console.warn("auto minutes skipped", r.conversation_id, e); }
    }
  }
  // English mode with an engine that doesn't translate per window: translate the transcript now, in a few
  // large batches (fires data-changed itself).
  if (fullText && (LANGS[settings.transcript_lang as Lang] ?? LANGS.english).translate) {
    step(sessionId, "Translating the transcript");
    await translateSession(sessionId, background);
  }
  // "Your Context" derivation: distill this session's freshly-written graph into the user's standing
  // priors. Rule-based, ZERO extra LLM calls, idempotent, non-destructive. Cloud or agent engine (mirrors the
  // auto-minutes gate — on-device extraction doesn't populate the graph the same way) and gated on the
  // context_enabled master toggle (default ON).
  try {
    if (settings.context_enabled !== false && fullText) {
      const p = await deriveSessionPriors(sessionId, background);
      if (p.derived) emitDataChanged();
    }
  } catch (e) { console.warn("derive priors skipped", sessionId, e); }
  return { session_id: sessionId, conversations: toExtract, extracted, failed: toExtract.length - extracted.length, lastError, speakers };
}

/** Recovery pass: reprocess recordings transcribed but never fully turned into memories (app killed
 *  mid-process, proxy unreachable, or a prior build crashed in extraction). Safe on every launch —
 *  only touches incomplete data; idempotent. Backs off: a conversation that failed 3 times, or under an
 *  hour ago, waits for a manual retry (retryAllFailed / reprocessConversation), so a broken engine isn't
 *  hammered on every launch. */
export async function reprocessIncomplete(provider: Provider) {
  let recovered = 0;
  const sessions = await repo.sessionsWithUnsegmentedTurns();
  for (const sid of sessions) {
    try { const r = await processSession(sid, provider, undefined, { recovery: true }); recovered += r.extracted.length; }
    catch (e) { console.warn("reprocess session failed", sid, e); }
  }
  const pending = await repo.conversationAttempts(await repo.conversationsWithoutMemory());
  const background = prioritized(provider, "background");
  for (const c of pending.filter((x) => repo.autoRetryAllowed(x))) {
    try { const r = await notesFor(c.id, await repo.conversationSession(c.id).catch(() => null), background, null); if (r) recovered++; }
    catch (e) { console.warn("reprocess conv failed", c.id, e); }
  }
  return { sessionsScanned: sessions.length, recovered };
}

/** Manual retry of one conversation's notes (always runs). Records a failure and rethrows it. */
export async function retryConversation(cid: number, provider: Provider) {
  return notesFor(cid, await repo.conversationSession(cid).catch(() => null), prioritized(provider, "interactive"), null);
}

/** Manual retry of every conversation whose notes failed (no back-off). */
export async function retryAllFailed(provider: Provider) {
  const ids = (await repo.failedConversations()).map((c) => c.id);
  let recovered = 0, failed = 0;
  let lastError: string | null = null;
  for (const id of ids) {
    try { if (await retryConversation(id, provider)) recovered++; }
    catch (e) { failed++; lastError = errText(e); }
  }
  return { attempted: ids.length, recovered, failed, lastError };
}
