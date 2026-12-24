// Parsers for the AI-engine probes (`--version`, sign-in status, model lists). Pure so they're unit-tested;
// electron/engines.ts runs the commands. The OpenCode parsers are written here against opencode 1.19. The Cursor/Grok/Droid/Command Code parsers are ported from
// ViewCode (github.com/CreatorGhost/viewcode, T3 Code fork, MIT, © T3 Tools Inc.: parseCursorAboutOutput,
// parseGrokModelsCliOutput, parseDroidModelList, parseCommandCodeStatus, parseCommandCodeModelList).

export interface AuthProbe { signedIn: boolean | null; account: string | null }
export interface ModelsProbe { models: string[]; defaultModel: string | null }

const joinAccount = (...parts: (string | null | undefined)[]) => parts.map((p) => p?.trim()).filter(Boolean).join(" · ") || null;

function jsonLines(out: string): any[] {
  const found: any[] = [];
  const whole = out.trim();
  try { found.push(JSON.parse(whole)); return found; } catch { /* per line */ }
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try { found.push(JSON.parse(t)); } catch { /* noise */ }
  }
  return found;
}

/** First non-empty line of `--version`, minus the binary name noise ("codex-cli 0.46.0" stays). */
export function parseVersion(out: string): string | null {
  const line = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return line ? line.slice(0, 80) : null;
}

/** `claude auth status` → {"loggedIn":true,"authMethod":"claude.ai","email":"…","subscriptionType":"max"}. */
export function parseClaudeAuthStatus(out: string): AuthProbe {
  const j = jsonLines(out).find((o) => o && typeof o === "object" && "loggedIn" in o);
  if (!j) return { signedIn: null, account: null };
  const plan = typeof j.subscriptionType === "string" ? j.subscriptionType : j.authMethod === "api_key" || j.apiKeySource ? "API key" : null;
  return { signedIn: !!j.loggedIn, account: j.loggedIn ? joinAccount(j.email ?? j.account?.email, j.orgName, plan) : null };
}

/** `codex login status` → "Logged in using ChatGPT" | "Logged in using an API key - sk-…" | "Not logged in". */
export function parseCodexLoginStatus(out: string): AuthProbe {
  if (/not logged in/i.test(out)) return { signedIn: false, account: null };
  const m = out.match(/logged in using (chatgpt|an api key)/i);
  if (m) return { signedIn: true, account: /chatgpt/i.test(m[1]) ? "ChatGPT" : "API key" };
  return { signedIn: null, account: null };
}

/** E-mail + plan from the id_token in ~/.codex/auth.json (a JWT; we only read its payload). */
export function parseCodexAuthFile(raw: string): { email: string | null; plan: string | null } {
  try {
    const token = JSON.parse(raw)?.tokens?.id_token;
    if (typeof token !== "string") return { email: null, plan: null };
    const b64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=")), (c) => c.charCodeAt(0))));
    const auth = json?.["https://api.openai.com/auth"] ?? {};
    return { email: typeof json?.email === "string" ? json.email : null, plan: typeof auth.chatgpt_plan_type === "string" ? auth.chatgpt_plan_type : null };
  } catch {
    return { email: null, plan: null };
  }
}

/** `cursor-agent about --format json` → {cliVersion, userEmail (null/"Not logged in" when signed out),
 *  subscriptionTier}. Older CLIs print "Key   Value" lines instead. */
export function parseCursorAbout(out: string): AuthProbe & { version: string | null } {
  const j = jsonLines(out).find((o) => o && typeof o === "object" && ("cliVersion" in o || "userEmail" in o));
  let version: string | null = null, email: string | null | undefined, tier: string | null = null;
  if (j) {
    version = typeof j.cliVersion === "string" ? j.cliVersion.trim() : null;
    email = "userEmail" in j ? (typeof j.userEmail === "string" ? j.userEmail.trim() : null) : undefined;
    tier = typeof j.subscriptionTier === "string" ? j.subscriptionTier.trim() : null;
  } else {
    const plain = out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    const field = (k: string) => new RegExp(`^${k}\\s{2,}(.+)$`, "mi").exec(plain)?.[1]?.trim();
    version = field("CLI Version") ?? null;
    email = field("User Email");
    tier = field("Subscription Tier") ?? null;
  }
  if (email === undefined) return { version, signedIn: null, account: null };
  if (!email || /not logged in|login required|authentication required/i.test(email)) return { version, signedIn: false, account: null };
  return { version, signedIn: true, account: joinAccount(email, tier) };
}

