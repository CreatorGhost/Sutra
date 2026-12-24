// The user's AI agent CLIs as Sutra's text engine: detection (installed? signed in? which models?) and
// running one request. Each call runs in a fresh, empty private temp directory with tools off / a
// read-only mode and the prompt on stdin (or over ACP's stdio). Engines that can't enforce a JSON schema
// get it in the prompt; every JSON reply is validated and retried once with the errors.
//
// Speed: detection is warmed up at launch and served stale-while-revalidate, so a notes job never waits
// on probing every CLI. Jobs queue per engine, one at a time, with interactive work (an Ask, notes the
// user is waiting for) ahead of background work. An engine that just ran out of quota, turned out to be
// signed out or timed out is remembered for a while, so queued jobs fail over at once instead of each
// paying for the same failure (the renderer then tries the next engine — see agentProvider.ts).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENTS, AGENT_IDS, agentBinaries, buildAgentPrompt, engineFailure, extractJson, installCommand, looksSignedOut,
  type AgentId, type AgentPriority, type AgentRequest, type AgentStatus, type EngineFailure,
} from "../src/shared/agentProtocol";
import { validateJson } from "../src/shared/jsonSchemaLite";
import { forgetEngineCaches, probeEngine, runEngine } from "./engines";
import { findBinary, refreshUserPath, startsThroughCmd } from "./proc";

export type { AgentStatus };

const RUN_TIMEOUT_MS = 240000;
const DETECT_TTL_MS = 5 * 60000;
/** How long a failed engine is skipped (quota, signed out, timed out). */
export const ENGINE_MEMORY_MS = 10 * 60000;

async function detectOne(id: AgentId): Promise<AgentStatus> {
  const info = AGENTS[id];
  const base: AgentStatus = {
    id, label: info.label, installed: false, path: null, version: null, signedIn: null, account: null,
    models: info.models, defaultModel: null, install: installCommand(id, process.platform), signIn: info.signIn, hint: null,
  };
  const path = await findBinary(agentBinaries(id, process.platform));
  if (!path) return { ...base, hint: `Install it with: ${base.install}` };
  try {
    const p = await probeEngine(id, path);
    return {
      ...base, installed: true, path, version: p.version, signedIn: p.signedIn, account: p.account,
      models: p.models.length ? p.models : info.models, defaultModel: p.defaultModel,
      ...(p.modelNames ? { modelNames: p.modelNames } : {}), ...(p.contexts ? { contexts: p.contexts } : {}),
      hint: p.signedIn === false ? `Sign in with: ${info.signIn}` : p.hint ?? null,
    };
  } catch (e: any) {
    return { ...base, installed: true, path, hint: `Couldn't check ${info.label}: ${String(e?.message ?? e).slice(0, 160)}` };
  }
}

// ---- engines that just failed -------------------------------------------------------------------------

const memory = new Map<AgentId, { until: number; why: EngineFailure; message: string }>();
const REMEMBERED: EngineFailure[] = ["quota", "signed_out", "timeout"];

/** Forget every remembered failure (the user re-checked their engines or changed the engine settings). */
export function forgetEngineFailures(): void {
  memory.clear();
  forgetEngineCaches();
}

function remembered(id: AgentId): { until: number; why: EngineFailure; message: string } | null {
  const m = memory.get(id);
  if (!m) return null;
  if (Date.now() < m.until) return m;
  memory.delete(id);
  return null;
}

// ---- detection: per engine, stale-while-revalidate -----------------------------------------------------

const cache = new Map<AgentId, { at: number; result: Promise<AgentStatus> }>();
/** The engines the user said they use (first-run "Which AI do you use?"); null = not chosen yet → all. */
let enabled: AgentId[] | null = null;

export function setEnabledEngines(ids: AgentId[] | null): void {
  enabled = ids ? AGENT_IDS.filter((id) => ids.includes(id)) : null;
  cache.clear();
  forgetEngineFailures();
}

function probe(id: AgentId): Promise<AgentStatus> {
  const result = detectOne(id);
  const entry = { at: Date.now(), result };
  cache.set(id, entry);
  result.catch(() => { if (cache.get(id) === entry) cache.delete(id); });
  return result;
}

