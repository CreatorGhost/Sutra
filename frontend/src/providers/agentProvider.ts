// Text engine backed by the user's own AI agent CLI (Claude Code, Codex, Cursor, Gemini CLI, Grok, Droid,
// Command Code, OpenCode) through the Electron bridge. Transcripts and notes go to the agent you're signed
// into; nothing goes to the Sutra service. Agents can't produce embeddings or rerank, so search runs on
// keywords with this engine (callers already fall back when embed/rerank throw).
//
// Fallbacks: when an engine fails in a way another engine might not (not installed, signed out, out of
// quota, timed out, an empty or wrong-shaped answer, an agent error) the same job runs on the next one —
// for "Auto", the next ready engine; for an explicit pick, only the other engines ticked in Settings →
// Intelligence (that list is the user's consent to send text there; no list, no fallback). Which engine
// answered, and why the others didn't, is announced with AI_ENGINE_EVENT.
import type { AskScope, ExtractOpts, Provider, RefineOpts, Transcription } from "./provider";
import { AGENTS, agentUsable, engineFailure, fallbackNotice, type AgentId, type AgentPriority, type AgentStatus, type EngineFailure } from "../shared/agentProtocol";
import { desktop } from "../desktop/bridge";
import { answerKey, streamedAnswer } from "../shared/partialJson";

export { OUT_OF_QUOTA } from "../shared/agentProtocol";

export const NO_ENGINE_MESSAGE =
  "No AI engine is connected. Connect an AI engine in Settings → Intelligence (Claude Code, Codex, Cursor, Gemini, Grok, Droid, Command Code, OpenCode or Antigravity), then retry.";

/** Fired on window after every agent answer: which engine wrote it and, after a fallback, why the
 *  others didn't ({@link EngineUse}). */
export const AI_ENGINE_EVENT = "sutra:ai-engine";

export interface EngineUse {
  engine: AgentId;
  /** The engine tried first (the user's pick, or Auto's). */
  requested: AgentId;
  failed: { id: AgentId; why: EngineFailure }[];
  /** "Written with Codex — Claude Code was out of quota"; null when the first engine answered. */
  notice: string | null;
}

const inner = (s: any) => (s && typeof s === "object" && "schema" in s ? s.schema : s);

/** Same 1:1 line discipline as the cloud engine: strip a single echoed "N. " ordinal (never "1.5"). */
const ORDINAL_PREFIX = /^\s*\d{1,3}\.\s+/;
const stripOrdinal = (s: string) => s.replace(ORDINAL_PREFIX, "");
const DEVANAGARI = /[ऀ-ॿ]/;
const LINES_SCHEMA = (key: string) => ({ type: "object", properties: { [key]: { type: "array", items: { type: "string" } } }, required: [key], additionalProperties: false });
const numbered = (texts: string[]) => texts.map((t, i) => `${i + 1}. ${t}`).join("\n");

/** Signed in for sure first, then signed in as far as we can tell; detect order otherwise. */
const bySureness = (list: AgentStatus[]) => [...list.filter((s) => s.signedIn === true), ...list.filter((s) => s.signedIn !== true)];

interface JobOpts { workspace?: string[]; images?: ExtractOpts["images"]; priority: AgentPriority; onDelta?: (textSoFar: string) => void }

export class AgentProvider implements Provider {
  readonly id: string;
  readonly canEmbed = false;
  /** `agent` null = automatic: the first installed, signed-in engine. `modelFor` reads ai_model_<id>. */
  constructor(private readonly agent: AgentId | null, private readonly modelFor: (id: AgentId) => string | null) {
    this.id = `agent:${agent ?? "auto"}`;
  }

  private async engine(): Promise<AgentId> {
    if (!desktop) throw new Error("AI engines run in the Sutra desktop app.");
    if (this.agent) return this.agent;
    const found = await desktop.ai.detect().catch(() => []);
    // Skip an engine that failed a moment ago (main remembers it), unless every one did.
    const pick = bySureness(found.filter(agentUsable))[0] ?? found.find((s) => s.installed && s.signedIn === true) ?? found.find((s) => s.installed && s.signedIn !== false);
    if (!pick) throw new Error(NO_ENGINE_MESSAGE);
    return pick.id;
  }