/** Gemini CLI keeps its sign-in in ~/.gemini: settings.json `security.auth.selectedType` (or the older
 *  top-level `selectedAuthType`), oauth_creds.json for "Login with Google", google_accounts.json's
 *  `active` e-mail. An API key in the environment also counts. */
export function parseGeminiAuth(input: { settings: string | null; accounts: string | null; hasOauthCreds: boolean; env: Record<string, string | undefined> }): AuthProbe {
  let selected: string | null = null, email: string | null = null;
  try { const s = JSON.parse(input.settings ?? ""); selected = s?.security?.auth?.selectedType ?? s?.selectedAuthType ?? null; } catch { /* no settings */ }
  try { const a = JSON.parse(input.accounts ?? ""); email = typeof a?.active === "string" ? a.active : null; } catch { /* no accounts */ }
  const envKey = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA"].some((k) => input.env[k]?.trim());
  if (input.hasOauthCreds && (selected == null || selected === "oauth-personal")) return { signedIn: true, account: email ?? "Google account" };
  if (envKey || selected === "gemini-api-key" || selected === "vertex-ai") return { signedIn: envKey ? true : null, account: "API key" };
  if (selected) return { signedIn: null, account: email };
  return { signedIn: false, account: null };
}

/** `grok models` exits 0 signed in or not:
 *    You are logged in with grok.com.        (or "You are not authenticated.")
 *    Default model: grok-4.6
 *    Available models:
 *      * grok-4.6 (default)
 *      - grok-4.5 */
export function parseGrokModels(out: string): ModelsProbe & { authenticated: boolean | null } {
  const authenticated = /you are logged in/i.test(out) ? true : /not authenticated|not logged in/i.test(out) ? false : null;
  const models: string[] = [];
  let defaultModel: string | null = null;
  for (const line of out.split(/\r?\n/)) {
    const b = line.match(/^\s*[*-]\s+(\S+)(.*)$/);
    if (!b || models.includes(b[1])) continue;
    models.push(b[1]);
    if (/\(default\)/i.test(b[2] ?? "")) defaultModel = b[1];
  }
  defaultModel ??= out.match(/^\s*Default model:\s*(\S+)/im)?.[1] ?? null;
  return { authenticated, models, defaultModel };
}

/** `droid exec -m ?` (an unknown model) lists ids on stderr and exits:
 *    Available built-in models:
 *      auto, claude-opus-5-5, gpt-6-sol, …
 *    Available custom models:
 *      custom:My-Llama-0 (My Llama) */
export function parseDroidModelList(out: string): string[] {
  const models: string[] = [];
  const add = (s: string) => { if (s && !models.includes(s)) models.push(s); };
  let section: "built-in" | "custom" | undefined;
  for (const line of out.split(/\r?\n/)) {
    const heading = line.match(/^Available (built-in|custom) models:/i);
    if (heading) { section = heading[1].toLowerCase() === "custom" ? "custom" : "built-in"; continue; }
    if (!/^\s+\S/.test(line)) { if (line.trim()) section = undefined; continue; }
    if (section === "built-in") line.split(",").forEach((s) => add(s.trim()));
    else if (section === "custom") { const c = line.trim().match(/^(\S+)(?:\s+\((.+)\))?$/); if (c) add(c[1]); }
  }
  return models;
}

/** `command-code status --json` → {"authenticated":false,"version":"1.82.1"}; exits 1 when signed out,
 *  so the exit code isn't the verdict. */
export function parseCommandCodeStatus(out: string): { authenticated: boolean; version: string | null } | null {
  const j = jsonLines(out).find((o) => o && typeof o.authenticated === "boolean");
  return j ? { authenticated: j.authenticated, version: typeof j.version === "string" ? j.version : null } : null;
}

/** `command-code --list-models`: group headings, then `<id>  <description>` rows; "(default)" marks the
 *  CLI default. Stops at the usage footer so headless-only "decision" models aren't offered. */
