// Keeping a recording alive at the process level:
//   • the computer mustn't sleep mid-meeting — the screen wake lock only holds while the window is
//     visible, and the window is usually hidden in the tray during a call;
//   • a crashed renderer (the window that captures audio) is reloaded, and the pending-audio spool's
//     launch recovery then finishes the recording it was making;
//   • an uncaught error in the main process is logged, never allowed to take the app down mid-recording.
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { app, powerSaveBlocker, type BrowserWindow } from "electron";

let blocker: number | null = null;

/** Hold "prevent-app-suspension" while the recorder is starting, recording or writing notes. */
export function syncPowerSave(status: string): void {
  const busy = status === "starting" || status === "recording" || status === "processing";
  if (busy && blocker == null) {
    try { blocker = powerSaveBlocker.start("prevent-app-suspension"); } catch (e) { console.warn("[sutra] couldn't keep the computer awake", e); }
  } else if (!busy && blocker != null) {
    try { if (powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker); } catch { /* already released */ }
    blocker = null;
  }
}

/** Reload the main window when its renderer dies (not on a normal close). Gives up after repeated
 *  crashes in a short time, so a renderer that crashes on load can't spin forever. */
export function reloadOnCrash(win: BrowserWindow, onGone: (reason: string) => void): void {
  const recent: number[] = [];
  win.webContents.on("render-process-gone", (_e, details) => {
    if (details.reason === "clean-exit") return;
    console.error(`[sutra] the app window's renderer stopped (${details.reason}, code ${details.exitCode})`);
    onGone(details.reason);
    const now = Date.now();
    while (recent.length && now - recent[0] > 120_000) recent.shift();
    recent.push(now);
    if (recent.length > 3) { console.error("[sutra] the renderer keeps crashing — not reloading again"); return; }
    setTimeout(() => { if (!win.isDestroyed()) win.webContents.reload(); }, 500);
  });
  win.webContents.on("unresponsive", () => console.warn("[sutra] the app window stopped responding"));
}

/** Log, don't die: Electron's default for an uncaught main-process error is a modal dialog — and a
 *  recording in the renderer depends on this process staying up. */
/** Main-process problems go to <logs>/main.log too (starts over past 1 MB): a packaged app's console goes nowhere. */
function logMain(text: string): void {
  try {
    const dir = app.getPath("logs"), f = join(dir, "main.log");
    mkdirSync(dir, { recursive: true });
    if (existsSync(f) && statSync(f).size > 1_000_000) rmSync(f, { force: true });
    appendFileSync(f, `${new Date().toISOString()} ${text}\n`);
  } catch { /* never break the app */ }
}

export function installCrashGuards(): void {
  process.on("uncaughtException", (err) => {
    console.error("[sutra] uncaught error in the main process:", err);
    logMain(`ERROR uncaught: ${err?.stack ?? err}`);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[sutra] unhandled promise rejection in the main process:", reason);
    logMain(`ERROR unhandled rejection: ${(reason as Error)?.stack ?? reason}`);
  });
  app.on("child-process-gone", (_e, d) => {
    if (d.reason !== "clean-exit") {
      console.warn(`[sutra] ${d.name ?? d.type} process stopped (${d.reason})`);
      logMain(`WARN ${d.name ?? d.type} process stopped (${d.reason}, exit ${d.exitCode})`);
    }
  });
}
