import { describe, expect, it } from "vitest";
import {
  LineBuffer, antigravityStream, claudeStream, claudeStreamResult, commandCodeStream, deltaRouter, geminiStream, isStreamId, opencodeStream,
  parseGeminiStream, streamFeeder, streamParser, throttleLatest, type StreamParser,
} from "../agentStream";
import { agentInvocation, parseAgentOutput } from "../agentProtocol";
import { streamedAnswer } from "../partialJson";

/** Every value a parser reports while reading these lines. */
const run = (p: StreamParser, lines: string[]) => lines.map((l) => p.line(l)).filter((t): t is string => t != null);

// Recorded on this Mac (Claude Code 2.1.347, `-p --output-format stream-json --verbose --include-partial-messages`;
// ids and usage trimmed).
const CLAUDE_TEXT = [
  '{"type":"system","subtype":"init","tools":[],"model":"claude-haiku-5-5"}',
  '{"type":"stream_event","event":{"type":"message_start","message":{"model":"claude-haiku-5-5","id":"msg_1","type":"message","role":"assistant","content":[]}}}',
  '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"one two three four five"}}}',
  '{"type":"assistant","message":{"content":[{"type":"text","text":"one two three four five"}]}}',
  '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}',
  '{"type":"stream_event","event":{"type":"message_stop"}}',
  '{"type":"result","subtype":"success","is_error":false,"result":"one two three four five","stop_reason":"end_turn"}',
];
// …and with --json-schema: the answer streams as the StructuredOutput tool's partial JSON.
const CLAUDE_SCHEMA = [
  '{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_2","type":"message","role":"assistant","content":[]}}}',
  '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"StructuredOutput","input":{},"caller":{"type":"direct"}}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"answer\\": \\"one"}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":" two three four five"}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"}"}}}',
  '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_1","name":"StructuredOutput","input":{"answer":"one two three four five"}}]}}',
  '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}',
  '{"type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_1","type":"tool_result","content":"Structured output provided successfully"}]}}',
  '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null}}}',
  '{"type":"stream_event","event":{"type":"message_stop"}}',
  '{"type":"result","subtype":"success","is_error":false,"result":"{\\"answer\\":\\"one two three four five\\"}","structured_output":{"answer":"one two three four five"},"stop_reason":"tool_use"}',
];
// Command Code 1.96.2, `-p --output-format json`.
const COMMAND_CODE = [
  '{"type":"event","event":{"type":"run_start","sessionId":"s"}}',
  '{"type":"event","event":{"type":"turn_start","turnNumber":1}}',
  '{"type":"event","event":{"type":"message_start"}}',
  '{"type":"event","event":{"type":"model_request_start","model":"deepseek/deepseek-v4.1-flash-fast"}}',
  '{"type":"event","event":{"type":"text_delta","delta":"one"}}',
  '{"type":"event","event":{"type":"message_update","content":[{"type":"text","text":"one"}]}}',
  '{"type":"event","event":{"type":"text_delta","delta":" two"}}',
  '{"type":"event","event":{"type":"message_update","content":[{"type":"text","text":"one two"}]}}',
  '{"type":"event","event":{"type":"text_delta","delta":" three"}}',
  '{"type":"event","event":{"type":"message_update","content":[{"type":"text","text":"one two three"}]}}',
  '{"type":"event","event":{"type":"text_delta","delta":" four"}}',
  '{"type":"event","event":{"type":"message_update","content":[{"type":"text","text":"one two three four"}]}}',
  '{"type":"event","event":{"type":"text_delta","delta":" five"}}',
  '{"type":"event","event":{"type":"message_update","content":[{"type":"text","text":"one two three four five"}]}}',
  '{"type":"event","event":{"type":"model_request_end","model":"deepseek/deepseek-v4.1-flash-fast","stopReason":"stop"}}',
  '{"type":"event","event":{"type":"message_end","content":[{"type":"text","text":"one two three four five"}]}}',
  '{"type":"event","event":{"type":"turn_end","turnNumber":1,"hadToolCalls":false}}',
  '{"type":"result","subtype":"success","sessionId":"s","stopReason":"end_turn","durationMs":3332,"finalText":"one two three four five"}',
];
// Antigravity 1.5.28, stream-json, with --json-schema: a prose reply step, then the JSON in a later step.
const ANTIGRAVITY_SCHEMA = [
  '{"event":"init","conversation_id":"cd5035f0-c552-4f89-a379-10e8dfbbb006","init":{"tools":[]}}',
  '{"event":"step_update","step_update":{"conversation_id":"c","step_index":0,"state":"DONE","step_type":"user_input"}}',
  '{"event":"step_update","step_update":{"conversation_id":"c","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"one two thre"}}',
  '{"event":"step_update","step_update":{"conversation_id":"c","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"e four five"}}',
  '{"event":"step_update","step_update":{"conversation_id":"c","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"\\n"}}',
  '{"event":"step_update","step_update":{"conversation_id":"c","step_index":2,"state":"DONE","step_type":"user_input"}}',
  '{"event":"step_update","step_update":{"conversation_id":"c","step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"{\\"answer\\":\\"one two three four five\\"}\\n"}}',
  '{"event":"step_update","step_update":{"conversation_id":"c","step_index":4,"state":"ERROR","step_type":"finish"}}',
  '{"event":"result","result":{"conversation_id":"c","status":"SUCCESS","response":"one two three four five\\n{\\"answer\\":\\"one two three four five\\"}\\n","num_turns":2,"json_schema":{"type":"object"}}}',
];
// Gemini CLI 0.46.0 stream-json, per its source (not signed in here).
const GEMINI = [
  '{"type":"init","timestamp":"t","session_id":"s","model":"gemini-2.5-pro"}',
  '{"type":"message","timestamp":"t","role":"user","content":"Reply with the words one two three four five"}',
  '{"type":"message","timestamp":"t","role":"assistant","content":"Let me check.","delta":true}',
  '{"type":"tool_use","timestamp":"t","tool_name":"read_file","tool_id":"1","parameters":{}}',
  '{"type":"tool_result","timestamp":"t","tool_id":"1","status":"success"}',
  '{"type":"message","timestamp":"t","role":"assistant","content":"{\\"answer\\":\\"one two","delta":true}',
  '{"type":"message","timestamp":"t","role":"assistant","content":" three four five\\"}","delta":true}',
  '{"type":"result","timestamp":"t","status":"success","stats":{"total_tokens":10}}',
];
// OpenCode 1.19.0 `run --format json`: a text event per finished part.
const OPENCODE = [
  '{"type":"step_start","timestamp":1,"sessionID":"ses_1","part":{"id":"prt_0","messageID":"msg_1","type":"step-start"}}',
  '{"type":"text","timestamp":2,"sessionID":"ses_1","part":{"id":"prt_1","messageID":"msg_1","type":"text","text":"{\\"answer\\":\\"one two three four five\\"}","time":{"start":1,"end":2}}}',
  '{"type":"step_finish","timestamp":3,"sessionID":"ses_1","part":{"id":"prt_2","messageID":"msg_1","type":"step-finish"}}',
];

