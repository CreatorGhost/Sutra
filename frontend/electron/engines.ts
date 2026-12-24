// The AI-engine registry, runtime half: how to probe each CLI (version, sign-in, models) and how to send
// it one prompt. Static facts (labels, binaries, install/sign-in commands, argv) and every output parser
// live in src/shared/agentProtocol.ts + src/shared/engineProbes.ts, where they're unit-tested.
// Probe commands follow ViewCode's provider layers (T3 Code fork, MIT, © T3 Tools Inc.).
import { existsSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  AGENTS, acpInvocation, agentInvocation, antigravityConversationId, antigravityInput, commandCodeExitMessage, opencodeRunEnv, parseAgentOutput,
  type AgentId, type AgentRequest,
} from "../src/shared/agentProtocol";
import {
  opencodeAuth, parseAcpModels, parseAntigravityLoginStatus, parseAntigravityModels, parseAntigravityUsage, parseClaudeAuthStatus, parseCursorModels,
  parseCodexAuthFile, parseCodexLoginStatus, parseCommandCodeModelList, parseCommandCodeStatus, parseCursorAbout, parseDroidModelList, parseGeminiAuth,
  parseGrokModels, parseOpencodeAuthList, parseOpencodeMcpNames, parseOpencodeModels, parseVersion, versionAtLeast, type AuthProbe, type ContextOption,
} from "../src/shared/engineProbes";
import { streamFeeder, streamParser } from "../src/shared/agentStream";
import { probeAcpSession, runAcpPrompt } from "./acp";
import { killTree, runProcess, spawnTool } from "./proc";

export interface ProbeResult extends AuthProbe {
  version: string | null; models: string[]; defaultModel: string | null; hint?: string | null;
  modelNames?: Record<string, string>; contexts?: Record<string, ContextOption[]>;
}

const PROBE_MS = 10000;
const out = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;
const quiet = (bin: string, args: string[], timeoutMs = PROBE_MS) =>
  runProcess(bin, args, { timeoutMs, cwd: tmpdir() }).catch(() => ({ code: null, stdout: "", stderr: "", timedOut: false }));
const version = async (bin: string) => parseVersion((await quiet(bin, ["--version"])).stdout);
const readText = (p: string) => readFile(p, "utf8").catch(() => null);
const statics = (id: AgentId) => ({ models: AGENTS[id].models, defaultModel: null });

/** One ACP session (no prompt) to learn the models an agent offers; empty when it can't open one. */
async function acpModels(id: AgentId, bin: string, extMethod?: string) {
  const inv = acpInvocation(id, null, process.env);
  try {
    const { session, ext } = await probeAcpSession({
      start: () => spawnTool(bin, inv.args, { cwd: tmpdir() }), cwd: tmpdir(), authMethodId: inv.authMethodId,
      parameterizedModels: inv.parameterizedModels, timeoutMs: 15000, label: AGENTS[id].label, extMethod,
    }, killTree);
    // Cursor (parameterized): its full list of bare ids, with names and context windows.
    if (inv.parameterizedModels) {
      const cursor = parseCursorModels(ext);
      if (cursor.models.length) return cursor;
    }
    return parseAcpModels(ext, session);
  } catch {
    return { models: [], defaultModel: null };
  }
}