export function parseCommandCodeModelList(out: string): ModelsProbe {
  const models: string[] = [];
  let defaultModel: string | null = null;
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(Pass the full id|Docs:|Decision models)/.test(line)) break;
    if (/^Available models\b/.test(line)) continue;
    const row = /^(\S+)\s{2,}(.*)$/.exec(line);
    if (!row || row[1] === "cmd" || models.includes(row[1])) continue;
    models.push(row[1]);
    if (/\(default\)\s*$/.test(row[2])) defaultModel = row[1];
  }
  return { models, defaultModel };
}

/** `opencode auth list` (alias `providers list`): a "Credentials <path>" box listing `●  OpenAI oauth` /
 *  `●  Google api` rows, then an "Environment" box listing `●  OpenAI OPENAI_API_KEY` rows — box-drawing
 *  characters and ANSI colours included. `oauth` is a subscription sign-in, `api` an API key. */
export function parseOpencodeAuthList(out: string): { credentials: { provider: string; type: string }[]; env: { provider: string; variable: string }[] } {
  const credentials: { provider: string; type: string }[] = [];
  const env: { provider: string; variable: string }[] = [];
  let section: "credentials" | "env" | null = null;
  for (const raw of out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/\r?\n/)) {
    const line = raw.replace(/^[\s│┌└├─┃┏┗•●◆◇*|]+/u, "").trim();
    if (!line) continue;
    if (/^credentials\b/i.test(line)) { section = "credentials"; continue; }
    if (/^environment\b/i.test(line)) { section = "env"; continue; }
    if (/^\d+\s+(credentials?|environment variables?)\b/i.test(line)) continue; // "4 credentials" footers
    if (!/[●•◆*]/u.test(raw)) continue; // only the bulleted rows are entries
    const m = /^(.+?)\s+(\S+)$/.exec(line);
    if (!m || !section) continue;
    if (section === "credentials") credentials.push({ provider: m[1].trim(), type: m[2].toLowerCase() });
    else env.push({ provider: m[1].trim(), variable: m[2] });
  }
  return { credentials, env };
}

/** OpenCode's sign-in summary. Its free `opencode/*` models need no credential, so none at all is
 *  "unknown" (null), not signed out. */
export function opencodeAuth(list: ReturnType<typeof parseOpencodeAuthList>): AuthProbe & { hint: string | null } {
  const kinds = new Map<string, Set<string>>();
  const add = (provider: string, kind: string) => { const k = kinds.get(provider) ?? new Set(); k.add(kind); kinds.set(provider, k); };
  for (const c of list.credentials) add(c.provider, c.type === "oauth" ? "subscription" : c.type === "api" ? "API key" : c.type);
  for (const e of list.env) add(e.provider, "API key");
  if (!kinds.size) {
    return { signedIn: null, account: null, hint: "No provider signed in — OpenCode's free models still work. Run `opencode auth login` to use your own subscription or API key." };
  }
  const account = [...kinds].map(([p, k]) => `${p} (${[...k].join(", ")})`).join(" · ");
  return { signedIn: true, account: account.length > 120 ? `${account.slice(0, 117)}…` : account, hint: null };
}

const providerKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** `opencode models`: one `provider/model` per line, already limited to providers OpenCode can use
 *  (signed in, an API key in the environment, configured, or its own free ones). Providers with a
 *  subscription sign-in come first, then API keys, then the rest; each provider and the whole list are
 *  capped (OpenRouter alone lists hundreds). Any other id can still be typed in. */
