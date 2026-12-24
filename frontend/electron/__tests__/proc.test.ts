import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { escapeWindowsShellArg, findExecutable, knownCliDirs, parseCmdShim, resolveSpawn, windowsPathExts } from "../proc";

const shim = (name: string) => readFileSync(join(__dirname, "fixtures", "shims", name), "utf8");
const NPM = "C:\\Users\\me\\AppData\\Roaming\\npm";

describe("Windows .cmd shims", () => {
  it("parses npm's cmd-shim (node script), its .exe form, and pnpm's older form", () => {
    expect(parseCmdShim(shim("npm-claude.cmd"))).toEqual({ script: "node_modules\\@anthropic-ai\\claude-code\\cli.js", node: true });
    expect(parseCmdShim(shim("npm-exe-target.cmd"))).toEqual({ script: "node_modules\\@openai\\codex\\vendor\\codex.exe", node: false });
    expect(parseCmdShim(shim("pnpm-gemini.cmd"))).toEqual({ script: "..\\@google\\gemini-cli\\bundle\\gemini.js", node: true });
    expect(parseCmdShim(shim("custom.cmd"))).toBeNull();
  });

  const files = new Map<string, string>([
    [`${NPM}\\claude.cmd`, shim("npm-claude.cmd")],
    [`${NPM}\\codex.cmd`, shim("npm-exe-target.cmd")],
    [`${NPM}\\tool.cmd`, shim("custom.cmd")],
  ]);
  const exists = new Set([
    `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`,
    `${NPM}\\node_modules\\@openai\\codex\\vendor\\codex.exe`,
  ]);
  const base = { platform: "win32" as const, readFile: (p: string) => { const c = files.get(p); if (c == null) throw new Error("ENOENT"); return c; }, fileExists: (p: string) => exists.has(p) };
  const args = ["-p", "--json-schema", '{"type":"object"}', "--settings", "a&b|c%PATH%"];

  it("runs a node shim as `node <script>` — no cmd.exe, arguments untouched", () => {
    expect(resolveSpawn(`${NPM}\\claude.cmd`, args, { ...base, nodePath: "C:\\Program Files\\nodejs\\node.exe" }))
      .toEqual({ command: "C:\\Program Files\\nodejs\\node.exe", args: [`${NPM}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`, ...args], shell: false });
  });
  it("prefers a node.exe next to the shim, else Electron as Node", () => {
    const withBundled = { ...base, fileExists: (p: string) => exists.has(p) || p === `${NPM}\\node.exe` };
    expect(resolveSpawn(`${NPM}\\claude.cmd`, ["x"], withBundled).command).toBe(`${NPM}\\node.exe`);
    expect(resolveSpawn(`${NPM}\\claude.cmd`, ["x"], { ...base, nodePath: null, execPath: "C:\\Sutra\\Sutra.exe" }))
      .toEqual({ command: "C:\\Sutra\\Sutra.exe", args: [`${NPM}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`, "x"], shell: false, env: { ELECTRON_RUN_AS_NODE: "1" } });
  });
  it("starts an .exe shim target directly", () => {
    expect(resolveSpawn(`${NPM}\\codex.cmd`, ["exec", "-"], base)).toEqual({ command: `${NPM}\\node_modules\\@openai\\codex\\vendor\\codex.exe`, args: ["exec", "-"], shell: false });
  });
  it("falls back to cmd.exe only for unknown shims, with every argument escaped", () => {
    const r = resolveSpawn(`${NPM}\\tool.cmd`, ["a&b", 'say "hi"'], base);
    expect(r.shell).toBe(true);
    expect(r.args).toEqual(["^\"a^&b^\"", '^"say^ \\^"hi\\^"^"']);
  });
  it("leaves .exe and non-Windows binaries alone", () => {
    expect(resolveSpawn("C:\\x\\claude.exe", ["-p"], base)).toEqual({ command: "C:\\x\\claude.exe", args: ["-p"], shell: false });
    expect(resolveSpawn("/usr/local/bin/claude", ["-p"], { platform: "darwin" })).toEqual({ command: "/usr/local/bin/claude", args: ["-p"], shell: false });
  });
  it("escapes cmd metacharacters like cross-spawn", () => {
    expect(escapeWindowsShellArg("plain")).toBe('^"plain^"');
    expect(escapeWindowsShellArg("%PATH%")).toBe('^"^%PATH^%^"');
    expect(escapeWindowsShellArg("trail\\")).toBe('^"trail\\\\^"');
  });
});