const PROBES: Record<AgentId, (bin: string) => Promise<ProbeResult>> = {
  async claude(bin) {
    const [v, auth] = await Promise.all([version(bin), quiet(bin, ["auth", "status"])]);
    return { version: v, ...parseClaudeAuthStatus(auth.stdout), ...statics("claude") };
  },
  async codex(bin) {
    const [v, status, file] = await Promise.all([version(bin), quiet(bin, ["login", "status"]),
      readText(join(process.env["CODEX_HOME"] || join(homedir(), ".codex"), "auth.json"))]);
    const auth = parseCodexLoginStatus(out(status));
    const who = file ? parseCodexAuthFile(file) : { email: null, plan: null };
    const account = auth.signedIn ? [who.email, who.plan ?? auth.account].filter(Boolean).join(" · ") || auth.account : null;
    return { version: v, signedIn: auth.signedIn, account, ...statics("codex") };
  },
  async cursor(bin) {
    const about = parseCursorAbout(out(await quiet(bin, ["about", "--format", "json"])));
    const v = about.version ?? (await version(bin));
    const discovered = about.signedIn === false ? null : await acpModels("cursor", bin, "cursor/list_available_models");
    return { version: v, signedIn: about.signedIn, account: about.account, ...(discovered?.models.length ? discovered : statics("cursor")) };
  },
  async gemini(bin) {
    const dir = join(homedir(), ".gemini");
    const [v, settings, accounts] = await Promise.all([version(bin), readText(join(dir, "settings.json")), readText(join(dir, "google_accounts.json"))]);
    const auth = parseGeminiAuth({ settings, accounts, hasOauthCreds: existsSync(join(dir, "oauth_creds.json")), env: process.env });
    return { version: v, ...auth, ...statics("gemini"), hint: auth.signedIn === null ? "Couldn't confirm the Gemini sign-in — run `gemini` once if Sutra reports an error." : null };
  },
  async grok(bin) {
    const [v, models] = await Promise.all([version(bin), quiet(bin, ["models"], 15000)]);
    const m = parseGrokModels(out(models));
    const signedIn = process.env["XAI_API_KEY"]?.trim() ? true : m.authenticated;
    return { version: v, signedIn, account: signedIn ? (process.env["XAI_API_KEY"]?.trim() ? "API key" : null) : null,
      ...(m.models.length ? { models: m.models, defaultModel: m.defaultModel } : statics("grok")) };
  },
  async droid(bin) {
    const [v, list] = await Promise.all([version(bin), quiet(bin, ["exec", "-m", "?"])]);
    const dir = join(homedir(), ".factory");
    let files: string[] = [];
    try { files = readdirSync(dir); } catch { /* never signed in */ }
    const key = !!process.env["FACTORY_API_KEY"]?.trim();
    // A login lives in ~/.factory/auth.* (or the OS keychain, which we can't see — then "unknown").
    const signedIn = key || files.some((f) => /^auth(\.v2\.(file|key)|\.json|\.enc)$/.test(f)) ? true : files.length ? null : false;
    const models = parseDroidModelList(out(list));
    return { version: v, signedIn, account: key ? "API key" : null, models: models.length ? models : AGENTS.droid.models, defaultModel: null };
  },
  async commandcode(bin) {
    const st = parseCommandCodeStatus((await quiet(bin, ["status", "--json"])).stdout);
    // `--list-models` fetches the catalog over the network (seconds); not worth it while signed out.
    const models = st?.authenticated === false ? { models: [], defaultModel: null } : parseCommandCodeModelList((await quiet(bin, ["--list-models"])).stdout);
    return { version: st?.version ?? (await version(bin)), signedIn: st ? st.authenticated : null, account: null, ...models };
  },
  async opencode(bin) {
    const [v, auth] = await Promise.all([version(bin), quiet(bin, ["auth", "list"])]);
    const list = parseOpencodeAuthList(out(auth));
    // `opencode models` lists only providers it can use (signed in / key in env / its own free ones).
    const models = parseOpencodeModels((await quiet(bin, ["models"], 15000)).stdout, list);
    return { version: v, ...opencodeAuth(list), models, defaultModel: null };
  },
  async antigravity(bin) {
    // `agy login --status` arrived in 1.5.28; before that only `agy usage` failing says it's signed out.
    // The probe never reads agy's credential files.
    const v = await version(bin);
    const login = versionAtLeast(v, "1.5.28") ? await quiet(bin, ["login", "--status"]) : null;
    const st = login ? parseAntigravityLoginStatus(out(login), login.code) : { signedIn: null, account: null };
    if (st.signedIn === false) return { version: v, signedIn: false, account: null, ...statics("antigravity") };
    const [usage, list] = await Promise.all([quiet(bin, ["usage", "--json"], 15000), quiet(bin, ["models"], 15000)]);
    const u = parseAntigravityUsage(usage.stdout);
    const m = parseAntigravityModels(list.stdout);
    const signedIn = st.signedIn ?? u.signedIn;
    return {
      version: v, signedIn, account: signedIn === false ? null : [st.account, u.quota].filter(Boolean).join(" · ") || null,
      ...(m.models.length ? m : statics("antigravity")),
      hint: signedIn === null ? "Couldn't confirm the Antigravity sign-in — run `agy login` if Sutra reports an error." : null,
    };
  },
};

/** `codex login status` before each run (signed out, `codex exec` retries until our timeout), cached for a
 *  minute so a batch of jobs asks once. */
let codexStatus: { bin: string; at: number; signedIn: boolean | null } | null = null;
async function codexSignedIn(bin: string): Promise<boolean | null> {
  if (codexStatus?.bin === bin && Date.now() - codexStatus.at < 60000) return codexStatus.signedIn;
  const signedIn = parseCodexLoginStatus(out(await quiet(bin, ["login", "status"]))).signedIn;
  codexStatus = { bin, at: Date.now(), signedIn };
  return signedIn;
}

