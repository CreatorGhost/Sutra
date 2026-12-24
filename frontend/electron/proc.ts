// Process helpers for the main process: find user-installed CLIs and run them safely, on macOS, Windows
// and Linux.
//
// Apps launched from Finder/Dock get a minimal PATH (/usr/bin:/bin…), so `claude`, `codex`,
// `cursor-agent` and `whisper-cli` (Homebrew, npm -g, ~/.local/bin) wouldn't be found. We read the
// user's login-shell PATH once and add the usual install locations.
//
// Windows: npm installs CLIs as `.cmd` shims, which Node can only start through cmd.exe — and cmd.exe
// re-parses every argument (`&`, `|`, `%VAR%`, newlines…). So we read the shim, find the script it
// launches and run `node <script>` directly; only a shim we can't read falls back to cmd.exe, with
// every argument escaped and anything multi-line refused. Prompts never travel in argv anyway (stdin).
// PATHEXT lookup, the known-dirs list and the cmd.exe escaping are ported from ViewCode's
// packages/shared/src/shell.ts (T3 Code fork, MIT, © T3 Tools Inc.) — see THIRD_PARTY_NOTICES.md.
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, posix, win32 } from "node:path";

let cachedPath: Promise<string> | null = null;

/** The value of `name` in `reg query … /v name` output (REG_SZ or REG_EXPAND_SZ), or null. */
export function parseRegQueryValue(text: string, name: string): string | null {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s+(\S.*?)\s{2,}(REG_EXPAND_SZ|REG_SZ)\s{2,}(.*)$/i) ?? line.match(/^\s+(\S+)\s+(REG_EXPAND_SZ|REG_SZ)\s+(.*)$/i);
    if (m && m[1].toLowerCase() === name.toLowerCase()) return m[3].trim();
  }
  return null;
}

/** Expand %VAR% references the way Windows does for REG_EXPAND_SZ (names are case-insensitive; an
 *  unknown variable is left as written). */
export function expandWindowsEnv(value: string, env: NodeJS.ProcessEnv): string {
  const lower = new Map(Object.entries(env).map(([k, v]) => [k.toLowerCase(), v]));
  return value.replace(/%([^%;]+)%/g, (whole, name: string) => lower.get(name.toLowerCase()) ?? whole);
}

const MACHINE_ENV_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";

/** Windows: the PATH a NEW process would get — the machine Path then the user's, as stored in the
 *  registry — so a CLI installed while Sutra runs is found after Refresh (Sutra's own environment is
 *  the one it was started with). reg.exe prints in the console code page, so a folder with non-ASCII
 *  characters may come through garbled; those simply don't match a file, and the known install
 *  folders (built from Sutra's own environment) still cover them. */
function windowsRegistryPath(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const query = (key: string) => new Promise<string>((resolve) => {
    execFile("reg", ["query", key, "/v", "Path"], { timeout: 5000, windowsHide: true }, (_e, out) => resolve(String(out ?? "")));
  });
  return Promise.all([query(MACHINE_ENV_KEY), query("HKCU\\Environment")]).then(([machine, user]) =>
    [parseRegQueryValue(machine, "Path"), parseRegQueryValue(user, "Path")].filter((v): v is string => !!v).map((v) => expandWindowsEnv(v, env)).join(";"));
}

function loginShellPath(): Promise<string> {
  if (process.platform === "win32") return windowsRegistryPath();
  const shell = process.env["SHELL"] || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  return new Promise((resolve) => {
    execFile(shell, ["-ilc", 'printf "__SUTRA_PATH__%s__END__" "$PATH"'], { timeout: 5000 }, (_e, out) => {
      resolve(String(out ?? "").match(/__SUTRA_PATH__(.*)__END__/)?.[1] ?? "");
    });
  });
}

const readEnvPath = (env: NodeJS.ProcessEnv) => env["PATH"] ?? env["Path"] ?? env["path"] ?? "";

