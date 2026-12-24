import { describe, it, expect, beforeEach, vi } from "vitest";

// Fallback rules: an engine's own failure moves the job on (Auto: the next ready engine; an explicit pick:
// only engines enabled in Settings), a bad request doesn't, screenshots only go to engines that see.
type Fail = string | null;
let fails: Record<string, Fail> = {};
let detected: any[] = [];
let enabledEngines: string[] | null = null;
const calls: { id: string; req: any }[] = [];
const events: any[] = [];

const ready = (id: string, signedIn: boolean | null = true, extra: object = {}) => ({ id, label: id, installed: true, signedIn, ...extra });

async function load() {
  vi.resetModules();
  (globalThis as any).sutraDesktop = {
    isDesktop: true, platform: "darwin",
    prefs: { get: async () => ({ enabledEngines }) },
    ai: {
      detect: async () => detected,
      run: async (id: string, req: any) => {
        calls.push({ id, req });
        const f = fails[id];
        if (f) throw new Error(`Error invoking remote method 'sutra:ai:run': Error: ${f}`);
        return { text: "{}", json: { by: id } };
      },
    },
  };
  return import("../agentProvider");
}

beforeEach(() => {
  fails = {}; detected = []; enabledEngines = null; calls.length = 0; events.length = 0;
  (globalThis as any).window = new EventTarget(); // node has EventTarget/CustomEvent, not window
});

const ids = () => calls.map((c) => c.id);

describe("explicit pick", () => {
  it("falls back on a sign-in failure, a timeout or a wrong-shaped answer — to enabled engines only", async () => {
    detected = [ready("claude"), ready("codex"), ready("gemini")];
    enabledEngines = ["claude", "gemini"];
    fails = { claude: "Claude Code isn't signed in. Run “claude auth login” in a terminal, then retry." };
    const { AgentProvider } = await load();
    const p = new AgentProvider("claude", () => null);
    expect(await p.extract({}, "s", "u")).toEqual({ by: "gemini" });
    expect(ids()).toEqual(["claude", "gemini"]);
    expect(p.lastEngine).toBe("gemini");
    expect(p.lastUse?.notice).toBe("Written with Gemini CLI — Claude Code isn't signed in");

    calls.length = 0;
    fails = { claude: "Claude Code took too long to answer." };
    await p.extract({}, "s", "u");
    calls.length = 0;
    fails = { claude: "Claude Code returned notes in the wrong shape (answer: required). Try again…" };
    expect(await p.extract({}, "s", "u")).toEqual({ by: "gemini" });
    expect(ids()).toEqual(["claude", "gemini"]);
  });

  it("no list chosen = no fallback, as before", async () => {
    detected = [ready("claude"), ready("codex")];
    fails = { claude: "Claude Code failed: usage limit reached" };
    const { AgentProvider } = await load();
    await expect(new AgentProvider("claude", () => null).extract({}, "s", "u")).rejects.toThrow(/usage limit/);
    expect(ids()).toEqual(["claude"]);
  });

  it("doesn't fall back on a request that would fail everywhere", async () => {
    detected = [ready("claude"), ready("codex")];
    enabledEngines = ["claude", "codex"];
    fails = { claude: "Couldn't read the meeting's screenshots." };
    const { AgentProvider } = await load();
    await expect(new AgentProvider("claude", () => null).extract({}, "s", "u")).rejects.toThrow(/screenshots/);
    expect(ids()).toEqual(["claude"]);
  });

  it("throws the chosen engine's error when every engine fails", async () => {
    detected = [ready("claude"), ready("codex")];
    enabledEngines = ["claude", "codex"];
    fails = { claude: "Claude Code failed: usage limit reached", codex: "Codex isn't signed in." };
    const { AgentProvider } = await load();
    await expect(new AgentProvider("claude", () => null).extract({}, "s", "u")).rejects.toThrow(/Claude Code failed: usage limit/);
    expect(ids()).toEqual(["claude", "codex"]);
  });

  it("screenshot jobs only fall back to engines that can see; skips engines main says just failed", async () => {
    detected = [ready("claude"), ready("commandcode"), ready("codex", true, { unavailable: { until: Date.now() + 60000, why: "quota", message: "Codex: quota" } }), ready("gemini")];
    enabledEngines = ["claude", "commandcode", "codex", "gemini"];
    fails = { claude: "Claude Code reported an error." };
    const { AgentProvider } = await load();
    const images = { session: 1, frames: [{ name: "f1", label: "S01" }] };
    expect(await new AgentProvider("claude", () => null).extract({}, "s", "u", { images })).toEqual({ by: "gemini" });
    expect(ids()).toEqual(["claude", "gemini"]);
  });
});

describe("Auto", () => {
  it("moves to the next ready engine in detect order (signed in for sure first) and announces it", async () => {
    detected = [ready("claude"), ready("cursor", null), ready("codex"), { id: "grok", installed: false, signedIn: null }];
    fails = { claude: "Claude Code failed: You've hit your usage limit" };
    const { AgentProvider, AI_ENGINE_EVENT } = await load();
    window.addEventListener(AI_ENGINE_EVENT, (e) => events.push((e as CustomEvent).detail));
    const p = new AgentProvider(null, () => null);
    expect(await p.chat({}, "s", "u")).toEqual({ by: "codex" });
    expect(ids()).toEqual(["claude", "codex"]);
    expect(events.at(-1)).toMatchObject({ engine: "codex", requested: "claude", failed: [{ id: "claude", why: "quota" }] });
    expect(events.at(-1).notice).toBe("Written with Codex — Claude Code was out of quota");
  });

  it("starts on an engine that hasn't just failed", async () => {
    detected = [ready("claude", true, { unavailable: { until: Date.now() + 60000, why: "timeout", message: "Claude Code took too long" } }), ready("codex")];
    const { AgentProvider } = await load();
    await new AgentProvider(null, () => null).extract({}, "s", "u");
    expect(ids()).toEqual(["codex"]);
  });
});

describe("priority", () => {
  it("an Ask is interactive; extraction is background unless asked; clean-up and translation are background", async () => {
    detected = [ready("claude")];
    const { AgentProvider } = await load();
    const p = new AgentProvider("claude", () => null);
    await p.chat({}, "s", "u");
    await p.extract({}, "s", "u");
    await p.extract({}, "s", "u", { priority: "interactive" });
    await p.refine(["a"]);
    await p.translate(["b"]);
    expect(calls.map((c) => c.req.priority)).toEqual(["interactive", "background", "interactive", "background", "background"]);
  });
});

describe("withPriority", () => {
  it("marks every call through a wrapper, without overriding a call that says otherwise", async () => {
    detected = [ready("claude")];
    const { AgentProvider } = await load();
    const { withPriority } = await import("../provider");
    const p = new AgentProvider("claude", () => null);
    // A pass-through wrapper, like ComposedProvider.
    const wrapped = { id: p.id, extract: (s: object, sys: string, u: string, o?: any) => p.extract(s, sys, u, o), chat: (s: object, sys: string, u: string, sc?: any) => p.chat(s, sys, u, sc), refine: (t: string[], o?: any) => p.refine(t, o) } as any;
    const bg = withPriority(wrapped, "background");
    await bg.chat({}, "s", "u", null);
    await withPriority(wrapped, "interactive").extract({}, "s", "u");
    await withPriority(wrapped, "interactive").refine(["a"], { mode: "english" });
    await bg.extract({}, "s", "u", { priority: "interactive" });
    expect(calls.map((c) => c.req.priority)).toEqual(["background", "interactive", "interactive", "interactive"]);
    expect(bg.id).toBe("agent:claude");
  });
});