/** The user's OpenCode MCP server names (from `opencode debug config`), so each run can switch them off
 *  instead of starting them; re-read every 10 minutes. */
let opencodeMcp: { bin: string; at: number; names: Promise<string[]> } | null = null;
function opencodeMcpNames(bin: string): Promise<string[]> {
  if (opencodeMcp?.bin !== bin || Date.now() - opencodeMcp.at > 10 * 60000) {
    opencodeMcp = { bin, at: Date.now(), names: quiet(bin, ["--pure", "debug", "config"]).then((r) => parseOpencodeMcpNames(r.stdout)) };
  }
  return opencodeMcp.names;
}

/** Forget cached sign-in pre-checks (the user re-checked their engines). */
export function forgetEngineCaches(): void { codexStatus = null; opencodeMcp = null; }

export const probeEngine = (id: AgentId, bin: string) => PROBES[id](bin);

/** Run one prompt through an engine in `dir` (a private empty temp dir) and return the raw reply text,
 *  plus the structured output when the CLI enforced the schema itself. */
export async function runEngine(id: AgentId, bin: string, req: AgentRequest, prompt: string, dir: string, timeoutMs: number,
  /** Someone is watching: gets the raw reply so far as the engine writes it (engines that can stream). */
  onDelta?: (raw: string) => void): Promise<{ text: string; structured?: unknown }> {
  const cwd = dir;
  const info = AGENTS[id];
  if (info.protocol === "acp") {
    const inv = acpInvocation(id, req.model, process.env);
    const r = await runAcpPrompt({
      start: () => spawnTool(bin, inv.args, { cwd }), cwd, authMethodId: inv.authMethodId, mode: inv.mode, model: inv.model,
      parameterizedModels: inv.parameterizedModels, images: req.imageFiles, timeoutMs, label: info.label, prompt, onText: onDelta,
    }, killTree);
    return { text: r.text.trim() };
  }
  if (id === "codex") {
    // Signed out, `codex exec` doesn't fail — it keeps reconnecting until our timeout. Ask first (fast).
    if ((await codexSignedIn(bin)) === false) throw new Error("Codex: Not logged in");
  }
  // Streaming: the engine's own streaming output mode where it has one (agentStream.ts); Codex has none,
  // so its answer arrives whole at the end, as before.
  const parser = onDelta ? streamParser(id, { nativeSchema: info.nativeSchema && !!req.schema }) : null;
  if (parser) req = { ...req, stream: true };
  const inv = agentInvocation(id, req, dir, sep);
  if (inv.schemaFile) await writeFile(inv.schemaFile, JSON.stringify(req.schema));
  const env = id === "opencode" ? opencodeRunEnv({ workspace: req.workspace, mcpServers: await opencodeMcpNames(bin), sep }) : undefined;
  const r = await runProcess(bin, inv.args, { input: id === "antigravity" ? antigravityInput(prompt) : prompt, cwd, timeoutMs, env,
    ...(parser && onDelta ? { onStdout: streamFeeder(parser, onDelta) } : {}) });
  // Antigravity saves every conversation; delete this one (only ever by its own id) in the background.
  const conversation = id === "antigravity" ? antigravityConversationId(r.stdout) : null;
  if (conversation) void quiet(bin, ["conversations", "clean", "--yes", conversation]);
  if (r.timedOut) throw new Error(`${info.label} took too long to answer.`);
  const last = inv.outFile ? await readText(inv.outFile) : null;
  // A streamed run's stdout is event JSON, never a reason worth showing.
  const tail = () => (r.stderr || (parser ? "" : r.stdout)).trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" ").slice(0, 400);
  try {
    // Gemini prints its JSON (answer or error) on stderr when the run fails; Antigravity its AGY_ERROR line.
    const primary = id === "gemini" && !r.stdout.trim() ? r.stderr : id === "antigravity" ? `${r.stdout}\n${r.stderr}` : r.stdout;
    const parsed = parseAgentOutput(id, primary, last);
    if (r.code !== 0 && ((!parsed.text && parsed.structured == null) || (id === "codex" && !last))) throw new Error("");
    return parsed;
  } catch (e: any) {
    let own = String(e?.message ?? "");
    // Command Code: its exit code says what went wrong when it printed no result line.
    if (id === "commandcode" && r.code !== 0 && (!own || /printed no result/.test(own))) own = commandCodeExitMessage(r.code) ?? "";
    if (own.startsWith(info.label)) throw new Error(own);
    const why = own && !/didn't return JSON|incomplete JSON|printed no result/.test(own) ? own : tail();
    throw new Error(`${info.label} failed${why ? `: ${why}` : ` (exit code ${r.code})`}`);
  }
}
