// OpenCode engine: invocation, read-only env, event parsing, errors, and the probe parsers. The fixtures are
// synthetic, shaped like opencode 1.19's output (no real account data).
import { describe, it, expect } from "vitest";
import {
  AGENTS, agentBinaries, agentInvocation, engineFailure, looksSignedOut, opencodeErrorMessage, opencodeRunEnv, OUT_OF_QUOTA,
  parseAgentOutput, parseOpencodeEvents, safeModel,
} from "../agentProtocol";
import { opencodeAuth, parseOpencodeAuthList, parseOpencodeMcpNames, parseOpencodeModels } from "../engineProbes";

const ESC = "\x1b";
// `opencode auth list`: box-drawing, bullets, and a grey ANSI colour before each type / variable.
const AUTH_LIST = [
  `${ESC}[0m`,
  `┌  Credentials ${ESC}[90m~/.local/share/opencode/auth.json`,
  "│",
  `●  OpenAI ${ESC}[90moauth`,
  "│",
  `●  Google ${ESC}[90mapi`,
  "│",
  "└  2 credentials",
  "",
  "┌  Environment",
  "│",
  `●  Amazon Bedrock ${ESC}[90mAWS_ACCESS_KEY_ID`,
  "│",
  `●  OpenRouter ${ESC}[90mOPENROUTER_API_KEY`,
  "│",
  "└  2 environment variables",
  "",
].join("\n");

const textEvent = (messageID: string, id: string, text: string) =>
  JSON.stringify({ type: "text", timestamp: 1, sessionID: "ses_1", part: { id, messageID, sessionID: "ses_1", type: "text", text, time: { start: 1, end: 2 } } });

