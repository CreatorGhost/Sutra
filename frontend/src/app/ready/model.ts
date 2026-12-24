// PURE: the "Ready to record" checklist — what has to be true before a recording turns into notes, in
// the order a person fixes it, and the exact steps for each OS permission. The screen (ready/Readiness.tsx)
// gathers the facts; this decides what each row says. Tested in __tests__/readiness.test.ts.

export type ReadyOs = "mac" | "windows" | "linux" | "phone" | "web";
/** Electron's media-access status, or "unknown" when it can't be read. */
export type PermState = "granted" | "denied" | "restricted" | "not-determined" | "unknown";
export type RowState = "ok" | "todo" | "busy" | "optional";
export type RowId = "name" | "engine" | "speech" | "mic" | "screen" | "computer" | "phone" | "dictation";

export interface ReadyInput {
  os: ReadyOs;
  /** The owner's name in notes; null = not set yet, undefined = still loading. */
  name: string | null | undefined;
  /** Desktop: the AI engine that writes notes. */
  engine?: { state: "ready" | "signin" | "missing" | "checking" | "paused" | "unchosen"; label?: string | null; vendor?: string | null } | null;
  /** Desktop: the on-device speech model. `problem` is what stops recording (null = fine). */
  speech?: { problem: string | null; checking?: boolean; downloading?: boolean; model?: string | null } | null;
  mic?: PermState;
  /** macOS only. */
  screen?: PermState;
  /** Desktop: phones paired with this computer (optional). */
  phones?: { paired: number; connected: number } | null;
  /** Phone: the computer it sends recordings to. */
  computer?: { paired: boolean; name?: string | null; online?: boolean } | null;
  /** Android: the mic bubble that types what you say into any app. Absent where it doesn't exist. */
  dictation?: { running: boolean; hasKey: boolean; mic: boolean } | null;
}

export interface ReadyRow {
  id: RowId;
  title: string;
  detail: string;
  state: RowState;
  /** Counts towards "Ready". Optional rows never block it. */
  required: boolean;
}

export interface Readiness { rows: ReadyRow[]; ready: boolean; todo: number; done: number; required: number }

const permOk = (p: PermState | undefined) => p === "granted";
/** Electron can't tell on Windows/Linux before the first use: treat "unknown" as fine there. */
const permFine = (p: PermState | undefined, os: ReadyOs) => permOk(p) || ((os === "windows" || os === "linux") && (p === "unknown" || p === "not-determined" || p == null));