  /** The engine that answered last (differs from the chosen one after a fallback). */
  lastEngine: AgentId | null = null;
  /** The last answer's engine and fallback story (also sent as AI_ENGINE_EVENT). */
  lastUse: EngineUse | null = null;

  /** The next engine to try after `failed`: Auto takes the next ready one; an explicit pick only the
   *  engines enabled in Settings. Screenshot jobs only go to engines that can see. Re-reads detection:
   *  main re-probes an engine that just failed, so a stale "signed in" isn't trusted twice. */
  private async nextEngine(failed: { id: AgentId }[], images?: ExtractOpts["images"]): Promise<AgentId | null> {
    let allowed: AgentId[] | null = null;
    if (this.agent) {
      allowed = (await desktop!.prefs.get().catch(() => null))?.enabledEngines ?? null;
      if (!allowed?.length) return null;
    }
    const found = await desktop!.ai.detect().catch(() => [] as AgentStatus[]);
    const next = found.filter((st) => !failed.some((f) => f.id === st.id) && agentUsable(st)
      && (!allowed || allowed.includes(st.id)) && (!images?.frames.length || !!AGENTS[st.id]?.vision));
    return bySureness(next)[0]?.id ?? null;
  }

  private async json(schema: object, system: string, user: string, o: JobOpts): Promise<any> {
    const { workspace, images, priority, onDelta } = o;
    // Streaming: the engine's raw reply so far → only the human answer in it (never raw JSON). A schema
    // without a string to show streams nothing; the answer just arrives at the end.
    const key = onDelta ? answerKey(inner(schema)) : null;
    let shown = "";
    const show = (text: string) => {
      if (!onDelta || text === shown) return;
      shown = text;
      try { onDelta(text); } catch { /* the page's problem */ }
    };
    const watch = onDelta && key ? (raw: string) => show(streamedAnswer(raw, key)) : undefined;
    const run = async (id: AgentId) => {
      const req = { system, user, schema: inner(schema), model: this.modelFor(id), priority, ...(workspace?.length ? { workspace } : {}), ...(images?.frames.length ? { images } : {}) };
      const r = await (watch ? desktop!.ai.run(id, req, watch) : desktop!.ai.run(id, req));
      return r.json;
    };
    const requested = await this.engine();
    const failed: { id: AgentId; why: EngineFailure }[] = [];
    let firstError: unknown = null;
    for (let id: AgentId | null = requested; id; id = await this.nextEngine(failed, images)) {
      try {
        const out = await run(id);
        this.announce({ engine: id, requested, failed: [...failed], notice: fallbackNotice(id, failed) });
        return out;
      } catch (e) {
        // Whatever this engine had written so far goes: the next one starts from nothing (or the error shows).
        show("");
        // Only an engine's own failure is worth another engine; a bad request would fail everywhere.
        const why = engineFailure(e);
        if (!why) throw e;
        if (failed.length) console.warn(`fallback engine ${id} failed:`, e);
        failed.push({ id, why });
        firstError ??= e;
      }
    }
    throw firstError;
  }

  private announce(use: EngineUse) {
    this.lastEngine = use.engine;
    this.lastUse = use;
    if (use.notice) console.warn(use.notice);
    try { window.dispatchEvent(new CustomEvent<EngineUse>(AI_ENGINE_EVENT, { detail: use })); } catch { /* no window (tests, workers) */ }
  }

  async transcribeDiarize(): Promise<Transcription> { throw new Error("AI engines don't transcribe audio."); }
  extract(schema: object, system: string, user: string, opts?: ExtractOpts) {
    return this.json(schema, system, user, { images: opts?.images, priority: opts?.priority === "interactive" ? "interactive" : "background" });
  }
  /** The engine Sutra would use now (to know if it can look at screenshots). */
  async engineId(): Promise<AgentId> { return this.engine(); }
  /** Ask about a project: the agent may read its folders (read-only); main re-checks each one. Someone
   *  is waiting on an answer, so it goes ahead of background jobs. */
  chat(schema: object, system: string, user: string, scope?: AskScope | null) {
    return this.json(schema, system, user, { workspace: scope?.folders, priority: scope?.priority === "background" ? "background" : "interactive", onDelta: scope?.onDelta });
  }

