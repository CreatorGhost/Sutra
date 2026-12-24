// Live assist engine: everything that happens with the transcript WHILE a meeting is recorded.
//   • live translation — each window's lines that aren't in the chosen language, one call per window (more
//     windows that land while a call runs are batched into the next one)
//   • "Asked to you" — the local detector (liveAssistDetect.ts) flags a line; ONE AI call decides and writes
//     a grounded answer; coalesced (one in flight, newest wins, ≥ MIN_GAP_MS apart unless the user's name
//     was said); shown only when it is for the user with confidence ≥ 0.6, and saved with the session
//   • chat about the meeting so far
// It never blocks or slows the recording: the recorder hands it lines and forgets them; every failure is
// caught here. An engine that is out of quota, signed out or missing pauses the automatic calls (one quiet
// notice) and they resume after a backoff, or as soon as any AI call succeeds again.
// Pure logic with injected dependencies (provider, clock, timers, retrieval, storage) → unit-tested.
import type { Provider } from "../providers/provider";
import { engineFailure } from "../shared/agentProtocol";
import { fitTranscript } from "./util";
import { speakerName } from "./speakers";
import { isFromOthers, pickCandidate, type Candidate, type LiveTurnLike } from "./liveAssistDetect";
import {
  ASKED_SCHEMA, ASKED_SYSTEM, CHAT_PRESETS, CHAT_SCHEMA, CHAT_SYSTEM, TRANSLATE_SCHEMA,
  alreadyIn, askedUser, chatUser, numbered, parseTranslations, shouldShowAsked, translateSystem, validateAsked,
  type AskedResult, type LiveLang, type MemorySnippet,
} from "./liveAssistPrompts";

/** Asked calls start at least this far apart, unless the user's name was said. */
export const MIN_GAP_MS = 20_000;
/** How much transcript the asked call reads. */
export const ASKED_WINDOW_MS = 3 * 60_000;
/** Retrieval never holds a call back longer than this. */
export const MEMORY_TIMEOUT_MS = 2500;
/** One translate call carries at most this much. */
export const TRANSLATE_MAX_LINES = 40;
export const TRANSLATE_MAX_CHARS = 6000;

// ---- coalescing ------------------------------------------------------------------------------------

type Schedule = (fn: () => void, ms: number) => () => void;
const defaultSchedule: Schedule = (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); };

/**
 * At most one job in flight; while one runs (or while waiting out the minimum gap) a newer offer replaces
 * the waiting one ("newest wins"). An urgent offer (the user's name was said) skips the gap, never the
 * one-in-flight rule. `allowed()` false (engine paused) drops what's waiting.
 */
export class Coalescer<T> {
  private pending: { item: T; urgent: boolean } | null = null;
  private inflight = false;
  private lastStart = -Infinity;
  private cancelTimer: (() => void) | null = null;
  private stopped = false;

  constructor(
    private readonly run: (item: T) => Promise<unknown>,
    private readonly opts: { minGapMs: number; now: () => number; schedule?: Schedule; allowed?: () => boolean },
  ) {}

  get busy(): boolean { return this.inflight; }
  get waiting(): T | null { return this.pending?.item ?? null; }

  offer(item: T, urgent = false): void {
    if (this.stopped) return;
    // Newest wins; an urgent one waiting keeps the newer one urgent (its context still holds the name).
    this.pending = { item, urgent: urgent || !!this.pending?.urgent };
    this.pump();
  }

