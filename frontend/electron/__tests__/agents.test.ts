import { describe, it, expect, beforeEach, vi } from "vitest";
import { existsSync } from "node:fs";

// The engines and the PATH lookup are faked: these tests are about the queue, the failure memory and how
// failures are named — not about any CLI.
const runEngine = vi.fn();
const probeEngine = vi.fn();
vi.mock("../engines", () => ({ runEngine: (...a: unknown[]) => runEngine(...a), probeEngine: (...a: unknown[]) => probeEngine(...a), forgetEngineCaches: () => {} }));
vi.mock("../proc", () => ({ findBinary: async (names: string[]) => `/bin/${names[0]}`, refreshUserPath: () => {}, startsThroughCmd: async () => false }));

const { EngineLane, detectAgents, forgetEngineFailures, runAgent, setEnabledEngines } = await import("../agents");

const req = { system: "s", user: "u" };

beforeEach(() => {
  runEngine.mockReset();
  probeEngine.mockReset();
  probeEngine.mockResolvedValue({ version: "1", signedIn: true, account: null, models: [], defaultModel: null });
  setEnabledEngines(["claude", "codex"]);
});

describe("EngineLane", () => {
  it("runs one job at a time, interactive jobs ahead of waiting background ones, FIFO within a priority", async () => {
    const lane = new EngineLane();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const job = (name: string, wait?: Promise<void>) => async () => { order.push(`start ${name}`); await wait; order.push(`end ${name}`); return name; };
    const first = lane.run(0, job("bg1", gate));
    const rest = [lane.run(0, job("bg2")), lane.run(1, job("ask1")), lane.run(0, job("bg3")), lane.run(1, job("ask2"))];
    expect(lane.waiting).toBe(4);
    release();
    await Promise.all([first, ...rest]);
    expect(order.filter((o) => o.startsWith("start"))).toEqual(["start bg1", "start ask1", "start ask2", "start bg2", "start bg3"]);
    // Never two at once.
    expect(order.slice(0, 2)).toEqual(["start bg1", "end bg1"]);
  });

  it("a failed job doesn't stall the lane", async () => {
    const lane = new EngineLane();
    await expect(lane.run(0, async () => { throw new Error("x"); })).rejects.toThrow("x");
    await expect(lane.run(0, async () => 1)).resolves.toBe(1);
  });
});

describe("runAgent", () => {
  it("names the engine in every failure and turns sign-in errors into the sign-in command", async () => {
    runEngine.mockRejectedValueOnce(new Error("spawn EACCES"));
    await expect(runAgent("codex", req)).rejects.toThrow(/^Codex: spawn EACCES$/);
    runEngine.mockRejectedValueOnce(new Error("Claude Code failed: Invalid API key · Please run /login"));
    await expect(runAgent("claude", req)).rejects.toThrow(/^Claude Code isn't signed in\. Run “claude auth login”/);
    forgetEngineFailures();
  });

  it("remembers quota / sign-in / timeout failures so queued jobs fail over at once; a re-check forgets them", async () => {
    runEngine.mockRejectedValueOnce(new Error("Claude Code failed: Claude AI usage limit reached"));
    await expect(runAgent("claude", req)).rejects.toThrow(/usage limit/);
    await expect(runAgent("claude", req)).rejects.toThrow(/usage limit/);
    expect(runEngine).toHaveBeenCalledTimes(1);
    const st = (await detectAgents()).find((s) => s.id === "claude");
    expect(st?.unavailable?.why).toBe("quota");
    // Pressing Refresh forgets it.
    await detectAgents(true);
    runEngine.mockResolvedValueOnce({ text: "hello" });
    await expect(runAgent("claude", req)).resolves.toEqual({ text: "hello" });
  });

  it("a wrong-shaped answer is retried once, then named as the engine's failure (not remembered)", async () => {
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    runEngine.mockResolvedValue({ text: '{"b":1}' });
    await expect(runAgent("codex", { ...req, schema })).rejects.toThrow(/^Codex returned notes in the wrong shape/);
    expect(runEngine).toHaveBeenCalledTimes(2);
    runEngine.mockResolvedValue({ text: '{"a":"ok"}' });
    await expect(runAgent("codex", { ...req, schema })).resolves.toMatchObject({ json: { a: "ok" } });
  });

  it("streams the reply so far to the caller, and a schema retry starts the streamed text over", async () => {
    const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
    const replies = ['{"answr":"half', '{"answer":"Friday"}'];
    runEngine.mockImplementation(async (...a: any[]) => {
      const onDelta = a[6] as (t: string) => void;
      const reply = replies.shift()!;
      onDelta(reply.slice(0, 8));
      onDelta(reply);
      return { text: reply };
    });
    const seen: string[] = [];
    await expect(runAgent("codex", { ...req, schema }, (t) => seen.push(t))).resolves.toMatchObject({ json: { answer: "Friday" } });
    expect(seen).toEqual(['{"answr"', '{"answr":"half', "", '{"answer', '{"answer":"Friday"}']);
    // Without a watcher nothing is passed down (the engine runs exactly as before).
    runEngine.mockResolvedValueOnce({ text: "x" });
    await runAgent("claude", req);
    expect(runEngine.mock.calls.at(-1)?.[6]).toBeUndefined();
    runEngine.mockReset();
  });

  it("always removes the run's temp dir", async () => {
    let dir = "";
    runEngine.mockImplementationOnce(async (_id: string, _bin: string, _req: unknown, _p: string, d: string) => { dir = d; throw new Error("boom"); });
    await expect(runAgent("codex", req)).rejects.toThrow(/Codex: boom/);
    expect(dir).toBeTruthy();
    expect(existsSync(dir)).toBe(false);
  });
});

describe("detectAgents", () => {
  it("serves a cached answer and only probes the engines the user chose", async () => {
    await detectAgents(true);
    expect(probeEngine.mock.calls.map((c) => c[0])).toEqual(["claude", "codex"]);
    await detectAgents();
    expect(probeEngine).toHaveBeenCalledTimes(2);
  });
});