/** Where CLI installers put binaries when the app's inherited PATH doesn't include them. */
export function knownCliDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
  if (platform === "win32") {
    const appData = env["APPDATA"]?.trim(), local = env["LOCALAPPDATA"]?.trim(), profile = env["USERPROFILE"]?.trim() || home;
    const programData = env["ProgramData"]?.trim() || env["PROGRAMDATA"]?.trim(), nvmLink = env["NVM_SYMLINK"]?.trim();
    return [
      ...(appData ? [win32.join(appData, "npm"), win32.join(appData, "fnm", "aliases", "default")] : []),
      ...(local ? [win32.join(local, "Programs", "nodejs"), win32.join(local, "Volta", "bin"), win32.join(local, "pnpm"), win32.join(local, "cursor-agent"),
        // Antigravity's and Codex's installers, and winget's command links.
        win32.join(local, "agy", "bin"), win32.join(local, "Programs", "OpenAI", "Codex", "bin"), win32.join(local, "Microsoft", "WinGet", "Links")] : []),
      ...(nvmLink ? [nvmLink] : []), ...(programData ? [win32.join(programData, "chocolatey", "bin")] : []),
      win32.join(profile, ".local", "bin"), win32.join(profile, ".bun", "bin"), win32.join(profile, "scoop", "shims"),
      // OpenCode's, Grok's and Droid's installers.
      win32.join(profile, ".opencode", "bin"), win32.join(profile, ".grok", "bin"), win32.join(profile, "bin"),
    ];
  }
  return ["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", posix.join(home, ".local", "bin"), posix.join(home, ".npm-global", "bin"),
    posix.join(home, ".bun", "bin"), posix.join(home, ".volta", "bin"), posix.join(home, ".claude", "local"), posix.join(home, ".cursor", "bin"),
    posix.join(home, ".grok", "bin"), posix.join(home, ".factory", "bin"), posix.join(home, ".opencode", "bin"),
    // npm globals under fnm's default Node (nvm's live under a versioned folder: the login shell's PATH has them).
    posix.join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin"), posix.join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    ...(env["NVM_BIN"]?.trim() ? [env["NVM_BIN"].trim()] : [])];
}

/** The PATH to run user CLIs with (login shell PATH + current PATH + common install dirs). */
export function userPath(): Promise<string> {
  cachedPath ??= loginShellPath().then((shellPath) => {
    const parts = [...shellPath.split(delimiter), ...readEnvPath(process.env).split(delimiter), ...knownCliDirs(process.platform, process.env, homedir())]
      .map((p) => p.trim().replace(/^"+|"+$/g, "")).filter(Boolean);
    const seen = new Set<string>();
    return parts.filter((p) => { const k = process.platform === "win32" ? p.toLowerCase() : p; return !seen.has(k) && !!seen.add(k); }).join(delimiter);
  });
  return cachedPath;
}

/** Forget the resolved PATH (and where `node` is), so the next lookup reads it again — the user pressed
 *  Refresh after installing a CLI. */
export function refreshUserPath(): void {
  cachedPath = null;
  nodeOnPath = null;
}

/** PATHEXT as upper-case extensions, in the order Windows tries them. */
export function windowsPathExts(env: NodeJS.ProcessEnv): string[] {
  const parsed = String(env["PATHEXT"] ?? "").split(";").map((e) => e.trim()).filter(Boolean).map((e) => (e.startsWith(".") ? e : `.${e}`).toUpperCase());
  return parsed.length ? [...new Set(parsed)] : [".COM", ".EXE", ".BAT", ".CMD"];
}

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
const isExecutable = (p: string) => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } };

/** First match for `name` on `pathValue`. On Windows only PATHEXT extensions count (a bare `claude`
 *  next to `claude.cmd` is npm's sh script for Git Bash, not something we can start). */
export function findExecutable(name: string, o: { platform: NodeJS.Platform; pathValue: string; pathext?: string[]; fileExists?: (p: string) => boolean; canExec?: (p: string) => boolean }): string | null {
  const win = o.platform === "win32";
  const path = win ? win32 : posix;
  const exists = o.fileExists ?? isFile;
  const exec = o.canExec ?? isExecutable;
  const exts = win ? (o.pathext ?? [".COM", ".EXE", ".BAT", ".CMD"]) : [""];
  const hasExt = win && exts.includes(path.extname(name).toUpperCase());
  const candidates = hasExt ? [name] : exts.map((e) => name + e.toLowerCase());
  for (const dir of o.pathValue.split(win ? ";" : ":").map((d) => d.trim().replace(/^"+|"+$/g, "")).filter(Boolean)) {
    for (const c of candidates) {
      const p = path.join(dir, c);
      if (exists(p) && (win || exec(p))) return p;
    }
  }
  return null;
}

/** First executable matching one of `names` on the user PATH, or null. */
export async function findBinary(names: string[]): Promise<string | null> {
  const pathValue = await userPath();
  for (const name of names) {
    const p = findExecutable(name, { platform: process.platform, pathValue, pathext: windowsPathExts(process.env) });
    if (p) return p;
  }
  return null;
}

// ---- Windows .cmd shims ------------------------------------------------------------------------------