  stop(): void {
    this.stopped = true;
    this.pending = null;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  private pump(): void {
    if (this.stopped || this.inflight || !this.pending) return;
    if (this.opts.allowed && !this.opts.allowed()) { this.pending = null; return; }
    const wait = this.pending.urgent ? 0 : Math.max(0, this.lastStart + this.opts.minGapMs - this.opts.now());
    if (wait > 0) {
      if (!this.cancelTimer) this.cancelTimer = (this.opts.schedule ?? defaultSchedule)(() => { this.cancelTimer = null; this.pump(); }, wait);
      return;
    }
    this.cancelTimer?.();
    this.cancelTimer = null;
    const p = this.pending;
    this.pending = null;
    this.inflight = true;
    this.lastStart = this.opts.now();
    void Promise.resolve().then(() => this.run(p.item)).catch(() => {}).finally(() => { this.inflight = false; this.pump(); });
  }
}

// ---- engine health ---------------------------------------------------------------------------------

export type PauseReason = "quota" | "missing" | "signed_out";

/** Why a call failed, for the pause decision: an engine that can't answer at all pauses Live assist;
 *  anything else (a slow or odd answer) is transient. */
export function classifyFailure(e: unknown): PauseReason | "transient" {
  const m = String((e as any)?.message ?? e ?? "");
  if (/no ai engine is connected|ai engines run in the sutra desktop app/i.test(m)) return "missing";
  const f = engineFailure(e);
  return f === "quota" || f === "missing" || f === "signed_out" ? f : "transient";
}

export const PAUSE_NOTICE: Record<PauseReason, string> = {
  quota: "Your AI engine is out of quota, so Live assist is paused. It tries again in a few minutes; the recording carries on.",
  signed_out: "Your AI engine is signed out, so Live assist is paused. The recording carries on.",
  missing: "No AI engine is connected, so Live assist is paused. The recording carries on.",
};

/** Pauses the automatic calls after an engine failure: 1, 2, 4, then 5 minutes; any success clears it. */
export class EngineGate {
  private until = 0;
  private failures = 0;
  reason: PauseReason | null = null;
  constructor(private readonly now: () => number) {}
  canCall(): boolean { return this.now() >= this.until; }
  get paused(): boolean { return !!this.reason && !this.canCall(); }
  fail(reason: PauseReason): void {
    this.failures += 1;
    this.reason = reason;
    this.until = this.now() + Math.min(5 * 60_000, 60_000 * 2 ** (this.failures - 1));
  }
  ok(): boolean {
    const was = !!this.reason;
    this.failures = 0; this.until = 0; this.reason = null;
    return was;
  }
}

// ---- state -----------------------------------------------------------------------------------------

export interface AskedCard extends AskedResult {
  /** Row id in live_assist (null when it couldn't be saved). */
  id: number | null;
  key: string;
  /** When the question was said (epoch ms). */
  atMs: number;
  speaker: string;
  /** The line as transcribed. */
  quote: string;
  dismissed: boolean;
  engine: string | null;
}

export interface ChatMsg { id: string; role: "user" | "assistant"; text: string; quote?: string; engine?: string | null; error?: boolean; pending?: boolean }

export interface LiveAssistConfig {
  assist: boolean;
  translateTo: LiveLang | null;
  userName: string | null;
  projectId: number | null;
  projectName: string | null;
}

export interface LiveAssistSnapshot {
  sessionId: number | null;
  active: boolean;
  config: LiveAssistConfig;
  /** Newest first. */
  cards: AskedCard[];
  /** Turn key → translation into config.translateTo (only lines that needed one). */
  translations: Record<string, string>;
  chat: ChatMsg[];
  thinking: { asked: boolean; translate: boolean; chat: boolean };
  paused: { reason: PauseReason; notice: string } | null;
}

export interface LiveAssistDeps {
  provider(): Promise<Provider>;
  now?(): number;
  schedule?: Schedule;
  ownerPersonId?(): Promise<number | null>;
  /** Past-meeting snippets for a question (scoped to the project when one is set). */
  memory?(text: string, projectId: number | null): Promise<MemorySnippet[]>;
  saveQuestion?(c: { session_id: number; at_ms: number; speaker: string | null; question: string; answer: string; points: string[]; sources: AskedResult["sources"]; confidence: number }): Promise<number>;
  /** Write translations into the transcript (only when `persistTranslations(to)` says so). */
  storeTranslations?(rows: { id: number; text: string }[]): Promise<void>;
  persistTranslations?(to: LiveLang): Promise<boolean>;
  /** The engine that answered the last call ("Claude Code"), for "answered by". */
  engineLabel?(): string | null;
}

/** Stable key of a live line (its row id once stored). */
export const turnKey = (t: LiveTurnLike & { window_index?: number; start_ts?: number | null }) =>
  t.id != null ? String(t.id) : `${t.window_index ?? 0}:${t.start_ts ?? 0}:${t.session_speaker_label ?? ""}:${String(t.text ?? "").slice(0, 24)}`;

const tsMs = (s: unknown) => { const v = String(s ?? ""); if (!v) return NaN; return Date.parse(v.includes("T") ? v : v.replace(" ", "T") + "Z"); };
const clockOf = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`; };
const words = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []));
/** PURE: two questions that share most of their words are the same question asked again. */
export function sameQuestion(a: string, b: string): boolean {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return false;
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / Math.min(x.size, y.size) >= 0.6;
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T, schedule: Schedule): Promise<T> {
  return new Promise((resolve) => {
    let done = false;
    const cancel = schedule(() => { if (!done) { done = true; resolve(fallback); } }, ms);
    p.then((v) => { if (!done) { done = true; cancel(); resolve(v); } }, () => { if (!done) { done = true; cancel(); resolve(fallback); } });
  });
}

const EMPTY_CONFIG: LiveAssistConfig = { assist: false, translateTo: null, userName: null, projectId: null, projectName: null };

type LiveTurn = LiveTurnLike & { window_index?: number; start_ts?: number | null };

export class LiveAssistEngine {
  private turns: LiveTurn[] = [];
  private keys = new Set<string>();
  private startedAt = 0;
  private owner: number | null = null;
  private translateQueue = new Map<string, LiveTurn>();
  private translating = false;
  private translated: Partial<Record<LiveLang, Record<string, string>>> = {};
  private asked: Coalescer<Candidate<LiveTurn>>;
  private gate: EngineGate;
  private subs = new Set<() => void>();
  private cardSubs = new Set<(c: AskedCard) => void>();
  private snap: LiveAssistSnapshot;
  private seq = 0;
  private readonly now: () => number;
  private readonly schedule: Schedule;

  constructor(private readonly deps: LiveAssistDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.schedule = deps.schedule ?? defaultSchedule;
    this.gate = new EngineGate(this.now);
    this.asked = this.newCoalescer();
    this.snap = { sessionId: null, active: false, config: { ...EMPTY_CONFIG }, cards: [], translations: {}, chat: [], thinking: { asked: false, translate: false, chat: false }, paused: null };
  }

  private newCoalescer() {
    return new Coalescer<Candidate<LiveTurn>>((c) => this.runAsked(c), { minGapMs: MIN_GAP_MS, now: this.now, schedule: this.schedule, allowed: () => this.gate.canCall() && this.snap.active && this.snap.config.assist });
  }

  // -- store -----------------------------------------------------------------------------------------
  snapshot = (): LiveAssistSnapshot => this.snap;
  subscribe = (fn: () => void): (() => void) => { this.subs.add(fn); return () => { this.subs.delete(fn); }; };
  /** A new "Asked to you" card was shown. */
  onCard(fn: (c: AskedCard) => void): () => void { this.cardSubs.add(fn); return () => { this.cardSubs.delete(fn); }; }
  private set(p: Partial<LiveAssistSnapshot>): void {
    this.snap = { ...this.snap, ...p };
    for (const f of this.subs) { try { f(); } catch { /* a listener's problem */ } }
  }
  private thinking(k: keyof LiveAssistSnapshot["thinking"], on: boolean) { this.set({ thinking: { ...this.snap.thinking, [k]: on } }); }

  // -- lifecycle -------------------------------------------------------------------------------------
  /** A recording started: forget the last one's cards, chat and lines. */
  begin(sessionId: number, startedAtMs = this.now()): void {
    this.asked.stop();
    this.asked = this.newCoalescer();
    this.turns = []; this.keys.clear(); this.translateQueue.clear(); this.translated = {};
    this.startedAt = startedAtMs;
    this.set({ sessionId, active: true, cards: [], translations: {}, chat: [], thinking: { asked: false, translate: false, chat: false }, paused: this.gate.paused && this.gate.reason ? this.snap.paused : null });
    void this.deps.ownerPersonId?.().then((id) => { this.owner = id; }).catch(() => {});
  }

  /** The recording stopped: no more automatic calls (the cards and chat stay until the next one). */
  end(): void {
    this.asked.stop();
    this.translateQueue.clear();
    this.set({ active: false });
  }

  configure(patch: Partial<LiveAssistConfig>): void {
    const before = this.snap.config;
    const config = { ...before, ...patch };
    this.set({ config, translations: config.translateTo ? { ...(this.translated[config.translateTo] ?? {}) } : {} });
    // Translation switched on (or to another language): bring the recent lines along.
    if (this.snap.active && config.translateTo && config.translateTo !== before.translateTo) this.enqueueTranslate(this.turns.slice(-24));
  }

  /** The engine works again (any AI call succeeded, or the user changed engines): resume. */
  engineRecovered(): void {
    if (this.gate.ok() || this.snap.paused) this.set({ paused: null });
  }

  // -- input -----------------------------------------------------------------------------------------
  /** New lines from a transcribed window. Never throws, never waits. */
  addTurns(turns: LiveTurn[]): void {
    try {
      if (!this.snap.active || !turns?.length) return;
      const fresh = turns.filter((t) => { const k = turnKey(t); if (this.keys.has(k)) return false; this.keys.add(k); return String(t.text ?? "").trim(); });
      if (!fresh.length) return;
      this.turns.push(...fresh);
      this.turns.sort((a, b) => (tsMs(a.abs_start) || 0) - (tsMs(b.abs_start) || 0));
      if (this.snap.config.translateTo) this.enqueueTranslate(fresh);
      if (this.snap.config.assist) {
        const c = pickCandidate(fresh, { ownerPersonId: this.owner, userName: this.snap.config.userName });
        if (c) this.asked.offer(c, c.score.nameMentioned);
      }
    } catch (e) { console.warn("[sutra] live assist skipped a window", e); }
  }

  /** Translate these lines now (the line menu's "Translate"), into the chosen language or English. */
  translateNow(turns: LiveTurn[]): void {
    const to = this.snap.config.translateTo ?? "english";
    void this.translateBatch(turns.filter((t) => String(t.text ?? "").trim()), to, true);
  }

  dismiss(key: string): void {
    this.set({ cards: this.snap.cards.map((c) => (c.key === key ? { ...c, dismissed: true } : c)) });
  }

  // -- translation -----------------------------------------------------------------------------------
  private enqueueTranslate(turns: LiveTurn[]): void {
    const to = this.snap.config.translateTo;
    if (!to) return;
    const done = this.translated[to] ?? {};
    for (const t of turns) {
      const k = turnKey(t);
      if (done[k] != null || alreadyIn(String(t.text ?? ""), to)) continue;
      this.translateQueue.set(k, t);
    }
    void this.pumpTranslate();
  }

  private async pumpTranslate(): Promise<void> {
    if (this.translating || !this.translateQueue.size || !this.snap.active) return;
    const to = this.snap.config.translateTo;
    if (!to || !this.gate.canCall()) return;
    const batch: LiveTurn[] = [];
    let chars = 0;
    for (const [k, t] of this.translateQueue) {
      const n = String(t.text ?? "").length + 4;
      if (batch.length && (batch.length >= TRANSLATE_MAX_LINES || chars + n > TRANSLATE_MAX_CHARS)) break;
      batch.push(t); chars += n; this.translateQueue.delete(k);
    }
    this.translating = true;
    try { await this.translateBatch(batch, to, false); }
    finally { this.translating = false; }
    if (this.translateQueue.size) void this.pumpTranslate();
  }

  private async translateBatch(batch: LiveTurn[], to: LiveLang, onDemand: boolean): Promise<void> {
    if (!batch.length) return;
    const texts = batch.map((t) => String(t.text ?? "").trim());
    this.thinking("translate", true);
    try {
      const raw = await this.call((p) => p.extract(TRANSLATE_SCHEMA, translateSystem(to), numbered(texts), { priority: "interactive" }), !onDemand);
      const out = parseTranslations(raw, texts);
      if (!out) return;
      const map = { ...(this.translated[to] ?? {}) };
      const changed: { id: number; text: string }[] = [];
      batch.forEach((t, i) => {
        if (out[i] === texts[i]) return;
        map[turnKey(t)] = out[i];
        if (typeof t.id === "number") changed.push({ id: t.id, text: out[i] });
      });
      this.translated[to] = map;
      if (this.snap.config.translateTo === to) this.set({ translations: { ...map } });
      if (changed.length && this.deps.storeTranslations && (await this.deps.persistTranslations?.(to).catch(() => false))) {
        await this.deps.storeTranslations(changed).catch((e) => console.warn("[sutra] live translations not stored", e));
      }
    } catch { /* paused or transient: the lines stay as spoken (the post-meeting pass still runs) */ }
    finally { this.thinking("translate", false); }
  }

  // -- asked to you ----------------------------------------------------------------------------------
  /** The transcript as the prompts read it: "[12:34] Speaker (me): text", optionally only the last `ms`. */
  transcriptText(ms = Infinity, maxChars = 40_000): string {
    const latest = this.turns.length ? tsMs(this.turns[this.turns.length - 1].abs_start) : NaN;
    const from = Number.isFinite(latest) && Number.isFinite(ms) ? latest - ms : -Infinity;
    const lines = this.turns
      .filter((t) => { const a = tsMs(t.abs_start); return !Number.isFinite(a) || a >= from; })
      .map((t) => {
        const a = tsMs(t.abs_start);
        const at = Number.isFinite(a) && this.startedAt ? `[${clockOf(a - this.startedAt)}] ` : "";
        const me = !isFromOthers(t, this.owner);
        const name = me ? (this.snap.config.userName?.trim() || "Me") : speakerName(t);
        return `${at}${name}${me ? " (me)" : ""}: ${String(t.text ?? "").trim()}`;
      });
    return fitTranscript(lines, maxChars).text;
  }

  private async memoryFor(text: string): Promise<MemorySnippet[]> {
    if (!this.deps.memory) return [];
    return withTimeout(this.deps.memory(text, this.snap.config.projectId).catch(() => []), MEMORY_TIMEOUT_MS, [], this.schedule);
  }

  private async runAsked(c: Candidate<LiveTurn>): Promise<void> {
    const sessionId = this.snap.sessionId;
    if (sessionId == null) return;
    this.thinking("asked", true);
    try {
      const i = this.turns.indexOf(c.turn);
      const before = i > 0 ? String(this.turns[i - 1].text ?? "") : "";
      const memory = await this.memoryFor(`${before} ${c.turn.text ?? ""}`.trim());
      const speaker = speakerName(c.turn);
      const user = askedUser({
        userName: this.snap.config.userName, transcript: this.transcriptText(ASKED_WINDOW_MS, 12_000),
        flagged: String(c.turn.text ?? "").trim(), flaggedSpeaker: speaker, memory, project: this.snap.config.projectName,
      });
      const raw = await this.call((p) => p.extract(ASKED_SCHEMA, ASKED_SYSTEM, user, { priority: "interactive" }), true);
      const r = validateAsked(raw, new Set(memory.map((m) => m.conversationId)));
      if (!shouldShowAsked(r)) return;
      if (this.snap.sessionId !== sessionId) return;
      const atMs = Number.isFinite(tsMs(c.turn.abs_start)) ? tsMs(c.turn.abs_start) : this.now();
      if (this.snap.cards.some((x) => Math.abs(x.atMs - atMs) < 3 * 60_000 && sameQuestion(x.question, r.question))) return;
      const id = this.deps.saveQuestion
        ? await this.deps.saveQuestion({ session_id: sessionId, at_ms: atMs, speaker, question: r.question, answer: r.answer, points: r.points, sources: r.sources, confidence: r.confidence }).catch(() => null)
        : null;
      const card: AskedCard = { ...r, id, key: `q${++this.seq}-${atMs}`, atMs, speaker, quote: String(c.turn.text ?? "").trim(), dismissed: false, engine: this.deps.engineLabel?.() ?? null };
      if (this.snap.sessionId !== sessionId) return;
      this.set({ cards: [card, ...this.snap.cards] });
      for (const f of this.cardSubs) { try { f(card); } catch { /* listener */ } }
    } catch { /* paused or transient: nothing shown */ }
    finally { this.thinking("asked", false); }
  }

  // -- chat --------------------------------------------------------------------------------------------
  /** Ask about the meeting so far (a typed question or a preset chip id). Resolves when answered. */
  async ask(question: string, opts: { preset?: string; quote?: string } = {}): Promise<void> {
    const preset = opts.preset ? CHAT_PRESETS.find((p) => p.id === opts.preset) : undefined;
    const q = (preset?.question ?? question).trim();
    if (!q) return;
    const uid = `c${++this.seq}`, aid = `c${++this.seq}`;
    const shown = preset ? preset.label : question.trim();
    const history: { q: string; a: string }[] = [];
    const msgs = this.snap.chat;
    for (let i = 0; i + 1 < msgs.length; i++) if (msgs[i].role === "user" && msgs[i + 1].role === "assistant" && !msgs[i + 1].error && !msgs[i + 1].pending) history.push({ q: msgs[i].text, a: msgs[i + 1].text });
    this.set({ chat: [...msgs, { id: uid, role: "user", text: shown, quote: opts.quote }, { id: aid, role: "assistant", text: "", pending: true }] });
    this.thinking("chat", true);
    const update = (p: Partial<ChatMsg>) => this.set({ chat: this.snap.chat.map((m) => (m.id === aid ? { ...m, ...p } : m)) });
    // The answer so far while the engine writes it: at most one update per 60 ms (the live view isn't
    // re-rendered for every word; "" — the engine starting over — at once), and only while the message is
    // still pending, so a late piece can never overwrite the final answer or an error.
    let streamed: string | null = null, cancelStream: (() => void) | null = null, done = false;
    const flush = () => {
      cancelStream = null;
      if (streamed == null) return;
      const text = streamed;
      streamed = null;
      this.set({ chat: this.snap.chat.map((m) => (m.id === aid && m.pending ? { ...m, text } : m)) });
    };
    const onDelta = (text: string) => {
      if (done) return;
      streamed = text;
      if (!text) { cancelStream?.(); flush(); return; }
      cancelStream ??= this.schedule(flush, 60);
    };
    const stopStream = () => { done = true; cancelStream?.(); cancelStream = null; streamed = null; };
    try {
      const full = opts.quote ? `${q}\n\nAbout this line: "${opts.quote}"` : q;
      const memory = await this.memoryFor(full);
      const user = chatUser({
        question: full, transcript: this.transcriptText(preset?.minutes ? preset.minutes * 60_000 : Infinity, 40_000), memory, history,
        userName: this.snap.config.userName, project: this.snap.config.projectName,
        translateTo: preset?.translate ? (this.snap.config.translateTo ?? "english") : undefined,
      });
      const raw = await this.call((p) => p.chat(CHAT_SCHEMA, CHAT_SYSTEM, user, { priority: "interactive", onDelta }), false);
      const answer = String((raw as any)?.answer ?? "").trim() || "I couldn't find that in the meeting so far.";
      update({ text: answer, pending: false, engine: this.deps.engineLabel?.() ?? null });
    } catch (e) {
      const why = classifyFailure(e);
      update({ text: why === "transient" ? "That didn't work — try again in a moment." : PAUSE_NOTICE[why].replace(/, so Live assist is paused\./, "."), pending: false, error: true });
    } finally {
      stopStream();
      this.thinking("chat", false);
    }
  }

  // -- the one place that calls the engine -------------------------------------------------------------
  /** `automatic`: a call nobody clicked for — skipped while the engine is paused. */
  private async call<T>(fn: (p: Provider) => Promise<T>, automatic: boolean): Promise<T> {
    if (automatic && !this.gate.canCall()) throw new Error("Live assist is paused.");
    const p = await this.deps.provider();
    try {
      const out = await fn(p);
      if (this.gate.ok() || this.snap.paused) this.set({ paused: null });
      return out;
    } catch (e) {
      const why = classifyFailure(e);
      if (why !== "transient") {
        const first = !this.snap.paused;
        this.gate.fail(why);
        if (first || this.snap.paused?.reason !== why) this.set({ paused: { reason: why, notice: PAUSE_NOTICE[why] } });
      } else console.warn("[sutra] live assist call failed", e);
      throw e;
    }
  }
}
