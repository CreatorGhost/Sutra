import { beforeEach, describe, expect, it, vi } from "vitest";
import { withPriority } from "../provider";

// A chat answer streams through AgentProvider: only the answer text shows (never raw JSON), and when an
// engine fails and the next one takes over, the text written so far is cleared first.
type Script = { deltas: string[]; fail?: string; json?: unknown };
let scripts: Record<string, Script> = {};
const calls: { id: string; streamed: boolean }[] = [];

const ready = (id: string) => ({ id, label: id, installed: true, signedIn: true });
const SCHEMA = { name: "grounded_answer", strict: true, schema: { type: "object", properties: { answer: { type: "string" }, supported: { type: "boolean" } }, required: ["answer", "supported"] } };

async function load() {
  vi.resetModules();
  (globalThis as any).sutraDesktop = {
    isDesktop: true, platform: "darwin",
    prefs: { get: async () => ({ enabledEngines: ["claude", "commandcode"] }) },
    ai: {
      detect: async () => [ready("claude"), ready("commandcode")],
      run: async (id: string, _req: unknown, onDelta?: (raw: string) => void) => {
        calls.push({ id, streamed: typeof onDelta === "function" });
        const s = scripts[id];
        for (const d of s.deltas) onDelta?.(d);
        if (s.fail) throw new Error(`Error invoking remote method 'sutra:ai:run': Error: ${s.fail}`);
        return { text: JSON.stringify(s.json), json: s.json };
      },
    },
  };
  return import("../agentProvider");
}

beforeEach(() => {
  scripts = {}; calls.length = 0;
  (globalThis as any).window = new EventTarget();
});

describe("streamed chat answers", () => {
  it("show only the answer text as it grows", async () => {
    scripts = { claude: { deltas: ['{"ans', '{"answer": "We ship', '{"answer": "We ship Friday", "supp'], json: { answer: "We ship Friday", supported: true } } };
    const { AgentProvider } = await load();
    const seen: string[] = [];
    const out = await new AgentProvider("claude", () => null).chat(SCHEMA, "s", "u", { onDelta: (t) => seen.push(t) });
    expect(seen).toEqual(["We ship", "We ship Friday"]);
    expect(out).toEqual({ answer: "We ship Friday", supported: true });
  });

  it("an engine that fails mid-answer: its text is cleared before the next engine streams", async () => {
    scripts = {
      claude: { deltas: ['{"answer": "Half an ans'], fail: "Claude Code failed: usage limit reached" },
      commandcode: { deltas: ['{"answer": "From the', '{"answer": "From the other engine"}'], json: { answer: "From the other engine", supported: true } },
    };
    const { AgentProvider } = await load();
    const seen: string[] = [];
    const p = withPriority(new AgentProvider("claude", () => null), "interactive"); // the scope survives withPriority
    const out = await p.chat(SCHEMA, "s", "u", { onDelta: (t) => seen.push(t) });
    expect(calls.map((c) => c.id)).toEqual(["claude", "commandcode"]);
    expect(seen).toEqual(["Half an ans", "", "From the", "From the other engine"]);
    expect(out.answer).toBe("From the other engine");
  });

  it("a failure everywhere leaves nothing half-written; no watcher = the bridge is called as before", async () => {
    scripts = { claude: { deltas: ['{"answer": "Some'], fail: "Couldn't read the meeting's screenshots." } };
    const { AgentProvider } = await load();
    const seen: string[] = [];
    await expect(new AgentProvider("claude", () => null).chat(SCHEMA, "s", "u", { onDelta: (t) => seen.push(t) })).rejects.toThrow(/screenshots/);
    expect(seen).toEqual(["Some", ""]);
    scripts = { claude: { deltas: [], json: { answer: "x", supported: true } } };
    calls.length = 0;
    await new AgentProvider("claude", () => null).chat(SCHEMA, "s", "u");
    expect(calls).toEqual([{ id: "claude", streamed: false }]);
  });
});