  private async translateBatch(texts: string[]): Promise<(string | undefined)[]> {
    const out = await this.json(LINES_SCHEMA("translations"),
      "Translate each input line to natural English. Keep proper nouns and names verbatim. " +
      "Return exactly one translation per input, in the same order. Do not merge or split lines. " +
      "Do not prefix lines with numbers. Output MUST be entirely Latin script: romanize or translate " +
      "any Devanagari/Hindi, and keep proper nouns as spoken (romanized).",
      numbered(texts), { priority: "background" });
    const tr: unknown[] = Array.isArray(out?.translations) ? out.translations : [];
    return texts.map((_, i) => {
      const t = tr[i];
      if (typeof t !== "string") return undefined;
      const s = stripOrdinal(t);
      return s.trim() ? s : undefined;
    });
  }

  // English mode's translation pass, as in CloudProvider: retry Devanagari leftovers once in one batch,
  // then fall back to the original line for anything missing/empty/still untranslated.
  async translate(texts: string[]): Promise<string[]> {
    if (!texts.length) return [];
    const first = await this.translateBatch(texts);
    const retryIdx = first.map((t, i) => (typeof t === "string" && DEVANAGARI.test(t) ? i : -1)).filter((i) => i >= 0);
    if (retryIdx.length) {
      try {
        const retry = await this.translateBatch(retryIdx.map((i) => texts[i]));
        retryIdx.forEach((i, k) => { const r = retry[k]; if (typeof r === "string" && !DEVANAGARI.test(r)) first[i] = r; });
      } catch { /* degrade to the raw line below */ }
    }
    return texts.map((orig, i) => { const t = first[i]; return typeof t === "string" && t.trim() && !DEVANAGARI.test(t) ? t : orig; });
  }

  // Conservative transcript cleanup — the same prompt and 1:1 guarantees as CloudProvider.refine: a
  // minimal-edit corrector, optional project glossary (spelling only) and delimited brief, padded back to
  // texts.length with the original line for anything missing, so cleanup can never lose content.
  async refine(texts: string[], opts?: RefineOpts): Promise<string[]> {
    if (!texts.length) return [];
    const ctx: string[] = [];
    if (opts?.roleConstraint) ctx.push(opts.roleConstraint);
    if (opts?.glossary) {
      ctx.push(opts.glossary +
        " Apply this ONLY to correct a name/term to its canonical form: fix its spelling, or replace a " +
        "listed mis-hearing with the correct term; do not otherwise change wording or meaning.");
    }
    if (opts?.brief) ctx.push(`<project_brief>\n${opts.brief}\n</project_brief>`);
    const system =
      "You are a transcript-cleanup function for a memory app. Return a cleaned version of EACH input line, " +
      "exactly one per input, same order. You are a corrector NOT an author: NEVER add/summarize/rephrase; " +
      "never change meaning, negation, numbers, names, or product names; if a line is already clean or you " +
      "are unsure, return it unchanged. Fix only clear ASR mishearings and remove pure noise, using the other " +
      "lines as context. Normalize a term that appears inconsistently to the single correct form the " +
      "conversation is about (e.g. a filename heard as 'dot M_V_ file' / '.md5' / 'MD5' / '.mdfi' should " +
      "become '.md'). " +
      (opts?.mode === "english"
        ? "Output natural English with NO Devanagari; translate any Hindi faithfully, keeping names verbatim."
        : "Do NOT translate; keep the original language/script, only de-noise.") +
      (ctx.length ? "\n\n" + ctx.join("\n\n") : "");
    const out = await this.json(LINES_SCHEMA("lines"), system, numbered(texts), { priority: opts?.priority === "interactive" ? "interactive" : "background" });
    const lines: unknown[] = Array.isArray(out?.lines) ? out.lines : [];
    return texts.map((orig, i) => {
      const c = lines[i];
      if (typeof c !== "string") return orig;
      const s = stripOrdinal(c);
      return s.trim() ? s : orig;
    });
  }

  async embed(): Promise<number[][]> { throw new Error("Embeddings aren't available with an AI agent engine."); }
  async rerank(): Promise<number[]> { throw new Error("Reranking isn't available with an AI agent engine."); }
}