describe("finding CLIs", () => {
  it("Windows: PATHEXT order, never the bare npm sh-script", () => {
    const present = new Set(["C:\\npm\\claude", "C:\\npm\\claude.cmd", "C:\\bin\\claude.exe"]);
    const o = { platform: "win32" as const, pathValue: "C:\\npm;\"C:\\bin\"", pathext: [".COM", ".EXE", ".BAT", ".CMD"], fileExists: (p: string) => present.has(p) };
    expect(findExecutable("claude", o)).toBe("C:\\npm\\claude.cmd");
    expect(findExecutable("claude", { ...o, pathValue: "C:\\bin;C:\\npm" })).toBe("C:\\bin\\claude.exe");
    expect(findExecutable("claude.exe", o)).toBe("C:\\bin\\claude.exe");
    expect(findExecutable("gemini", o)).toBeNull();
  });
  it("POSIX: needs the executable bit", () => {
    const o = { platform: "darwin" as const, pathValue: "/a:/b", fileExists: (p: string) => p === "/a/grok" || p === "/b/grok", canExec: (p: string) => p === "/b/grok" };
    expect(findExecutable("grok", o)).toBe("/b/grok");
  });
  it("PATHEXT parsing and known install dirs", () => {
    expect(windowsPathExts({ PATHEXT: ".com;.EXE;bat;;.CMD;.exe" })).toEqual([".COM", ".EXE", ".BAT", ".CMD"]);
    expect(windowsPathExts({})).toEqual([".COM", ".EXE", ".BAT", ".CMD"]);
    const dirs = knownCliDirs("win32", { APPDATA: "C:\\Users\\me\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", USERPROFILE: "C:\\Users\\me" }, "C:\\Users\\me");
    expect(dirs).toContain(NPM);
    expect(dirs).toContain("C:\\Users\\me\\.local\\bin");
    expect(knownCliDirs("darwin", {}, "/Users/me")).toContain("/opt/homebrew/bin");
    // OpenCode's curl installer puts it in ~/.opencode/bin.
    expect(knownCliDirs("darwin", {}, "/Users/me")).toContain("/Users/me/.opencode/bin");
    expect(dirs).toContain("C:\\Users\\me\\.opencode\\bin");
  });

  it("covers every official install method's folder (native installers, npm managers, brew, scoop, winget)", () => {
    const win = knownCliDirs("win32", { APPDATA: "C:\\Users\\me\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", USERPROFILE: "C:\\Users\\me", ProgramData: "C:\\ProgramData" }, "C:\\Users\\me");
    for (const d of [
      "C:\\Users\\me\\AppData\\Local\\agy\\bin", // Antigravity
      "C:\\Users\\me\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin", // Codex's installer
      "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links", // winget
      "C:\\Users\\me\\.grok\\bin", "C:\\Users\\me\\bin", // Grok, Droid
      "C:\\Users\\me\\scoop\\shims", "C:\\ProgramData\\chocolatey\\bin", "C:\\Users\\me\\AppData\\Roaming\\fnm\\aliases\\default",
    ]) expect(win).toContain(d);
    const mac = knownCliDirs("darwin", { NVM_BIN: "/Users/me/.nvm/versions/node/v22.1.0/bin" }, "/Users/me");
    for (const d of ["/Users/me/.local/bin", "/Users/me/.claude/local", "/Users/me/.grok/bin", "/Users/me/.volta/bin",
      "/Users/me/Library/Application Support/fnm/aliases/default/bin", "/Users/me/.nvm/versions/node/v22.1.0/bin"]) expect(mac).toContain(d);
    expect(knownCliDirs("linux", {}, "/home/me")).toEqual(expect.arrayContaining(["/home/linuxbrew/.linuxbrew/bin", "/home/me/.local/share/fnm/aliases/default/bin"]));
  });
});