export function parseOpencodeModels(out: string, list: ReturnType<typeof parseOpencodeAuthList> = { credentials: [], env: [] }, caps = { perProvider: 40, total: 200 }): string[] {
  const rank = (provider: string) => {
    const k = providerKey(provider);
    const matches = (name: string) => { const n = providerKey(name); return !!n && (n === k || n.startsWith(k) || k.startsWith(n)); };
    if (list.credentials.some((c) => c.type === "oauth" && matches(c.provider))) return 0;
    if (list.credentials.some((c) => matches(c.provider)) || list.env.some((e) => matches(e.provider))) return 1;
    return provider === "opencode" ? 2 : 3;
  };
  const byProvider = new Map<string, string[]>();
  for (const raw of out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/\r?\n/)) {
    const id = raw.trim();
    if (!/^[\w.@-]+\/\S+$/.test(id)) continue;
    const provider = id.slice(0, id.indexOf("/"));
    const ids = byProvider.get(provider) ?? [];
    if (!ids.includes(id) && ids.length < caps.perProvider) ids.push(id);
    byProvider.set(provider, ids);
  }
  return [...byProvider].map(([p, ids], i) => ({ ids, r: rank(p), i })).sort((a, b) => a.r - b.r || a.i - b.i).flatMap((g) => g.ids).slice(0, caps.total);
}

/** MCP server names from `opencode debug config` (the user's resolved config, JSON) — only the names, so
 *  each run can switch them off. */
export function parseOpencodeMcpNames(out: string): string[] {
  try {
    const mcp = JSON.parse(out.slice(out.indexOf("{")))?.mcp;
    return mcp && typeof mcp === "object" && !Array.isArray(mcp) ? Object.keys(mcp).filter((k) => /^[\w.@:-]{1,100}$/.test(k)) : [];
  } catch {
    return [];
  }
}

// ---- Antigravity (`agy`), written against 1.5.28 ----

/** "1.5.28" ≥ "1.5.28"; false when the version can't be read. */
export function versionAtLeast(version: string | null, min: string): boolean {
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!v) return false;
  const m = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (Number(v[i + 1]) !== m[i]) return Number(v[i + 1]) > m[i];
  return true;
}

/** `agy login --status` (1.5.28+): "Signed in as you@example.com (Google OAuth)." and exit 0, exit 1 when
 *  signed out. */
export function parseAntigravityLoginStatus(out: string, code: number | null): AuthProbe {
  const m = /signed in as\s+(\S+?)(?:\s+\([^)]*\))?\.?\s*$/im.exec(out);
  if (code === 0 && m) return { signedIn: true, account: m[1] };
  if (code === 1) return { signedIn: false, account: null };
  return { signedIn: null, account: null };
}

/** `agy models`: `<id>\t<display name>` per line ("Fetching available models..." goes to stderr). */
export function parseAntigravityModels(out: string): ModelsProbe & { modelNames: Record<string, string> } {
  const models: string[] = [];
  const modelNames: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const row = /^([\w.:@\/-]+)(?:\t+|\s{2,})(.+)$/.exec(line.trim());
    if (!row || models.includes(row[1])) continue;
    models.push(row[1]);
    modelNames[row[1]] = row[2].trim();
  }
  return { models, defaultModel: null, modelNames };
}

/** `agy usage --json`: {status, command: {data: {groups: [{buckets: [{window: "5h"|"weekly",
 *  remaining_fraction}]}]}}} → "Quota left: 99% (5h), 98% (week)" (the lowest per window across model
 *  groups; a bucket without remaining_fraction is skipped), plus what it says about the sign-in. */
export function parseAntigravityUsage(out: string): { quota: string | null; signedIn: boolean | null } {
  const env = jsonLines(out).find((o) => o && typeof o === "object" && typeof o.status === "string");
  if (!env) return { quota: null, signedIn: /authentication required|not signed in|unauthenticated/i.test(out) ? false : null };
  if (env.status !== "SUCCESS") {
    return { quota: null, signedIn: /authentication required|not signed in|unauthenticated|sign in/i.test(String(env.error ?? "")) ? false : null };
  }
  const low = new Map<string, number>();
  for (const g of env.command?.data?.groups ?? []) {
    for (const b of g?.buckets ?? []) {
      const f = Number(b?.remaining_fraction);
      const w = String(b?.window ?? "");
      if (!w || !Number.isFinite(f)) continue;
      low.set(w, Math.min(low.get(w) ?? 1, Math.max(0, f)));
    }
  }
  const order = (w: string) => (w === "5h" ? 0 : w === "weekly" ? 1 : 2);
  const parts = [...low].sort((a, b) => order(a[0]) - order(b[0])).map(([w, f]) => `${Math.floor(f * 100)}% (${w === "weekly" ? "week" : w})`);
  return { quota: parts.length ? `Quota left: ${parts.join(", ")}` : null, signedIn: true };
}