describe("engine delta parsers, fed recorded lines", () => {
  it("Claude Code: text deltas without a schema; the StructuredOutput partial JSON with one", () => {
    expect(run(claudeStream({ nativeSchema: false }), CLAUDE_TEXT)).toEqual(["one two three four five"]);
    const seen = run(claudeStream({ nativeSchema: true }), CLAUDE_SCHEMA);
    expect(seen).toEqual(['{"answer": "one', '{"answer": "one two three four five', '{"answer": "one two three four five"}']);
    expect(seen.map((s) => streamedAnswer(s, "answer"))).toEqual(["one", "one two three four five", "one two three four five"]);
    // With a native schema, prose around tool calls is never the answer.
    expect(run(claudeStream({ nativeSchema: true }), CLAUDE_TEXT)).toEqual([]);
  });

  it("Claude Code: the stream's result line is the same envelope the json format prints", () => {
    expect(claudeStreamResult(CLAUDE_SCHEMA.join("\n"))?.structured_output).toEqual({ answer: "one two three four five" });
    expect(parseAgentOutput("claude", CLAUDE_SCHEMA.join("\n"), null)).toEqual({ text: '{"answer":"one two three four five"}', structured: { answer: "one two three four five" } });
    expect(parseAgentOutput("claude", CLAUDE_TEXT.join("\n"), null).text).toBe("one two three four five");
    const failed = ['{"type":"system","subtype":"init"}', '{"type":"result","subtype":"error","is_error":true,"result":"Not logged in · Please run /login"}'].join("\n");
    expect(() => parseAgentOutput("claude", failed, null)).toThrow(/Not logged in/);
    expect(claudeStreamResult('{"type":"result","result":"x"}')).toBeNull(); // one line = the json format
    // Stopped before answering: said plainly, not read as an envelope.
    expect(() => parseAgentOutput("claude", CLAUDE_TEXT.slice(0, 4).join("\n"), null)).toThrow(/printed no result/);
  });

  it("Command Code: token deltas, the message_update text winning", () => {
    expect(run(commandCodeStream(), COMMAND_CODE)).toEqual(["one", "one two", "one two three", "one two three four", "one two three four five"]);
    expect(parseAgentOutput("commandcode", COMMAND_CODE.join("\n"), null).text).toBe("one two three four five");
  });

  it("Antigravity: the latest reply step — prose first, then its JSON", () => {
    const seen = run(antigravityStream(), ANTIGRAVITY_SCHEMA);
    expect(seen).toEqual(["one two thre", "one two three four five", "one two three four five\n", '{"answer":"one two three four five"}\n']);
    expect(seen.map((s) => streamedAnswer(s, "answer"))).toEqual(["one two thre", "one two three four five", "one two three four five", "one two three four five"]);
  });

  it("Gemini CLI: assistant deltas since the last tool call; the final parse and its errors", () => {
    const seen = run(geminiStream(), GEMINI);
    expect(seen).toEqual(["Let me check.", '{"answer":"one two', '{"answer":"one two three four five"}']);
    expect(parseGeminiStream(GEMINI.join("\n"))).toBe('{"answer":"one two three four five"}');
    expect(parseAgentOutput("gemini", GEMINI.join("\n"), null).text).toBe('{"answer":"one two three four five"}');
    const err = '{"type":"init","session_id":"s"}\n{"type":"result","status":"error","error":{"type":"Error","message":"Please set an Auth method"}}';
    expect(() => parseAgentOutput("gemini", err, null)).toThrow("Auth method");
    // The json format still parses as before.
    expect(parseGeminiStream(JSON.stringify({ session_id: "s", response: "Hello" }))).toBeNull();
    expect(parseAgentOutput("gemini", JSON.stringify({ session_id: "s", response: "Hello", stats: {} }), null).text).toBe("Hello");
  });

  it("OpenCode: part by part", () => {
    expect(run(opencodeStream(), OPENCODE)).toEqual(['{"answer":"one two three four five"}']);
  });

  it("only a streamed run changes the command line (Claude Code and Gemini CLI); others are as before", () => {
    const schema = { type: "object" };
    const claude = agentInvocation("claude", { system: "s", user: "u", schema, stream: true }, "/t").args;
    expect(claude.slice(0, 5)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
    expect(claude).toContain("--json-schema"); // the schema stays: the answer streams as its partial JSON
    expect(agentInvocation("claude", { system: "s", user: "u", schema }, "/t").args.slice(0, 4)).toEqual(["-p", "--output-format", "json", "--tools"]);
    expect(agentInvocation("gemini", { system: "s", user: "u", stream: true }, "/t").args.slice(0, 4)).toEqual(["-p", "", "--output-format", "stream-json"]);
    expect(agentInvocation("gemini", { system: "s", user: "u" }, "/t").args.slice(0, 4)).toEqual(["-p", "", "--output-format", "json"]);
    for (const id of ["commandcode", "opencode", "antigravity", "codex"] as const) {
      expect(agentInvocation(id, { system: "s", user: "u", schema, stream: true }, "/t").args).toEqual(agentInvocation(id, { system: "s", user: "u", schema }, "/t").args);
    }
  });

  it("which engines stream", () => {
    for (const id of ["claude", "commandcode", "antigravity", "gemini", "opencode"] as const) expect(streamParser(id, { nativeSchema: false })).not.toBeNull();
    for (const id of ["codex", "cursor", "grok", "droid"] as const) expect(streamParser(id, { nativeSchema: false })).toBeNull();
  });

  it("lines split across chunks are put back together (multi-byte text included)", () => {
    const got: string[] = [];
    const feed = streamFeeder(commandCodeStream(), (t) => got.push(t));
    const all = COMMAND_CODE.slice(0, 6).join("\n").replace('"one"', '"नमस्ते"') + "\n";
    for (let i = 0; i < all.length; i += 7) feed(all.slice(i, i + 7));
    expect(got).toEqual(["नमस्ते", "one"]);
    const lb = new LineBuffer();
    expect(lb.push("a\nb")).toEqual(["a"]);
    expect(lb.push("c\n")).toEqual(["bc"]);
  });
});

describe("main → window delta channel", () => {
  /** Manual clock + timers. */
  function clock() {
    let now = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let id = 0;
    return {
      t: { now: () => now, set: (fn: () => void, ms: number) => { timers.set(++id, { at: now + ms, fn }); return id; }, clear: (h: unknown) => { timers.delete(h as number); } },
      advance(ms: number) {
        now += ms;
        for (const [k, v] of [...timers]) if (v.at <= now) { timers.delete(k); v.fn(); }
      },
      get pending() { return timers.size; },
    };
  }

  it("sends the latest text at most every 50 ms; a reset goes at once and drops what was waiting; close stops it", () => {
    const c = clock();
    const sent: string[] = [];
    const ch = throttleLatest((t) => sent.push(t), 50, c.t);
    ch.push("a");             // first one goes at once
    ch.push("ab"); ch.push("abc");
    expect(sent).toEqual(["a"]);
    c.advance(50);
    expect(sent).toEqual(["a", "abc"]);
    ch.push("abcd");
    ch.push("");              // a retry starts over
    expect(sent).toEqual(["a", "abc", ""]);
    c.advance(100);
    expect(sent).toEqual(["a", "abc", ""]);
    ch.push("x");
    ch.push("xy");
    ch.close();
    c.advance(100);
    expect(sent).toEqual(["a", "abc", "", "x"]);
    expect(c.pending).toBe(0);
    ch.push("late");
    expect(sent.at(-1)).toBe("x");
  });

  it("the preload routes each run's text to its own callback, and forgets finished runs", () => {
    const r = deltaRouter();
    const a: string[] = [], b: string[] = [];
    const ra = r.open((t) => a.push(t)), rb = r.open((t) => b.push(t));
    expect(ra).not.toBe(rb);
    expect(isStreamId(ra)).toBe(true);
    r.dispatch({ rid: ra, text: "one" });
    r.dispatch({ rid: rb, text: "two" });
    r.dispatch({ rid: "nope", text: "x" });
    r.dispatch(null);
    r.dispatch({ rid: ra, text: 5 });
    r.close(ra);
    r.dispatch({ rid: ra, text: "after" });
    expect(a).toEqual(["one"]);
    expect(b).toEqual(["two"]);
    expect(r.size).toBe(1);
    expect(isStreamId("../../etc")).toBe(false);
  });
});