/** With an engine remembered as failing, say so — "Auto" and the fallback skip it (the reason shows
 *  in Settings). */
function withMemory(st: AgentStatus): AgentStatus {
  const m = remembered(st.id);
  return m ? { ...st, unavailable: { ...m } } : st;
}

/** Probe the user's engines in parallel (short timeouts each) — CLIs they didn't pick are never run.
 *  Each engine's answer is cached; once it's a few minutes old the cached one is returned and a fresh
 *  probe runs in the background. `refresh` (the user pressed Refresh) re-probes now and forgets every
 *  remembered failure. */
export function detectAgents(refresh = false): Promise<AgentStatus[]> {
  // Refresh also re-reads PATH, so a CLI installed while Sutra runs is found.
  if (refresh) { refreshUserPath(); cache.clear(); forgetEngineFailures(); }
  const now = Date.now();
  return Promise.all((enabled ?? AGENT_IDS).map((id) => {
    const hit = cache.get(id);
    if (!hit) return probe(id).then(withMemory);
    if (now - hit.at > DETECT_TTL_MS) void probe(id).catch(() => {});
    return hit.result.then(withMemory);
  }));
}

/** At launch, without blocking: probe the engines the user chose, so the first notes job finds them
 *  ready. Before the first-run choice nothing is run. */
export function warmUpAgents(): void {
  if (enabled) void detectAgents().catch(() => {});
}

// ---- the job queue: one job at a time per engine, interactive first -------------------------------------

interface Job { priority: number; seq: number; start: () => void }

/** One engine's queue. Several parallel runs of the same CLI just compete for the same account and rate
 *  limit; different engines may run side by side. Higher priority first, FIFO within a priority. */
export class EngineLane {
  private jobs: Job[] = [];
  private busy = false;
  private seq = 0;

  run<T>(priority: number, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.jobs.push({ priority, seq: this.seq++, start: () => { fn().then(resolve, reject).finally(() => { this.busy = false; this.next(); }); } });
      this.jobs.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
      this.next();
    });
  }

  get waiting(): number { return this.jobs.length; }

  private next() {
    if (this.busy) return;
    const job = this.jobs.shift();
    if (!job) return;
    this.busy = true;
    job.start();
  }
}

const lanes = new Map<AgentId, EngineLane>();
const PRIORITY: Record<AgentPriority, number> = { interactive: 1, background: 0 };

/** `onDelta` (a chat someone is watching): the raw reply so far as the engine writes it, "" when it
 *  starts over (a schema retry). Engines that can't stream just answer at the end. */
export function runAgent(id: AgentId, req: AgentRequest, onDelta?: (raw: string) => void): Promise<{ text: string; json?: unknown }> {
  let lane = lanes.get(id);
  if (!lane) { lane = new EngineLane(); lanes.set(id, lane); }
  return lane.run(PRIORITY[req.priority ?? "background"] ?? 0, () => runAgentNow(id, req, onDelta));
}