/** Models an ACP session advertises: Cursor's `cursor/list_available_models` ({models:[{value,name}]}),
 *  else the standard `session/new` result (`models.availableModels` or a `model` config option). */
export function parseAcpModels(listResponse: unknown, session: any): ModelsProbe {
  // The session's own list is authoritative: its ids are the exact strings session/set_model and
  // set_config_option accept. Cursor's cursor/list_available_models is a superset whose values drop
  // the required config suffix ("…opus-5" vs "…opus-5[context=300k]") and that also lists models the
  // session rejects, so it is only a fallback.
  const avail = session?.models?.availableModels;
  if (Array.isArray(avail) && avail.length) {
    return { models: avail.map((m: any) => String(m?.modelId ?? "")).filter(Boolean), defaultModel: session.models.currentModelId ?? null };
  }
  const opt = acpModelOption(session);
  if (opt) return { models: optionValues(opt), defaultModel: typeof opt.currentValue === "string" ? opt.currentValue : null };
  const listed = (listResponse as any)?.models;
  if (Array.isArray(listed)) {
    const models = listed.map((m: any) => String(m?.value ?? m?.modelId ?? "").trim()).filter(Boolean);
    if (models.length) return { models: [...new Set(models)], defaultModel: null };
  }
  return { models: [], defaultModel: null };
}

const acpModelOption = (session: any) =>
  (Array.isArray(session?.configOptions) ? session.configOptions : []).find((o: any) => o?.category === "model" || o?.id === "model");

function optionValues(opt: any): string[] {
  const values: string[] = [];
  for (const o of opt?.options ?? []) {
    if (Array.isArray(o?.options)) o.options.forEach((g: any) => g?.value && values.push(String(g.value)));
    else if (o?.value) values.push(String(o.value));
  }
  return values;
}

/** "…opus-5[context=300k]" → "…opus-5". */
const acpBaseModel = (id: string) => splitModelParams(id).base.toLowerCase();

/** A saved model id matched against the ids an engine now lists: exact, else the first with the same
 *  base name (a bare "…opus-5" saved before ids carried their config suffix). An engine that lists bare
 *  ids (Cursor) keeps a saved "…opus-5[context=1m]" as is: the suffix is the user's context choice.
 *  Unchanged when nothing matches — a missing model is reported when it's used, not dropped here. */
export function upgradeModelId(saved: string, offered: string[]): string {
  if (!saved || offered.includes(saved) || offered.includes(splitModelParams(saved).base)) return saved;
  return offered.find((id) => acpBaseModel(id) === acpBaseModel(saved)) ?? saved;
}

// ---- Cursor's parameterized model picker (after ViewCode's CursorProvider / CursorAcpSupport) ----
// With `parameterizedModelPicker` in the client's capabilities, Cursor's ACP sessions take bare model
// ids ("claude-opus-5") and expose the context window as its own `model_config` option. Sutra stores
// the user's context choice on the model id in Cursor's own syntax ("claude-opus-5[context=1m]"), so it
// travels with the model everywhere a model goes (Settings, the Ask-bar picker, a paired phone).

export interface ContextOption { value: string; label: string }

/** "x[context=1m, fast=true]" → { base: "x", params: { context: "1m", fast: "true" } }. */
export function splitModelParams(id: string): { base: string; params: Record<string, string> } {
  const at = id.indexOf("[");
  if (at < 0) return { base: id.trim(), params: {} };
  const params: Record<string, string> = {};
  for (const kv of id.slice(at + 1).replace(/\].*$/, "").split(",")) {
    const eq = kv.indexOf("=");
    if (eq > 0) params[kv.slice(0, eq).trim().toLowerCase()] = kv.slice(eq + 1).trim();
  }
  return { base: id.slice(0, at).trim(), params };
}

/** The model id carrying a context choice; null = the default (see pickContext). */
export function withContext(model: string, context: string | null): string {
  const base = splitModelParams(model).base;
  return context ? `${base}[context=${context}]` : base;
}

const optionToken = (v: unknown) => String(v ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "-");