/** What an npm/pnpm/cmd-shim `.cmd` file launches: the script (relative to the shim's folder) and
 *  whether it runs under node. Recognises both the modern `"%_prog%" "%dp0%\…\cli.js" %*` form and the
 *  older `"%~dp0\node.exe" "%~dp0\…\cli.js" %*` / `node "%~dp0\…" %*` forms. */
export function parseCmdShim(content: string): { script: string; node: boolean } | null {
  const lines = content.split(/\r?\n/).filter((l) => /%\*/.test(l));
  for (const line of lines.reverse()) {
    const quoted = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    const target = quoted.find((q) => /^%~?dp0%?/i.test(q) && !/\\node(\.exe)?$/i.test(q));
    if (!target) continue;
    const rel = target.replace(/^%~?dp0%?\\?/i, "");
    if (!rel || /[%!^&|<>]/.test(rel)) return null; // anything dynamic: don't guess
    const node = /%_prog%|node(\.exe)?"?\s/i.test(line) || /\.(c|m)?js$/i.test(rel);
    return { script: rel, node };
  }
  return null;
}

/** Escape one argument for `cmd.exe /d /s /c` (Node's shell mode on Windows): quote it for
 *  CommandLineToArgvW, then caret-escape every cmd metacharacter. Mirrors cross-spawn. */