async function runAgentNow(id: AgentId, req: AgentRequest, onDelta?: (raw: string) => void): Promise<{ text: string; json?: unknown }> {
  const info = AGENTS[id];
  if (!info) throw new Error(`Unknown AI engine: ${id}`);
  // Failed moments ago (quota, sign-in, timeout): fail fast with the same reason.
  const known = remembered(id);
  if (known) throw new Error(`${known.message.replace(/\.?\s*$/, ".")} Sutra is skipping ${info.label} for a few minutes — press Refresh in Settings → Intelligence once it's fixed.`);
  const bin = await findBinary(agentBinaries(id, process.platform));
  if (!bin) throw new Error(`${info.label} isn't installed. Install it with “${installCommand(id, process.platform)}”, then sign in with “${info.signIn}” — or pick another engine in Settings → Intelligence.`);
  // Only used once signed in: when detection last saw it signed out, check again (they may have signed in
  // since) and refuse if it still is — the renderer then falls back as for any signed-out engine.
  if ((await cache.get(id)?.result.catch(() => null))?.signedIn === false && (await probe(id).catch(() => null))?.signedIn === false) {
    throw new Error(`${info.label} isn't signed in. Run “${info.signIn}” in a terminal, then press Refresh in Settings → Intelligence.`);
  }

  if (req.images?.frames.length && !info.vision) throw new Error(`${info.label} can't look at screenshots.`);
  const dir = await mkdtemp(join(tmpdir(), "sutra-agent-"));
  try {
    // Screenshots: decrypted into this run's private temp dir only (removed with it below).
    if (req.images?.frames.length) {
      const { media } = await import("./recordings"); // loaded only when a run has screenshots
      req = { ...req, imageFiles: media().exportFrames(req.images.session, req.images.frames, dir) };
    }
    try {
      return await attempts(id, req, bin, dir, onDelta);
    } catch (e: any) {
      throw engineError(id, e);
    }
  } finally {
    // Retries cover Windows, where a just-killed CLI can hold its files for a moment.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

/** The run itself, with one schema retry. Everything thrown from here is this engine's failure. */
async function attempts(id: AgentId, req: AgentRequest, bin: string, dir: string, onDelta?: (raw: string) => void): Promise<{ text: string; json?: unknown }> {
  const info = AGENTS[id];
  let retryErrors: string[] | undefined;
  // Windows, a launcher script Sutra can't read: it starts through cmd.exe, whose 8191-character command
  // line can't hold a notes schema passed as an argument (Claude Code's --json-schema; Codex reads its
  // schema from a file). There the schema goes in the prompt and the reply is validated as usual.
  const schemaArgTooLong = id === "claude" && !!req.schema && (await startsThroughCmd(bin));
  const nativeSchema = info.nativeSchema && !schemaArgTooLong;
  const runReq = schemaArgTooLong ? { ...req, schema: undefined } : req;
  for (let attempt = 0; ; attempt++) {
    const prompt = buildAgentPrompt(req, !!req.schema && !nativeSchema, retryErrors);
    // Always runs in the private temp dir — never inside a project's folder, whose own agent config
    // (MCP servers, hooks, settings) would otherwise load and could run commands. The folders are
    // passed for reading (agentInvocation's flags, or by absolute path in the prompt).
    // Looking at screenshots takes longer (one read per image).
    // A retry starts over: the half-answer the wrong-shaped reply streamed doesn't stay on screen.
    if (attempt > 0) onDelta?.("");
    const r = await runEngine(id, bin, runReq, prompt, dir, req.imageFiles?.length ? 3 * RUN_TIMEOUT_MS : RUN_TIMEOUT_MS, onDelta);
    if (!req.schema) {
      if (!r.text) throw new Error(`${info.label} returned an empty answer.`);
      return { text: r.text };
    }
    let json: unknown, errors: string[];
    try {
      json = r.structured ?? extractJson(r.text);
      errors = validateJson(req.schema, json);
    } catch (e: any) {
      json = undefined;
      errors = [String(e?.message ?? e)];
    }
    if (!errors.length) return { text: r.text || JSON.stringify(json), json };
    if (!r.text.trim() && r.structured == null) throw new Error(`${info.label} returned an empty answer.`);
    if (attempt >= 1) throw new Error(`${info.label} returned notes in the wrong shape (${errors.slice(0, 2).join("; ")}). Try again, or pick another model in Settings → Intelligence.`);
    retryErrors = errors;
  }
}

/** Name the engine in every failure (that's how the renderer tells an engine's failure from a bad
 *  request), turn sign-in errors into the sign-in command, and remember quota/sign-in/timeout failures. */
function engineError(id: AgentId, e: any): Error {
  const info = AGENTS[id];
  let msg = String(e?.message ?? e);
  if (!msg.startsWith(info.label)) msg = `${info.label}: ${msg}`;
  const why = engineFailure(msg);
  if (why === "signed_out" && !/isn't signed in/.test(msg) && looksSignedOut(msg)) {
    msg = `${info.label} isn't signed in. Run “${info.signIn}” in a terminal, then retry. (${msg.slice(0, 200)})`;
  }
  if (why && REMEMBERED.includes(why)) memory.set(id, { until: Date.now() + ENGINE_MEMORY_MS, why, message: msg });
  // Its cached status may be wrong now (signed out, out of quota…): the next detect re-probes this engine.
  if (why && why !== "shape" && why !== "unsupported") cache.delete(id);
  return new Error(msg);
}
