// Antigravity (`agy`) engine: invocation, read-only settings, stream-json output, errors, and the probe
// parsers. Fixtures are shaped like agy 1.5.28's real output (ids and e-mails replaced).
import { describe, it, expect } from "vitest";
import {
  AGENTS, agentBinaries, agentInvocation, antigravityConversationId, antigravityErrorMessage, antigravityInput, antigravitySettings, buildAgentPrompt,
  engineFailure, installCommand, looksSignedOut, OUT_OF_QUOTA, parseAgentOutput, parseAntigravityOutput,
} from "../agentProtocol";
import { parseAntigravityLoginStatus, parseAntigravityModels, parseAntigravityUsage, versionAtLeast } from "../engineProbes";

const CID = "9ec58bfd-4d67-4f5e-83a5-9d907e9c6b1f";
const init = JSON.stringify({ event: "init", conversation_id: CID, init: { model: "gemini-4-hydrogen-low", cwd: "/t", tools: ["view_file", "write_to_file"], permission_mode: "request-review" } });
const step = (i: number, type: string, state: string, text: string) =>
  JSON.stringify({ event: "step_update", step_update: { conversation_id: CID, step_index: i, state, step_type: type, text_delta: text } });
const result = (r: Record<string, unknown>) => JSON.stringify({ event: "result", result: { conversation_id: CID, duration_seconds: 3.2, num_turns: 1, usage: {}, ...r } });
const schema = { type: "object", properties: { owner: { type: "string" } }, required: ["owner"], additionalProperties: false };