describe("killing a timed-out CLI", () => {
  it.skipIf(process.platform === "win32")("takes down what it spawned too, and doesn't wait on their open pipes", async () => {
    const { runProcess } = await import("../proc");
    // A "CLI" that starts a grandchild holding stdout open, prints its pid, and hangs.
    const script = "sleep 30 & echo $!; wait";
    const t0 = Date.now();
    const r = await runProcess("/bin/sh", ["-c", script], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(6000);
    const grandchild = Number(r.stdout.trim());
    expect(grandchild).toBeGreaterThan(0);
    await new Promise((res) => setTimeout(res, 200));
    let alive = true;
    try { process.kill(grandchild, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  }, 20000);
});

describe("Windows PATH from the registry (Refresh finds a CLI installed while Sutra runs)", () => {
  it("reads Path from reg query output and expands %VAR% like Windows", async () => {
    const { parseRegQueryValue, expandWindowsEnv } = await import("../proc");
    const user = [
      "",
      "HKEY_CURRENT_USER\\Environment",
      "    Path    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Program Files\\nodejs;%UNKNOWN_VAR%\\bin",
      "",
    ].join("\r\n");
    const raw = parseRegQueryValue(user, "path");
    expect(raw).toBe("%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Program Files\\nodejs;%UNKNOWN_VAR%\\bin");
    expect(expandWindowsEnv(raw!, { UserProfile: "C:\\Users\\me" }))
      .toBe("C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Program Files\\nodejs;%UNKNOWN_VAR%\\bin");
    expect(parseRegQueryValue("    Path    REG_SZ    C:\\Windows\\system32;C:\\Windows", "Path")).toBe("C:\\Windows\\system32;C:\\Windows");
    expect(parseRegQueryValue("ERROR: The system was unable to find the specified registry key or value.", "Path")).toBeNull();
  });
});

describe("Windows command-line limits", () => {
  it("refuses what cmd.exe (8191) or CreateProcess (32767) would cut short, with a clear reason", async () => {
    const { checkWindowsCommandLine, windowsCommandLineLength, CMD_LINE_MAX } = await import("../proc");
    const schema = JSON.stringify({ type: "object", properties: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`field${i}`, { type: "string" }])) });
    const viaCmd = resolveSpawn(`${NPM}\\tool.cmd`, ["-p", "--json-schema", schema], { platform: "win32", readFile: () => "@echo off", fileExists: () => false });
    expect(viaCmd.shell).toBe(true);
    expect(windowsCommandLineLength(viaCmd)).toBeGreaterThan(CMD_LINE_MAX);
    expect(() => checkWindowsCommandLine(viaCmd, "tool.cmd")).toThrow(/8191 characters/);
    // The same request started directly (an npm shim Sutra reads, or an .exe) fits.
    const direct = { command: "C:\\Program Files\\nodejs\\node.exe", args: ["cli.js", "-p", "--json-schema", schema], shell: false };
    expect(() => checkWindowsCommandLine(direct, "claude.cmd")).not.toThrow();
    expect(() => checkWindowsCommandLine({ ...direct, args: ["x".repeat(40000)] }, "claude.exe")).toThrow(/longer than Windows allows/);
    expect(() => checkWindowsCommandLine({ ...viaCmd, args: ["two\nlines"] }, "tool.cmd")).toThrow(/started safely/);
  });
});

describe("CLI output decoding", () => {
  it("keeps a multi-byte character that arrives split across two reads", async () => {
    const { runProcess } = await import("../proc");
    // "हिंदी" (UTF-8: 15 bytes); the first write ends in the middle of "ि".
    const script = "const b=Buffer.from('हिंदी');process.stdout.write(b.subarray(0,4));setTimeout(()=>{process.stdout.write(b.subarray(4));process.stderr.write(b.subarray(0,5));setTimeout(()=>process.stderr.write(b.subarray(5)),80)},80)";
    const r = await runProcess(process.execPath, ["-e", script], { timeoutMs: 20000 });
    expect(r.stdout).toBe("हिंदी");
    expect(r.stderr).toBe("हिंदी");
  }, 30000);

  it("hands each decoded stdout chunk to a watcher as it arrives, and a failing watcher can't break the run", async () => {
    const { runProcess } = await import("../proc");
    const script = "const b=Buffer.from('हिंदी');process.stdout.write(b.subarray(0,4));setTimeout(()=>process.stdout.write(b.subarray(4)),80)";
    const chunks: string[] = [];
    const r = await runProcess(process.execPath, ["-e", script], { timeoutMs: 20000, onStdout: (c) => { chunks.push(c); throw new Error("viewer bug"); } });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.join("")).toBe("हिंदी");
    expect(r.stdout).toBe("हिंदी");
    expect(r.code).toBe(0);
  }, 30000);
});