export function readiness(i: ReadyInput): Readiness {
  const rows: ReadyRow[] = [];
  const desktop = i.os === "mac" || i.os === "windows" || i.os === "linux";

  rows.push(i.name === undefined
    ? { id: "name", title: "Your name", detail: "Checking…", state: "busy", required: false }
    : i.name
      ? { id: "name", title: "Your name", detail: `Your lines are labelled “${i.name}”.`, state: "ok", required: false }
      : { id: "name", title: "What should notes call you?", detail: "So notes say who said what, instead of “Me”.", state: "todo", required: false });

  if (desktop) {
    const e = i.engine;
    const who = e?.label ? `${e.label}${e.vendor && e.vendor !== e.label ? ` (${e.vendor})` : ""}` : "";
    rows.push(!e || e.state === "checking"
      ? { id: "engine", title: "AI engine", detail: "Looking for the AI apps on this computer…", state: "busy", required: true }
      : e.state === "unchosen"
        ? { id: "engine", title: "AI engine", detail: "Pick the AI app you already use (Claude Code, Codex, Gemini…). Sutra only checks the ones you pick.", state: "todo", required: true }
      : e.state === "ready"
        ? { id: "engine", title: "AI engine", detail: `Notes are written by ${who}.`, state: "ok", required: true }
        : e.state === "paused"
          ? { id: "engine", title: "AI engine", detail: `${who || "Your AI engine"} is paused for now (out of quota or signed out). Recording still works; notes wait.`, state: "todo", required: true }
          : e.state === "signin"
            ? { id: "engine", title: "AI engine", detail: `${who || "Your AI app"} is installed but signed out.`, state: "todo", required: true }
            : { id: "engine", title: "AI engine", detail: "No AI app found. Sutra writes notes with one you already use (Claude Code, Codex, Gemini…).", state: "todo", required: true });

    const s = i.speech;
    rows.push(!s || s.checking
      ? { id: "speech", title: "Speech model", detail: "Checking…", state: "busy", required: true }
      : s.downloading
        ? { id: "speech", title: "Speech model", detail: `Downloading${s.model ? ` ${s.model}` : ""}…`, state: "busy", required: true }
        : s.problem
          ? { id: "speech", title: "Speech model", detail: s.problem, state: "todo", required: true }
          : { id: "speech", title: "Speech model", detail: `${s.model ? `${s.model} transcribes` : "Transcribes"} on this computer.`, state: "ok", required: true });
  }

  const micTitle = i.os === "windows" ? "Microphone privacy" : "Microphone";
  rows.push(i.mic === undefined
    ? { id: "mic", title: micTitle, detail: "Checking…", state: "busy", required: true }
    : permFine(i.mic, i.os)
      ? { id: "mic", title: micTitle, detail: i.os === "windows" && !permOk(i.mic) ? "Windows asks the first time you record." : "Allowed.", state: "ok", required: true }
      : i.mic === "not-determined"
        ? { id: "mic", title: micTitle, detail: "Sutra needs your microphone to hear you.", state: "todo", required: true }
        : { id: "mic", title: micTitle, detail: "Turned off for Sutra.", state: "todo", required: true });

  if (i.os === "mac") {
    rows.push(i.screen === undefined
      ? { id: "screen", title: "Screen & system audio", detail: "Checking…", state: "busy", required: true }
      : permOk(i.screen)
        ? { id: "screen", title: "Screen & system audio", detail: "Allowed — Sutra hears everyone on the call.", state: "ok", required: true }
        : { id: "screen", title: "Screen & system audio", detail: "Needed to hear the other people on a call. Without it Sutra records your mic only.", state: "todo", required: true });
  }

  if (desktop) {
    const p = i.phones;
    rows.push(!p || !p.paired
      ? { id: "phone", title: "Phone (optional)", detail: "Record in-person meetings on your phone; this computer writes the notes.", state: "optional", required: false }
      : { id: "phone", title: "Phone", detail: `${p.paired} paired${p.connected ? ` · ${p.connected} connected now` : ""}.`, state: "ok", required: false });
  }

  if (i.os === "phone") {
    const c = i.computer;
    rows.push(!c?.paired
      ? { id: "computer", title: "Your computer", detail: "Pair with Sutra on your computer — it transcribes and writes the notes.", state: "todo", required: true }
      : { id: "computer", title: c.name || "Your computer", detail: c.online ? "Connected." : "Paired. Recordings wait on this phone until it's reachable.", state: "ok", required: true });
  }

  const d = i.dictation;
  if (d) {
    const missing = [!d.running && "turn on the bubble", !d.hasKey && "add your Deepgram key", !d.mic && "allow the microphone"].filter(Boolean).join(", ");
    rows.push(missing
      ? { id: "dictation", title: "Voice typing", detail: `Speak instead of typing, in any app. To finish: ${missing}.`, state: "todo", required: false }
      : { id: "dictation", title: "Voice typing", detail: "On. Open any text field and tap the mic bubble.", state: "ok", required: false });
  }

  const req = rows.filter((r) => r.required);
  const done = req.filter((r) => r.state === "ok").length;
  return { rows, ready: req.length > 0 && done === req.length, todo: rows.filter((r) => r.state === "todo").length, done, required: req.length };
}

/** The short status for the sidebar: "Ready to record" / "2 things to fix" / "Checking…". */
export function readinessLabel(r: Readiness): string {
  if (r.ready) return "Ready to record";
  if (r.rows.some((x) => x.required && x.state === "busy") && !r.rows.some((x) => x.required && x.state === "todo")) return "Checking…";
  const n = r.rows.filter((x) => x.required && x.state !== "ok").length;
  return `${n} thing${n === 1 ? "" : "s"} to fix`;
}

/** The exact steps to turn a permission on, Loom-style. */
export function permissionSteps(kind: "mic" | "screen", os: ReadyOs): { path: string; steps: string[]; restartHint: string | null } {
  if (os === "mac" && kind === "screen") {
    return {
      path: "System Settings → Privacy & Security → Screen & System Audio Recording",
      steps: [
        "Open System Settings → Privacy & Security → Screen & System Audio Recording.",
        "Turn on Sutra. If it isn't listed, press + and choose Sutra from Applications.",
        "Come back here and press “I've turned it on”.",
      ],
      restartHint: "Still shows off? macOS applies this one after a restart — quit Sutra (⌘Q) and open it again.",
    };
  }
  if (os === "mac") {
    return {
      path: "System Settings → Privacy & Security → Microphone",
      steps: [
        "Open System Settings → Privacy & Security → Microphone.",
        "Turn on Sutra.",
        "Come back here and press “I've turned it on”.",
      ],
      restartHint: "Still shows off? Quit Sutra (⌘Q) and open it again.",
    };
  }
  if (os === "windows") {
    return {
      path: "Settings → Privacy & security → Microphone",
      steps: [
        "Open Settings → Privacy & security → Microphone.",
        "Turn on “Microphone access” and “Let desktop apps access your microphone”.",
        "Come back here and press “I've turned it on”.",
      ],
      restartHint: "Still shows off? Close Sutra from the tray and open it again.",
    };
  }
  return { path: "your browser's site settings", steps: ["Allow the microphone when your browser asks.", "If you said no, allow it in the site settings and reload."], restartHint: null };
}