/** Cursor's context-window option among a model's config options. */
export function findContextOption(configOptions: unknown): any | null {
  if (!Array.isArray(configOptions)) return null;
  return configOptions.find((o: any) => {
    if (o?.category !== "model_config") return false;
    const id = optionToken(o?.id);
    return id === "context" || id === "context-size" || String(o?.name ?? "").toLowerCase().includes("context");
  }) ?? null;
}

export function contextChoices(opt: any): ContextOption[] {
  const out: ContextOption[] = [];
  for (const o of opt?.options ?? []) {
    for (const e of Array.isArray(o?.options) ? o.options : [o]) {
      if (e?.value != null && String(e.value)) out.push({ value: String(e.value), label: String(e.name ?? e.value) });
    }
  }
  return out;
}

/** "300k" → 300000, "1m" → 1000000 (NaN when it isn't a size). */
const contextTokens = (v: string) => {
  const m = /^(\d+(?:\.\d+)?)\s*([km]?)/i.exec(v.trim());
  return m ? Number(m[1]) * (m[2].toLowerCase() === "m" ? 1e6 : m[2].toLowerCase() === "k" ? 1e3 : 1) : NaN;
};

/** Sutra's default context window: 300K — meeting notes don't need a million tokens. A model without a
 *  300K option gets its largest one under 1M (e.g. GPT's 272K), else its smallest. */
export const DEFAULT_CONTEXT = "300k";

/** The option value to send for a wanted context ("1m", "300K", or null for the default); null when
 *  the model has no context options at all. */
export function pickContext(choices: ContextOption[], wanted: string | null | undefined): string | null {
  if (!choices.length) return null;
  const token = optionToken(wanted ?? DEFAULT_CONTEXT);
  const exact = choices.find((c) => optionToken(c.value) === token || optionToken(c.label) === token);
  if (exact) return exact.value;
  const sized = choices.map((c) => ({ c, n: contextTokens(c.value) || contextTokens(c.label) })).filter((x) => x.n > 0).sort((a, b) => a.n - b.n);
  if (!sized.length) return choices[0].value;
  const want = contextTokens(wanted ?? DEFAULT_CONTEXT);
  // The largest at or under what was asked for, else the smallest offered.
  const under = sized.filter((x) => !(want > 0) || x.n <= want);
  return (under.length ? under[under.length - 1] : sized[0]).c.value;
}

/** Cursor's `cursor/list_available_models`: every model (bare id), its display name, and the context
 *  windows it offers. */
export function parseCursorModels(listResponse: unknown): ModelsProbe & { modelNames: Record<string, string>; contexts: Record<string, ContextOption[]> } {
  const modelNames: Record<string, string> = {};
  const contexts: Record<string, ContextOption[]> = {};
  const models: string[] = [];
  const listed = (listResponse as any)?.models;
  for (const m of Array.isArray(listed) ? listed : []) {
    const id = splitModelParams(String(m?.value ?? m?.modelId ?? "")).base;
    if (!id || models.includes(id)) continue;
    models.push(id);
    const name = String(m?.name ?? "").trim();
    if (name) modelNames[id] = name;
    const ctx = contextChoices(findContextOption(m?.configOptions));
    if (ctx.length > 1) contexts[id] = ctx;
  }
  return { models, defaultModel: null, modelNames, contexts };
}

/** The exact model id this session accepts for a saved choice. A saved id can be stale or missing its
 *  config suffix (picked from an older list), so it's matched on its base name and upgraded to the
 *  session's form — the session's current pick first when several share that base. Returns the saved
 *  id untouched when the session doesn't list its models, and null when the model is gone. */
export function resolveAcpModelId(wanted: string, session: any): string | null {
  const opt = acpModelOption(session);
  const accepted = opt ? optionValues(opt) : (Array.isArray(session?.models?.availableModels) ? session.models.availableModels : []).map((m: any) => String(m?.modelId ?? "")).filter(Boolean);
  if (!accepted.length || accepted.includes(wanted)) return wanted;
  const base = acpBaseModel(wanted);
  const same = accepted.filter((id: string) => acpBaseModel(id) === base);
  if (!same.length) return null;
  const current = opt ? opt.currentValue : session?.models?.currentModelId;
  return same.includes(current) ? current : same[0];
}