describe("Antigravity invocation", () => {
  it("is registered with its installers, `agy login`, and screenshots through its read tool", () => {
    expect(AGENTS.antigravity).toMatchObject({ label: "Antigravity", vendor: "Google", protocol: "print", nativeSchema: true, vision: "read", signIn: "agy login" });
    expect(agentBinaries("antigravity", "win32")).toEqual(["agy"]);
    expect(installCommand("antigravity", "darwin")).toBe("curl -fsSL https://antigravity.google/cli/install.sh | bash");
    expect(installCommand("antigravity", "win32")).toBe("irm https://antigravity.google/cli/install.ps1 | iex");
  });

  it("stream-json in and out, sandboxed, slash commands off, read-only settings; model and schema file when given", () => {
    const plain = agentInvocation("antigravity", { system: "s", user: "u" }, "/t");
    expect(plain.args).toEqual(["--input-format", "stream-json", "--output-format", "stream-json", "--sandbox", "--disable-slash-commands",
      "--settings", JSON.stringify(antigravitySettings())]);
    expect(plain.schemaFile).toBeUndefined();
    const inv = agentInvocation("antigravity", { system: "s", user: "u", schema, model: "gemini-4-hydrogen-low" }, "/t");
    expect(inv.args.slice(-4)).toEqual(["--model", "gemini-4-hydrogen-low", "--json-schema", "/t/schema.json"]);
    expect(inv.schemaFile).toBe("/t/schema.json");
    expect(agentInvocation("antigravity", { system: "s", user: "u", schema }, "C:\\t", "\\").schemaFile).toBe("C:\\t\\schema.json");
    // Never auto-approve, never a prompt in argv (no -p), never the user's saved Auto mode.
    for (const a of [plain.args, inv.args]) {
      expect(a).not.toContain("--dangerously-skip-permissions");
      expect(a).not.toContain("-p");
      expect(a.join(" ").length).toBeLessThan(600);
    }
    expect(() => agentInvocation("antigravity", { system: "s", user: "u", imageFiles: ["/t/S01.jpg"] }, "/t")).not.toThrow();
  });

  it("denies commands, writes, the web and MCP; default mode; reading a project only inside its folders", () => {
    expect(antigravitySettings()).toEqual({
      agentMode: "", toolPermission: "request-review",
      permissions: { deny: ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"] },
    });
    const ws = antigravitySettings(["/code/acme/", "C:\\code\\lib\\"]) as any;
    expect(ws.permissions.allow).toEqual(["read_file(/code/acme)", "read_file(C:\\code\\lib)"]);
    expect(ws.permissions.deny).toContain("write_file(*)");
    // The folders are never added as workspace folders (their .agents config would load).
    expect(agentInvocation("antigravity", { system: "s", user: "u", workspace: ["/code/acme"] }, "/t").args).not.toContain("--add-dir");
  });

  it("the prompt goes on stdin as one `user` event line, however long", () => {
    const prompt = buildAgentPrompt({ system: "Summarize.", user: `line one\n"quoted"\n${"x".repeat(300000)}` }, false);
    const input = antigravityInput(prompt);
    expect(input.endsWith("\n")).toBe(true);
    expect(input.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(input)).toEqual({ event: "user", message: { content: prompt } });
  });
});

describe("Antigravity output", () => {
  it("returns the result's response (stream-json, as run on 1.5.28)", () => {
    const out = [init, step(0, "user_input", "DONE", ""), step(1, "agent_response", "ACTIVE", "Asha and Ben agreed to s"),
      step(1, "agent_response", "DONE", "hip the beta on Friday.\n"), result({ status: "SUCCESS", response: "Asha and Ben agreed to ship the beta on Friday.\n" }), ""].join("\n");
    expect(parseAgentOutput("antigravity", out, null)).toEqual({ text: "Asha and Ben agreed to ship the beta on Friday.", structured: undefined });
    expect(antigravityConversationId(out)).toBe(CID);
  });

  it("takes structured_output when --json-schema produced it, else the JSON of the last reply step (finish refused)", () => {
    const ok = result({ status: "SUCCESS", response: '{"owner":"Ben"}\n', json_schema: schema, structured_output: { owner: "Ben" } });
    expect(parseAntigravityOutput(ok).structured).toEqual({ owner: "Ben" });
    // 1.5.28 with a user hook answering "ask": the finish tool is soft-denied, the JSON is only in the text.
    const refused = [init, step(1, "agent_response", "DONE", "**Owner:** Ben [login bug]\n"), step(2, "user_input", "DONE", ""),
      step(3, "agent_response", "DONE", '{"owner":"Ben"}\n'), step(4, "finish", "ERROR", ""),
      result({ status: "SUCCESS", response: '**Owner:** Ben [login bug]\n{"owner":"Ben"}\n', json_schema: schema, denied_actions: [{ action: "custom", display_name: "Finish" }] })].join("\n");
    expect(parseAntigravityOutput(refused)).toEqual({ text: '**Owner:** Ben [login bug]\n{"owner":"Ben"}', structured: { owner: "Ben" } });
    // Without a schema the reply steps are never parsed as JSON.
    expect(parseAntigravityOutput([step(1, "agent_response", "DONE", '{"a":1}'), result({ status: "SUCCESS", response: '{"a":1}' })].join("\n")).structured).toBeUndefined();
  });

  it("reads the `json` format's single envelope too", () => {
    expect(parseAntigravityOutput(JSON.stringify({ conversation_id: "", status: "SUCCESS", response: "hi\n" })).text).toBe("hi");
  });

  it("turns errors into sign-in / quota / model messages the fallback understands", () => {
    const signedOut = () => parseAntigravityOutput(result({ status: "ERROR", response: "", error: "authentication required" }));
    expect(signedOut).toThrow(/^Antigravity isn't signed in/);
    try { signedOut(); } catch (e: any) { expect(engineFailure(e.message)).toBe("signed_out"); expect(looksSignedOut(e.message)).toBe(true); }
    expect(engineFailure(antigravityErrorMessage("Error: not signed in; run 'agy login' to sign in"))).toBe("signed_out");
    const quota = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429,"retryable":false,"message":"5-hour usage limit reached"}';
    expect(() => parseAntigravityOutput([init, quota].join("\n"))).toThrow(OUT_OF_QUOTA);
    expect(engineFailure(antigravityErrorMessage("NON_RETRYABLE_QUOTA_EXCEEDED"))).toBe("quota");
    expect(antigravityErrorMessage('model "gemini-9" not found; available models: gemini-4-hydrogen-low')).toMatch(/Settings → Intelligence/);
    expect(() => parseAntigravityOutput(result({ status: "CANCELED", response: "" }))).toThrow(/^Antigravity: the run ended with CANCELED/);
    expect(() => parseAntigravityOutput("error: --print-timeout expired")).toThrow(/^Antigravity: --print-timeout expired/);
    // Nothing recognisable: main shows the end of stderr instead.
    expect(() => parseAntigravityOutput(init)).toThrow(/printed no result/);
  });

  it("only ever deletes a conversation by its UUID", () => {
    expect(antigravityConversationId(JSON.stringify({ conversation_id: "" }))).toBeNull();
    expect(antigravityConversationId('{"conversation_id":"../../x"}')).toBeNull();
    expect(antigravityConversationId("")).toBeNull();
  });
});

describe("Antigravity probes", () => {
  it("`agy login --status` (1.5.28+): exit 0 with the account, exit 1 signed out", () => {
    expect(parseAntigravityLoginStatus("Signed in as you@example.com (Google OAuth).\n", 0)).toEqual({ signedIn: true, account: "you@example.com" });
    expect(parseAntigravityLoginStatus("Error: not signed in; run 'agy login' to sign in\n", 1)).toEqual({ signedIn: false, account: null });
    expect(parseAntigravityLoginStatus("", null)).toEqual({ signedIn: null, account: null });
    expect(versionAtLeast("1.5.28", "1.5.28")).toBe(true);
    expect(versionAtLeast("1.6.0", "1.5.28")).toBe(true);
    expect(versionAtLeast("1.5.25", "1.5.28")).toBe(false);
    expect(versionAtLeast(null, "1.5.28")).toBe(false);
  });

  it("`agy models`: id and display name per tab-separated line", () => {
    const out = "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n\n";
    expect(parseAntigravityModels(out)).toEqual({
      models: ["gemini-4-hydrogen-high", "gemini-4-hydrogen-low"], defaultModel: null,
      modelNames: { "gemini-4-hydrogen-high": "Gemini 4 Hydrogen (High)", "gemini-4-hydrogen-low": "Gemini 4 Hydrogen (Low)" },
    });
    expect(parseAntigravityModels("").models).toEqual([]);
  });

  it("`agy usage --json`: the lowest remaining quota per window", () => {
    const bucket = (window: string, remaining_fraction?: number) => ({ id: window, window, ...(remaining_fraction == null ? {} : { remaining_fraction }) });
    const out = JSON.stringify({ conversation_id: "", status: "SUCCESS", response: "…", command: { name: "usage", data: { groups: [
      { name: "Gemini Models", buckets: [bucket("weekly", 0.9992), bucket("5h", 0.42)] },
      { name: "Other Models", buckets: [bucket("weekly", 0.5), bucket("5h")] },
    ] } } });
    expect(parseAntigravityUsage(out)).toEqual({ quota: "Quota left: 42% (5h), 50% (week)", signedIn: true });
    expect(parseAntigravityUsage(JSON.stringify({ status: "ERROR", error: "authentication required" }))).toEqual({ quota: null, signedIn: false });
    expect(parseAntigravityUsage("")).toEqual({ quota: null, signedIn: null });
  });
});