describe("OpenCode invocation", () => {
  it("is registered with its npm package and sign-in command", () => {
    expect(AGENTS.opencode).toMatchObject({ label: "OpenCode", protocol: "print", nativeSchema: false, vision: null, signIn: "opencode auth login" });
    expect(agentBinaries("opencode", "win32")).toEqual(["opencode"]);
  });

  it("run --format json, prompt on stdin (no message argument), --pure, the built-in agent, never --auto", () => {
    expect(agentInvocation("opencode", { system: "s", user: "u" }, "/t").args).toEqual(["run", "--format", "json", "--pure", "--agent", "build", "--title", "Sutra"]);
    const inv = agentInvocation("opencode", { system: "s", user: "u", model: "openai/gpt-6-sol" }, "/t");
    expect(inv.args.slice(-2)).toEqual(["-m", "openai/gpt-6-sol"]);
    expect(inv.args).not.toContain("--auto");
    expect(safeModel("opencode/big-pickle")).toBe("opencode/big-pickle");
    expect(() => agentInvocation("opencode", { system: "s", user: "u", imageFiles: ["/t/S01.jpg"] }, "/t")).toThrow(/can't look at screenshots/);
  });

  it("denies every tool for a text job; the last permission rule is the catch-all deny", () => {
    const env = opencodeRunEnv({ mcpServers: ["github", "memory"] });
    const perm = JSON.parse(env.OPENCODE_PERMISSION);
    expect(Object.keys(perm)[0]).toBe("*");
    expect(perm).toEqual({ "*": "deny", edit: "deny", write: "deny", bash: "deny", webfetch: "deny" });
    const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    expect(cfg.permission).toEqual({ edit: "deny", write: "deny", bash: "deny", webfetch: "deny" });
    expect(cfg.agent.build.permission).toEqual(perm);
    expect(cfg.mcp).toEqual({ github: { enabled: false }, memory: { enabled: false } });
    expect(cfg).toMatchObject({ share: "disabled", autoupdate: false });
    expect(env).toMatchObject({ OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1" });
  });

  it("asking about a project re-allows reading only inside its folders (.env stays closed)", () => {
    const posix = JSON.parse(opencodeRunEnv({ workspace: ["/code/acme/", "/code/lib"] }).OPENCODE_PERMISSION);
    expect(posix.external_directory).toEqual({ "*": "deny", "/code/acme/*": "allow", "/code/lib/*": "allow" });
    expect(posix.read).toMatchObject({ "*": "allow", "*.env": "deny" });
    expect(posix).toMatchObject({ grep: "allow", glob: "allow", bash: "deny", edit: "deny", write: "deny" });
    const win = JSON.parse(opencodeRunEnv({ workspace: ["C:\\code\\acme"], sep: "\\" }).OPENCODE_PERMISSION);
    expect(win.external_directory).toEqual({ "*": "deny", "C:\\code\\acme\\*": "allow" });
  });
});

describe("OpenCode output", () => {
  it("returns the text of the last assistant message; a repeated part id keeps its latest text", () => {
    const out = [
      "some log line",
      JSON.stringify({ type: "step_start", part: { messageID: "m1" } }),
      textEvent("m1", "p1", "Let me think."),
      JSON.stringify({ type: "tool_use", part: { messageID: "m1", tool: "read" } }),
      textEvent("m2", "p2", '{"answer":'),
      textEvent("m2", "p3", '"yes"}'),
      textEvent("m2", "p3", '"yes"}'),
      JSON.stringify({ type: "step_finish", part: { messageID: "m2" } }),
      "{not json",
    ].join("\n");
    expect(parseOpencodeEvents(out)).toBe('{"answer":"yes"}');
    expect(parseAgentOutput("opencode", out, null).text).toBe('{"answer":"yes"}');
  });

  it("raises error events in both shapes, with useful words", () => {
    const v1 = JSON.stringify({ type: "error", error: { name: "UnknownError", data: { message: "Unexpected server error. Check server logs for details." } } });
    expect(() => parseOpencodeEvents(v1)).toThrow(/may not be available with the providers you're signed in to/);
    const v2 = JSON.stringify({ type: "error", error: { type: "api_error", message: "429 Too Many Requests" } });
    expect(() => parseOpencodeEvents(v2)).toThrow(OUT_OF_QUOTA);
    // An answer that came through wins over a later error.
    expect(parseOpencodeEvents([textEvent("m", "p", "hi"), v1].join("\n"))).toBe("hi");
    expect(parseOpencodeEvents("")).toBe("");
  });

  it("maps provider errors to sign-in / quota / model messages", () => {
    const auth = opencodeErrorMessage({ name: "ProviderAuthError", data: { providerID: "openai", message: "Missing credentials" } });
    expect(looksSignedOut(auth)).toBe(true);
    expect(engineFailure(auth)).toBe("signed_out");
    expect(opencodeErrorMessage({ name: "APIError", data: { message: "Unauthorized", statusCode: 401 } })).toMatch(/opencode auth login/);
    const quota = opencodeErrorMessage({ name: "APIError", data: { message: "You exceeded your current quota", statusCode: 429 } });
    expect(engineFailure(quota)).toBe("quota");
    const model = opencodeErrorMessage({ name: "ProviderModelNotFoundError", data: { providerID: "openai", modelID: "gpt-9", suggestions: ["gpt-6-sol"] } });
    expect(model).toMatch(/“openai\/gpt-9”.*Did you mean gpt-6-sol\?.*Settings → Intelligence/);
    expect(opencodeErrorMessage({ name: "UnknownError", data: { message: "boom" } })).toBe("OpenCode: boom");
  });
});

describe("OpenCode probes", () => {
  it("parses `opencode auth list` through box-drawing and ANSI colours", () => {
    expect(parseOpencodeAuthList(AUTH_LIST)).toEqual({
      credentials: [{ provider: "OpenAI", type: "oauth" }, { provider: "Google", type: "api" }],
      env: [{ provider: "Amazon Bedrock", variable: "AWS_ACCESS_KEY_ID" }, { provider: "OpenRouter", variable: "OPENROUTER_API_KEY" }],
    });
  });

  it("oauth = subscription, api = API key; no credential at all is unknown, not signed out", () => {
    expect(opencodeAuth(parseOpencodeAuthList(AUTH_LIST))).toEqual({
      signedIn: true, hint: null,
      account: "OpenAI (subscription) · Google (API key) · Amazon Bedrock (API key) · OpenRouter (API key)",
    });
    const none = opencodeAuth(parseOpencodeAuthList("┌  Credentials ~/.local/share/opencode/auth.json\n│\n└  0 credentials\n"));
    expect(none.signedIn).toBeNull();
    expect(none.account).toBeNull();
    expect(none.hint).toMatch(/free models still work.*opencode auth login/);
    expect(opencodeAuth(parseOpencodeAuthList("")).signedIn).toBeNull();
  });

  it("models: subscription providers first, then API keys, then the rest; capped per provider and overall", () => {
    const catalog = [
      "opencode/big-pickle", "openrouter/a", "openrouter/b", "openrouter/c", "xai/grok-x", "openai/gpt-6-sol", "openai/gpt-6-luna",
      "google/gemini-3-pro", "amazon-bedrock/claude", "not a model", "", "openai/gpt-6-sol",
    ].join("\n");
    const list = parseOpencodeAuthList(AUTH_LIST);
    expect(parseOpencodeModels(catalog, list, { perProvider: 2, total: 50 })).toEqual([
      "openai/gpt-6-sol", "openai/gpt-6-luna", "openrouter/a", "openrouter/b", "google/gemini-3-pro", "amazon-bedrock/claude", "opencode/big-pickle", "xai/grok-x",
    ]);
    expect(parseOpencodeModels(catalog, list, { perProvider: 40, total: 3 })).toHaveLength(3);
    expect(parseOpencodeModels("opencode/big-pickle\nopencode/free-x\n")).toEqual(["opencode/big-pickle", "opencode/free-x"]);
  });

  it("MCP server names from `opencode debug config`, names only", () => {
    expect(parseOpencodeMcpNames(JSON.stringify({ mcp: { github: { type: "local", command: ["x"] }, "seq-thinking": {} }, permission: {} }))).toEqual(["github", "seq-thinking"]);
    expect(parseOpencodeMcpNames("warning\n{}")).toEqual([]);
    expect(parseOpencodeMcpNames("garbage")).toEqual([]);
  });
});