export function escapeWindowsShellArg(arg: string): string {
  const s = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  return `"${s}"`.replace(/([()\][%!^"`<>&|;, *?])/g, "^$1");
}

export interface SpawnSpec { command: string; args: string[]; shell: boolean; env?: Record<string, string> }

/** How to actually start `bin args`: unchanged off Windows; on Windows `.exe` directly, a recognised
 *  `.cmd` shim as `node <script>`, anything else through cmd.exe with escaped arguments. */
export function resolveSpawn(bin: string, args: string[], o: {
  platform?: NodeJS.Platform; readFile?: (p: string) => string; fileExists?: (p: string) => boolean;
  /** `node` on the user PATH, if any; else Electron itself runs the script as Node. */
  nodePath?: string | null; execPath?: string;
} = {}): SpawnSpec {
  const platform = o.platform ?? process.platform;
  if (platform !== "win32") return { command: bin, args, shell: false };
  const ext = win32.extname(bin).toLowerCase();
  if (ext !== ".cmd" && ext !== ".bat") return { command: bin, args, shell: false };
  let shim: ReturnType<typeof parseCmdShim> = null;
  try { shim = parseCmdShim((o.readFile ?? ((p) => readFileSync(p, "utf8")))(bin)); } catch { /* unreadable */ }
  const exists = o.fileExists ?? isFile;
  if (shim) {
    const dir = win32.dirname(bin);
    const script = win32.resolve(dir, shim.script);
    if (exists(script)) {
      if (!shim.node) return { command: script, args, shell: false };
      const bundled = win32.join(dir, "node.exe");
      if (exists(bundled)) return { command: bundled, args: [script, ...args], shell: false };
      if (o.nodePath) return { command: o.nodePath, args: [script, ...args], shell: false };
      return { command: o.execPath ?? process.execPath, args: [script, ...args], shell: false, env: { ELECTRON_RUN_AS_NODE: "1" } };
    }
  }
  return { command: escapeWindowsShellArg(bin), args: args.map(escapeWindowsShellArg), shell: true };
}

/** Windows command-line limits: cmd.exe reads at most 8191 characters, CreateProcess 32767. */
export const CMD_LINE_MAX = 8191;
export const PROCESS_LINE_MAX = 32767;

/** About how long the command line Windows gets for `spec` is (on the long side: every argument
 *  quoted, every quote and backslash escaped). Through cmd.exe it's what cmd.exe has to read. */
export function windowsCommandLineLength(spec: Pick<SpawnSpec, "command" | "args" | "shell">): number {
  if (spec.shell) return [spec.command, ...spec.args].join(" ").length + 2; // Node wraps it in quotes
  return [spec.command, ...spec.args].reduce((n, a) => n + a.length + (a.match(/["\\]/g)?.length ?? 0) + 3, 0);
}

/** Refuse a start Windows would cut short or reject (cmd.exe silently truncates; CreateProcess fails). */
export function checkWindowsCommandLine(spec: SpawnSpec, name: string): void {
  // cmd.exe can't carry a newline (or a NUL) inside an argument; refuse rather than mangle it.
  if (spec.shell && spec.args.some((a) => /[\r\n\0]/.test(a))) throw new Error(`${name} can't be started safely from Sutra. Reinstall it with npm, or install its native build.`);
  const len = windowsCommandLineLength(spec);
  if (spec.shell && len > CMD_LINE_MAX) throw new Error(`${name} can't be given this request: it starts through a launcher script, and Windows limits those to ${CMD_LINE_MAX} characters. Reinstall it with npm, or install its native build.`);
  if (!spec.shell && len > PROCESS_LINE_MAX) throw new Error(`${name} can't be given this request: it's longer than Windows allows on a command line.`);
}

let nodeOnPath: Promise<string | null> | null = null;

async function spawnSpec(bin: string, args: string[]): Promise<SpawnSpec> {
  if (process.platform !== "win32") return { command: bin, args, shell: false };
  nodeOnPath ??= findBinary(["node"]);
  const spec = resolveSpawn(bin, args, { nodePath: await nodeOnPath });
  checkWindowsCommandLine(spec, win32.basename(bin));
  return spec;
}

/** Windows: whether `bin` can only be started through cmd.exe (a .cmd/.bat launcher Sutra can't read),
 *  whose 8191-character limit is too short for large arguments such as a JSON schema. */
export async function startsThroughCmd(bin: string): Promise<boolean> {
  if (process.platform !== "win32") return false;
  return (await spawnSpec(bin, [])).shell;
}

/** Environment for user CLIs: their PATH (one key — Windows env names are case-insensitive), no colours. */
async function childEnv(extra?: Record<string, string>): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.toLowerCase() === "path") delete env[k];
  return { ...env, PATH: await userPath(), NO_COLOR: "1", CI: "1", ...extra };
}

/** Kill a CLI and whatever it spawned (MCP servers, node workers…). Windows: `taskkill /T` walks the
 *  tree. Elsewhere every CLI is started as its own process group (spawnTool), so the whole group gets
 *  the signal — `kill` on the child alone would leave its children running. */
export function killTree(child: { pid?: number; kill: (s?: NodeJS.Signals) => boolean; exitCode: number | null }): void {
  if (child.exitCode != null) return;
  if (process.platform === "win32" && child.pid) {
    execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  const signal = (s: NodeJS.Signals) => {
    if (child.pid && groups.has(child.pid)) { try { process.kill(-child.pid, s); return; } catch { /* group gone */ } }
    child.kill(s);
  };
  signal("SIGTERM");
  setTimeout(() => { if (child.exitCode == null) signal("SIGKILL"); }, 3000).unref?.();
}

/** Children started as their own process group (POSIX), by pid, until they exit. */
const groups = new Set<number>();

/** Start a long-lived CLI with piped stdio (ACP agents). Same PATH/shim handling as runProcess. */
export async function spawnTool(bin: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<ChildProcessWithoutNullStreams> {
  const spec = await spawnSpec(bin, args);
  // POSIX: its own process group, so killTree reaches everything it starts. (On Windows `detached`
  // would open a console window instead; taskkill /T covers the tree there.)
  const detached = process.platform !== "win32";
  const child = spawn(spec.command, spec.args, { cwd: opts.cwd, env: await childEnv({ ...opts.env, ...spec.env }), shell: spec.shell, windowsHide: true, detached });
  if (detached && child.pid) {
    const pid = child.pid;
    groups.add(pid);
    child.once("exit", () => groups.delete(pid));
  }
  return child;
}

export interface RunResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }

/** Run a binary with an argument ARRAY (never a shell string), optional stdin, and a hard timeout.
 *  `onStdout` sees each decoded stdout chunk as it arrives (a streamed answer); it can't break the run. */
export async function runProcess(bin: string, args: string[], opts: { input?: string; timeoutMs?: number; cwd?: string; env?: Record<string, string>; onStdout?: (chunk: string) => void } = {}): Promise<RunResult> {
  const child = await spawnTool(bin, args, { cwd: opts.cwd, env: opts.env });
  return new Promise((resolve, reject) => {
    let stdout = "", stderr = "", timedOut = false, settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({ code, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // Something it spawned may still hold its output open; don't wait on that forever.
      grace = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); done(child.exitCode); }, 8000);
      grace.unref?.();
    }, opts.timeoutMs ?? 180000);
    // Decoded as streams, not per chunk: a multi-byte character (Hindi, emoji…) split across two reads
    // would otherwise turn into two U+FFFD replacement characters.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
      if (opts.onStdout) { try { opts.onStdout(d); } catch { /* a viewer's problem, not the run's */ } }
    });
    child.stderr.on("data", (d: string) => { stderr += d; if (stderr.length > 200000) stderr = stderr.slice(-100000); });
    child.on("error", (e) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(grace); reject(e); });
    child.on("close", (code) => done(code));
    child.stdin.on("error", () => { /* CLI exited before reading stdin; its output says why */ });
    if (opts.input != null) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

