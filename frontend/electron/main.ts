// Electron main process for the Sutra desktop app.
//
//   • Main window  — the notes app (the shared React renderer). Closing it HIDES it so meeting
//                    detection and an in-progress recording keep running; quit from the tray / ⌘Q.
//   • Pill window  — a small always-on-top capsule at the top-centre of the screen (Aside-style):
//                    "Google Chrome in call · ● Record ×" when a call is detected, a live timer + level
//                    while recording, then "Notes ready". Non-activating, visible on all Spaces.
//   • Detector     — electron/meetingDetector.ts polls the OS for an active call.
//   • Recording    — capture always runs in the MAIN window's renderer (it owns the DB + pipeline). The
//                    pill/tray start it with executeJavaScript(…, userGesture=true) because
//                    getDisplayMedia (system-audio loopback) requires a user activation.
//
// Security: contextIsolation ON, nodeIntegration OFF, sandbox ON; the renderer only sees the frozen
// preload bridge (electron/preload.ts).
import { app, BrowserWindow, Menu, Tray, desktopCapturer, dialog, ipcMain, nativeImage, nativeTheme, screen, session, shell, systemPreferences } from "electron";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { initDesktopStorage } from "./storage";
import { userPath } from "./proc";
import { MeetingDetector } from "./meetingDetector";
import { detectAgents, runAgent, setEnabledEngines } from "./agents";
import { mcpInstall, mcpRemove, mcpSnippet, mcpStatus, type McpClientId } from "./mcpConnect";
import { cancelSpeechDownload, deleteSpeechModel, downloadSpeechModel, speechStatus, transcribeSpeech } from "./speech/service";
import { initPairing, stopPairing } from "./pairing";
import { grantedWorkspace, registerProjectFolderIpc } from "./projectFolders";
import { registerRecordingIpc } from "./recordings";
import { addToApple } from "./appleApps";
import { AutoStop, macAppCandidates, meetingWindow, type Detection, type ScreenWindow, type TrackerUpdate } from "../src/shared/meetingRules";
import { isAgentId, type AgentId, type AgentRequest } from "../src/shared/agentProtocol";

const isMac = process.platform === "darwin";

// Name the app "Sutra" everywhere (menus, userData folder) — in dev Electron would call itself
// "Electron". The Dock label in `npm run dev` still reads "Electron" (it's Electron.app's own bundle
// name); the packaged app is "Sutra".
const legacyUserData = join(app.getPath("appData"), "sutra-frontend");
app.setName("Sutra");
// Windows: notifications and taskbar grouping are keyed by the AppUserModelID (must match electron-builder appId).
if (process.platform === "win32") app.setAppUserModelId("app.sutra.desktop");
// Dev builds used to store data under the package name; keep using it so nothing is orphaned.
if (existsSync(legacyUserData) && !existsSync(join(app.getPath("appData"), "Sutra"))) app.setPath("userData", legacyUserData);
// Dev only: a separate data folder (SUTRA_USER_DATA), so a dev copy can run beside the installed app
// without sharing — or locking — its database.
if (!app.isPackaged && process.env.SUTRA_USER_DATA) app.setPath("userData", process.env.SUTRA_USER_DATA);

// macOS system-audio loopback for getDisplayMedia goes through ScreenCaptureKit; these Chromium
// features gate it on current Electron builds (unknown feature names are ignored, so this is safe).
if (isMac) app.commandLine.appendSwitch("enable-features", "MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride");

// Dev-only: expose a DevTools Protocol port for headless inspection. Absent in packaged builds.
if (!app.isPackaged) {
  app.commandLine.appendSwitch("remote-debugging-port", "9222");
  app.commandLine.appendSwitch("remote-allow-origins", "*");
}

// ---- when something breaks ---------------------------------------------------------------------------
// userData/logs/sutra.log: what failed and when (process exits, uncaught errors) — never meeting content.
// It's what to look at, or send, when the app misbehaves; kept under ~1 MB.
function logEvent(kind: string, detail: unknown): void {
  const text = (typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 4000);
  try {
    const dir = join(app.getPath("userData"), "logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "sutra.log");
    try { if (statSync(file).size > 1_000_000) renameSync(file, join(dir, "sutra.1.log")); } catch { /* no log yet */ }
    appendFileSync(file, `${new Date().toISOString()} ${kind} ${text}\n`, { mode: 0o600 });
  } catch { /* logging must never be the thing that breaks */ }
  console.error(`[sutra] ${kind}`, text);
}
// An error nobody caught must not stop the app mid-recording (Electron's default is a blocking error box).
process.on("uncaughtException", (e) => logEvent("main:uncaught", String(e?.stack ?? e)));
process.on("unhandledRejection", (e) => logEvent("main:unhandled-rejection", String((e as Error)?.stack ?? e)));
app.on("child-process-gone", (_e, d) => logEvent("process-gone", { type: d.type, name: d.name, reason: d.reason, exitCode: d.exitCode }));

/** A window's page died (out of memory, a renderer crash): bring it back instead of leaving it blank.
 *  What a recording had already transcribed is saved, and the reloaded app writes its notes. */
let pageReloads: number[] = [];
app.on("render-process-gone", (_e, wc, d) => {
  const isMain = wc === mainWin?.webContents;
  logEvent("page-gone", { window: isMain ? "main" : wc === pillWin?.webContents ? "pill" : "other", reason: d.reason, exitCode: d.exitCode, recording: recorder.status });
  if (quitting || d.reason === "clean-exit") return;
  const wasRecording = isMain && (recorder.status === "recording" || recorder.status === "starting");
  if (isMain) onRecorderState({ status: "idle" }); // its recorder went with it
  const now = Date.now();
  pageReloads = pageReloads.filter((t) => now - t < 60_000);
  if (pageReloads.length >= 3) return; // crashing on load: don't loop
  pageReloads.push(now);
  setTimeout(() => {
    if (wc.isDestroyed()) return;
    wc.reload();
    if (wasRecording && mainWin && !mainWin.isDestroyed()) {
      void dialog.showMessageBox(mainWin, {
        type: "warning", message: "Sutra's window stopped working and was reloaded",
        detail: "The recording has stopped. Anything transcribed up to then is saved and gets its notes. Start recording again to carry on.",
      });
    }
  }, 400);
});

// ---- preferences (main-process owned so detection works before any window loads) -------------------

interface Prefs { detectMeetings: boolean; autoStop: boolean; enabledEngines: AgentId[] | null; captureScreen: boolean; theme: "light" | "dark" | null }
// theme null = not chosen yet; loadPrefs settles it on the OS appearance.
const DEFAULT_PREFS: Prefs = { detectMeetings: true, autoStop: true, enabledEngines: null, captureScreen: false, theme: null };
const prefsPath = () => join(app.getPath("userData"), "prefs.json");
let prefs: Prefs = { ...DEFAULT_PREFS };
function loadPrefs(): void {
  try { if (existsSync(prefsPath())) prefs = { ...DEFAULT_PREFS, ...JSON.parse(readFileSync(prefsPath(), "utf8")) }; } catch { /* defaults */ }
  prefs.enabledEngines = Array.isArray(prefs.enabledEngines) ? prefs.enabledEngines.filter(isAgentId) : null;
  // Two themes only. Not chosen yet (or "system" from older builds): settle on what the OS shows right
  // now — themeSource hasn't been set yet, so this is the OS appearance.
  if (prefs.theme !== "light" && prefs.theme !== "dark") prefs.theme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
  setEnabledEngines(prefs.enabledEngines);
}
function savePrefs(): void {
  try { writeFileSync(prefsPath(), JSON.stringify(prefs, null, 2)); } catch { /* best-effort */ }
}

// ---- shared state ------------------------------------------------------------------------------------

/** What the renderer's recorder publishes (src/app/recorder.tsx → RecorderSnapshot). */
interface RecorderSnapshot {
  status: "idle" | "starting" | "recording" | "processing";
  startedAt?: number | null;
  app?: string | null;
  conversationId?: number | null;
  error?: string | null;
  askProject?: boolean;
}

let mainWin: BrowserWindow | null = null;
let pillWin: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let quitAfterStop = false;
let recorder: RecorderSnapshot = { status: "idle" };
let detection: { active: (Detection & { icon?: string }) | null; visible: boolean } = { active: null, visible: false };
/** The call that was live when the current recording started — auto-stop fires when THAT call ends. */
// "Stop when the call ends", with a grace period (src/shared/meetingRules.ts AutoStop).
const autoStop = new AutoStop(() => { if (recorder.status === "recording") stopRecording(); });
/** "Notes ready" flash after a recording finishes. */
let doneFlash: { conversationId: number | null; until: number } | null = null;
/** The user hid the pill during a recording / note-writing (e.g. while sharing their screen). */
let pillHidden = false;
let doneTimer: NodeJS.Timeout | null = null;

const iconCache = new Map<string, string>();
async function appIcon(path?: string): Promise<string | undefined> {
  if (!path) return undefined;
  if (iconCache.has(path)) return iconCache.get(path);
  try {
    // macOS 26 apps (Chrome, Zoom…) ship icons getFileIcon can't read — it returns a blank placeholder.
    // Quick Look renders the real icon, as Finder shows it.
    // Follow links first (/Applications/Safari.app points into the system Cryptex), or Quick Look shows a file icon.
    const real = await realpath(path).catch(() => path);
    let img = isMac ? await nativeImage.createThumbnailFromPath(real, { width: 64, height: 64 }).catch(() => null) : null;
    if (!img || img.isEmpty()) img = await app.getFileIcon(real, { size: "normal" });
    const url = img.isEmpty() ? "" : img.toDataURL();
    iconCache.set(path, url);
    return url || undefined;
  } catch {
    return undefined;
  }
}

function rendererUrl(view?: string): { url?: string; file?: string; query?: Record<string, string> } {
  const devUrl = process.env["ELECTRON_RENDERER_URL"];
  if (devUrl) return { url: view ? `${devUrl}?view=${view}` : devUrl };
  return { file: join(__dirname, "../renderer/index.html"), query: view ? { view } : undefined };
}
function load(win: BrowserWindow, view?: string): void {
  const r = rendererUrl(view);
  if (r.url) void win.loadURL(r.url);
  else void win.loadFile(r.file!, r.query ? { query: r.query } : undefined);
}

function harden(win: BrowserWindow): void {
  win.webContents.on("will-navigate", (e, url) => {
    const devUrl = process.env["ELECTRON_RENDERER_URL"];
    const allowed = devUrl ? url.startsWith(devUrl) : url.startsWith("file://");
    if (!allowed) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
}

// ---- main window ---------------------------------------------------------------------------------

const TRAFFIC_LIGHTS = { x: 18, y: 20 };
let screenPaneShown = false;

function createMainWindow(): void {
  // The app's theme before the window exists: switching it later makes macOS re-lay the title bar and
  // drop the traffic lights to their default spot until the next redraw.
  nativeTheme.themeSource = prefs.theme ?? "system";
  const win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 760,
    minHeight: 520,
    show: false,
    title: "Sutra",
    backgroundColor: isMac ? "#00000000" : "#111113",
    ...(isMac
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: TRAFFIC_LIGHTS, vibrancy: "sidebar" as const, visualEffectState: "active" as const }
      : {
          // Windows/Linux: hide the title bar and let the OS draw only its window buttons over the top-right
          // corner (the sidebar and pane tops are drag regions), matching the frameless macOS look.
          autoHideMenuBar: true,
          titleBarStyle: "hidden" as const,
          titleBarOverlay: { color: "#00000000", symbolColor: "#a2a2aa", height: 44 },
        }),
    webPreferences: {
      preload: join(__dirname, "../preload/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false, // capture + uploads keep running while the window is hidden
    },
  });
  mainWin = win;
  harden(win);
  win.once("ready-to-show", () => win.show());
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault(); // keep the renderer (recorder + pipeline) alive; detection keeps running
    win.hide();
  });
  win.on("closed", () => { mainWin = null; });
  win.on("unresponsive", () => logEvent("main-window", `unresponsive (recorder ${recorder.status})`));
  win.webContents.on("did-finish-load", () => { detectionSent = ""; }); // a fresh page: tell it again

  // System-audio loopback for meeting capture: getDisplayMedia in the renderer is fulfilled with the
  // whole-system LOOPBACK audio and no picker. Electron requires a video source, which the renderer
  // drops immediately (audio only, never persisted).
  const ses = win.webContents.session;
  if (typeof ses.setDisplayMediaRequestHandler === "function") {
    ses.setDisplayMediaRequestHandler(
      (request, callback) => {
        // Screen & System Audio Recording turned off for Sutra: refuse at once (the renderer says how to fix
        // it) and open that settings pane — otherwise the request can wait forever on "Starting…".
        const access = isMac ? systemPreferences.getMediaAccessStatus("screen") : "granted";
        if (access === "denied" || access === "restricted") {
          // Sutra falls back to the mic; show where to turn it on, once per launch.
          if (!screenPaneShown) { screenPaneShown = true; void shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"); }
          return callback({});
        }
        // Screenshots come from this video, so use the screen the call is on (not always the main one).
        // The screen the user picked for this recording wins; otherwise the one the call is on.
        Promise.all([desktopCapturer.getSources({ types: ["screen"] }), chosenScreen ?? callScreenId()])
          .then(([sources, id]) => {
            const src = sources.find((s) => id != null && s.display_id === String(id)) ?? sources[0];
            capturedScreen = src ? Number(src.display_id) || null : null;
            callback(src ? { video: src, ...(request.audioRequested ? { audio: "loopback" as const } : {}) } : {});
          })
          .catch(() => callback({}));
      },
      { useSystemPicker: false },
    );
  }
  load(win);
}

function showMain(path?: string): void {
  if (!mainWin) createMainWindow();
  const w = mainWin!;
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
  if (path) w.webContents.send("sutra:navigate", path);
}

// ---- pill window ---------------------------------------------------------------------------------

const PILL_H = 64; // capsule (44) + room for its soft shadow
let pillWidth = 360;
/** On a notched screen the window is a fixed stage under the camera; the island animates inside it and
 *  everything around it is click-through (the renderer says when the pointer is on the island). */
const NOTCH_STAGE = { width: 520, height: 160 };
let lastPillMode: PillMode = "hidden";

function createPillWindow(): void {
  const win = new BrowserWindow({
    width: pillWidth,
    height: PILL_H,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    focusable: !isMac ? false : true,
    ...(isMac ? { type: "panel" as const } : {}),
    // Lets the notch island sit over the menu bar (macOS otherwise pushes windows below it).
    enableLargerThanScreen: true,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: join(__dirname, "../preload/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  pillWin = win;
  harden(win);
  win.setAlwaysOnTop(true, "screen-saver");
  // Keep the pill out of screen shares and recordings, so a call never sees "Recording".
  win.setContentProtection(true);
  // skipTransformProcessType: joining every Space otherwise makes the Dock icon flicker.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.on("closed", () => { pillWin = null; });
  win.webContents.on("did-finish-load", () => pushPill());
  load(win, "pill");
}

// ---- notch (MacBooks since 2021): the pill wraps the camera housing like a menu-bar island ---------
// Electron doesn't expose the notch, so it's read from NSScreen through JXA (osascript ships with macOS,
// no Xcode needed). `left` = where the notch starts and `width` its size, in points from the screen's left.
interface Notch { x: number; w: number; left: number; width: number; height: number }
let notches: Notch[] = [];
const NOTCH_JXA = `ObjC.import("AppKit"); const o = []; const ss = $.NSScreen.screens;
for (let i = 0; i < ss.count; i++) { const s = ss.objectAtIndex(i), f = s.frame;
  if (!s.respondsToSelector("auxiliaryTopLeftArea")) continue;
  const l = s.auxiliaryTopLeftArea, r = s.auxiliaryTopRightArea;
  if (l.size.width > 0 && r.size.width > 0) o.push({ x: f.origin.x, w: f.size.width, left: l.size.width, width: r.origin.x - l.size.width, height: s.safeAreaInsets.top }); }
JSON.stringify(o)`;
function readNotches(): void {
  if (!isMac) return;
  execFile("osascript", ["-l", "JavaScript", "-e", NOTCH_JXA], { timeout: 5000 }, (err, out) => {
    try { notches = err ? [] : (JSON.parse(out) as Notch[]).filter((n) => n.width > 0 && n.width < 400); } catch { notches = []; }
    if (pillWin?.isVisible()) placePill();
    pushPill();
  });
}
// Every on-screen app window with its bounds (titles need Screen Recording, which capture already has).
const WINDOWS_JXA = `ObjC.import("CoreGraphics");
const l = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0))) || [];
JSON.stringify(l.filter((w) => w.kCGWindowLayer === 0 && w.kCGWindowBounds).map((w) => ({ app: w.kCGWindowOwnerName || "", title: w.kCGWindowName || "",
  x: w.kCGWindowBounds.X, y: w.kCGWindowBounds.Y, width: w.kCGWindowBounds.Width, height: w.kCGWindowBounds.Height })))`;
/** The display showing the call's window, or null (→ the main screen). */
function callScreenId(): Promise<number | null> {
  if (!isMac) return Promise.resolve(null);
  return new Promise((resolve) => execFile("osascript", ["-l", "JavaScript", "-e", WINDOWS_JXA], { timeout: 3000 }, (err, out) => {
    try {
      const w = err ? null : meetingWindow(JSON.parse(out) as ScreenWindow[], detection.active);
      resolve(w ? screen.getDisplayMatching({ x: Math.round(w.x), y: Math.round(w.y), width: Math.round(w.width), height: Math.round(w.height) }).id : null);
    } catch { resolve(null); }
  }));
}
/** The display the current recording's screenshots come from, and the one the user picked (this recording only). */
let capturedScreen: number | null = null;
let chosenScreen: number | null = null;
/** Screen 1 is the main display, then left to right. */
const screensInOrder = () => {
  const main = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().sort((a, b) => (a.id === main ? -1 : b.id === main ? 1 : a.bounds.x - b.bounds.x));
};
const pillDisplay = () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
const notchOf = (d: Electron.Display) => notches.find((n) => Math.round(n.x) === d.bounds.x && Math.round(n.w) === d.bounds.width) ?? null;
/** On a notched screen: the notch size the island grows out of. */
function pillNotch(d = pillDisplay()): { width: number; height: number } | null {
  const n = notchOf(d);
  // The camera housing's own height (not the menu bar's), so the island's edge lines up with the notch.
  return n ? { width: Math.round(n.width), height: Math.round(n.height) || Math.max(24, d.workArea.y - d.bounds.y) } : null;
}

function placePill(): void {
  if (!pillWin) return;
  const display = pillDisplay();
  const n = notchOf(display), bar = pillNotch(display);
  if (n && bar) {
    // Flush with the top edge, centred on the camera.
    // Stage width shares the notch's parity, so the island lands on whole pixels (no soft grey edges).
    const width = NOTCH_STAGE.width + (Math.round(n.width) % 2);
    const x = Math.round(display.bounds.x + n.left + n.width / 2 - width / 2);
    pillWin.setBounds({ x, y: display.bounds.y, width, height: NOTCH_STAGE.height });
    pillWin.setIgnoreMouseEvents(true, { forward: true });
    return;
  }
  pillWin.setIgnoreMouseEvents(false);
  const wa = display.workArea;
  const x = Math.round(wa.x + (wa.width - pillWidth) / 2);
  pillWin.setBounds({ x, y: wa.y + 6, width: pillWidth, height: PILL_H });
}

type PillMode = "hidden" | "detected" | "recording" | "processing" | "done";
function pillState(): { mode: PillMode; app?: string | null; service?: string; icon?: string; recorder: RecorderSnapshot; conversationId?: number | null; notch: { width: number; height: number } | null; tucked: boolean } {
  const base = { recorder, app: detection.active?.app ?? recorder.app, service: detection.active?.service, icon: detection.active?.icon, notch: pillNotch(),
    tucked: pillHidden && recorder.status !== "idle" };
  // Hidden: on the notch the island tucks behind the camera (hovering it still opens Stop); elsewhere it hides.
  if (pillHidden && recorder.status !== "idle" && !base.notch) return { ...base, mode: "hidden" };
  if (recorder.status === "recording" || recorder.status === "starting") return { ...base, mode: "recording", app: recorder.app ?? base.app };
  if (recorder.status === "processing") return { ...base, mode: "processing", app: recorder.app ?? base.app };
  if (doneFlash && doneFlash.until > Date.now()) return { ...base, mode: "done", conversationId: doneFlash.conversationId };
  if (prefs.detectMeetings && detection.visible && detection.active) return { ...base, mode: "detected" };
  return { ...base, mode: "hidden" };
}

/** What the main window was last told about the detected call (sent again only when it changes). */
let detectionSent = "";

function pushPill(): void {
  const st = pillState();
  const det = { active: detection.active, visible: detection.visible && prefs.detectMeetings };
  const key = JSON.stringify(det);
  if (key !== detectionSent && mainWin && !mainWin.isDestroyed()) { detectionSent = key; mainWin.webContents.send("sutra:detection", det); }
  refreshTray();
  if (!pillWin || pillWin.isDestroyed()) return;
  pillWin.webContents.send("sutra:pill:state", st);
  const was = lastPillMode;
  lastPillMode = st.mode;
  if (st.notch) {
    // Notch: the window stays shown — transparent and click-through — so the island can grow out of and
    // shrink back into the camera, and its animations start on the first frame (a freshly shown window
    // only begins painting ~400 ms later). It moves to the cursor's screen when something new appears.
    if (!pillWin.isVisible() || (was === "hidden" && st.mode !== "hidden")) placePill();
    if (!pillWin.isVisible()) pillWin.showInactive();
    return;
  }
  if (st.mode === "hidden") {
    if (pillWin.isVisible()) pillWin.hide();
  } else if (!pillWin.isVisible()) {
    placePill();
    pillWin.showInactive();
  }
}

// ---- recorder control ------------------------------------------------------------------------------

function recorderCall(method: "start" | "stop", arg?: unknown): void {
  if (!mainWin) createMainWindow();
  const w = mainWin!;
  const js = `window.__sutraRecorder && window.__sutraRecorder.${method}(${arg === undefined ? "" : JSON.stringify(arg)})`;
  const exec = () => void w.webContents.executeJavaScript(js, true).catch(() => {});
  if (w.webContents.isLoading()) w.webContents.once("did-finish-load", () => setTimeout(exec, 300));
  else exec();
}

function startRecording(): void {
  recorderCall("start", { app: detection.active?.app ?? null });
}
function stopRecording(): void {
  recorderCall("stop");
}

function onRecorderState(snap: RecorderSnapshot): void {
  const prev = recorder.status;
  if (snap.askProject && !recorder.askProject) showMain();
  if (snap.status !== "recording" && snap.status !== "starting" && recorder.status === "recording") chosenScreen = null;
  recorder = snap;
  // Hidden only for what was on screen then: a new recording or the end of note-writing shows it again.
  if (snap.status === "idle" || (snap.status === "starting" && prev !== "starting")) pillHidden = false;
  if (prev === "processing" && snap.status === "idle" && !snap.error) {
    doneFlash = { conversationId: snap.conversationId ?? null, until: Date.now() + 9000 };
    if (doneTimer) clearTimeout(doneTimer);
    doneTimer = setTimeout(() => { doneFlash = null; pushPill(); }, 9100);
  }
  const capturing = (s: string) => s === "recording" || s === "starting";
  // Any recording (island, tray or the app window) follows the call it's for — the one detected now,
  // or the first one detected while it runs.
  if (capturing(snap.status) && !capturing(prev)) autoStop.recording(detection.active ?? null);
  if (!capturing(snap.status)) autoStop.idle();
  pushPill();
  if (quitAfterStop && snap.status === "idle") { quitting = true; app.quit(); }
}

async function onDetection(up: TrackerUpdate): Promise<void> {
  const active = up.active ? { ...up.active, icon: await appIcon(up.active.appPath) } : null;
  detection = { active, visible: up.visible };
  // The call we were recording has ended (and stays gone) → stop and write the notes.
  if (recorder.status === "recording") autoStop.update(up, prefs.autoStop);
  pushPill();
}

// ---- tray --------------------------------------------------------------------------------------------

function trayImage(): Electron.NativeImage {
  // macOS: a black "Template" image the menu bar recolours for light/dark; elsewhere a white glyph.
  // Electron picks up the @2x variant next to each file automatically on HiDPI screens.
  const name = isMac ? "trayTemplate.png" : "tray-light.png";
  for (const dir of [join(__dirname, "../renderer"), join(__dirname, "../../public")]) {
    const p = join(dir, name);
    if (existsSync(p)) return nativeImage.createFromPath(p);
  }
  return nativeImage.createEmpty();
}

/** The tray menu as last built: rebuilding it on every state push churned native menus all recording long. */
let trayKey = "";

function refreshTray(): void {
  if (!tray) return;
  const rec = recorder.status === "recording" || recorder.status === "starting";
  const key = `${rec}|${detection.active?.app ?? ""}|${pillHidden && recorder.status !== "idle"}|${prefs.detectMeetings}|${prefs.autoStop}`;
  if (key === trayKey) return;
  trayKey = key;
  tray.setToolTip(rec ? "Sutra — recording" : detection.active ? `Sutra — ${detection.active.app} in call` : "Sutra");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open Sutra", click: () => showMain() },
    { type: "separator" },
    rec
      ? { label: "Stop recording", click: () => stopRecording() }
      : { label: detection.active ? `Record ${detection.active.app} call` : "Start recording", click: () => startRecording() },
    ...(pillHidden && recorder.status !== "idle" ? [{ label: "Show recording pill", click: () => { pillHidden = false; pushPill(); } }] : []),
    { type: "separator" },
    { label: "Detect meetings automatically", type: "checkbox", checked: prefs.detectMeetings, click: (i) => setPrefs({ detectMeetings: i.checked }) },
    { label: "Stop when the call ends", type: "checkbox", checked: prefs.autoStop, click: (i) => setPrefs({ autoStop: i.checked }) },
    { type: "separator" },
    { label: "Quit Sutra", role: "quit" },
  ]));
}

// ---- detector + prefs ------------------------------------------------------------------------------

const detector = new MeetingDetector({ onChange: (up) => void onDetection(up) });

function setPrefs(patch: Partial<Prefs>): Prefs {
  if ("enabledEngines" in patch) {
    patch = { ...patch, enabledEngines: Array.isArray(patch.enabledEngines) ? patch.enabledEngines.filter(isAgentId) : null };
    setEnabledEngines(patch.enabledEngines ?? null);
  }
  prefs = { ...prefs, ...patch };
  savePrefs();
  if (prefs.detectMeetings) detector.start();
  else { detector.stop(); detection = { active: null, visible: false }; }
  pushPill();
  return prefs;
}

// ---- IPC ---------------------------------------------------------------------------------------------

function registerIpc(): void {
  ipcMain.handle("sutra:prefs:get", () => prefs);
  ipcMain.handle("sutra:capture:screens", () => ({
    screens: screensInOrder().map((d) => ({ id: d.id, label: d.label || `${d.size.width}×${d.size.height}` })),
    current: capturedScreen,
  }));
  // The window's frosted sidebar is drawn by macOS in ITS appearance; follow the app's theme so a light
  // app on a dark Mac isn't a light tint over dark blur (muddy grey).
  ipcMain.on("sutra:theme", (_e, t: unknown) => {
    if ((t !== "light" && t !== "dark") || t === prefs.theme) return;
    prefs.theme = t;
    savePrefs();
    nativeTheme.themeSource = t;
    if (isMac) mainWin?.setWindowButtonPosition(TRAFFIC_LIGHTS); // the appearance change resets them
  });
  ipcMain.handle("sutra:apple:add", (_e, kind: unknown, items: unknown) => addToApple(kind, items));
  ipcMain.handle("sutra:capture:use", (_e, id: unknown) => {
    if (typeof id === "number" && screen.getAllDisplays().some((d) => d.id === id)) chosenScreen = id;
  });
  ipcMain.handle("sutra:prefs:set", (_e, patch: Partial<Prefs>) => setPrefs(patch ?? {}));
  ipcMain.handle("sutra:detection:get", () => ({ active: detection.active, visible: detection.visible && prefs.detectMeetings }));
  ipcMain.on("sutra:recorder:state", (_e, snap: RecorderSnapshot) => onRecorderState(snap ?? { status: "idle" }));
  // Errors the windows caught (a screen that failed to draw, a rejected promise) — for sutra.log.
  ipcMain.on("sutra:log", (_e, kind: unknown, text: unknown) => logEvent(`page:${String(kind).slice(0, 40)}`, String(text)));
  // The live level goes straight to the pill's meter — nothing else (tray, main window) hears about it.
  ipcMain.on("sutra:recorder:level", (_e, v: unknown) => {
    if (pillWin && !pillWin.isDestroyed() && pillWin.isVisible()) pillWin.webContents.send("sutra:pill:level", Math.max(0, Math.min(1, Number(v) || 0)));
  });
  // Notch island: take clicks only while the pointer is over it.
  ipcMain.on("sutra:pill:hover", (_e, on: boolean) => {
    if (pillWin && pillNotch()) pillWin.setIgnoreMouseEvents(!on, { forward: true });
  });
  ipcMain.on("sutra:pill:resize", (_e, width: number) => {
    const w = Math.max(200, Math.min(640, Math.round(Number(width) || 360)));
    if (w === pillWidth) return;
    pillWidth = w;
    if (pillWin?.isVisible()) placePill();
  });
  ipcMain.on("sutra:pill:action", (_e, a: { type: string }) => {
    switch (a?.type) {
      case "record": startRecording(); break;
      case "stop": stopRecording(); break;
      case "dismiss": detector.dismiss(); break;
      case "hide": pillHidden = true; pushPill(); break;
      case "open": {
        const cid = doneFlash?.conversationId ?? recorder.conversationId;
        doneFlash = null;
        showMain(recorder.status === "idle" && cid ? `/m/${cid}` : "/live");
        pushPill();
        break;
      }
    }
  });
  // Real app logos by name (Google Chrome, WhatsApp, Zoom…) for places that only know the app name.
  ipcMain.handle("sutra:icon", async (_e, name: string) => {
    if (typeof name !== "string" || !name || name.length > 80) return null;
    if (detection.active?.app === name && detection.active.icon) return detection.active.icon;
    if (!isMac) return null;
    const p = macAppCandidates(name).find((c) => existsSync(c));
    return (await appIcon(p)) ?? null;
  });

  registerProjectFolderIpc();
  registerRecordingIpc();

  // The user's AI agent CLIs (Claude Code, Codex, Cursor, Gemini, Grok, Droid, Command Code) as the text engine.
  ipcMain.handle("sutra:ai:detect", (_e, refresh?: boolean) => detectAgents(refresh === true));
  ipcMain.handle("sutra:ai:run", (_e, id: AgentId, req: AgentRequest) => {
    if (!isAgentId(id)) throw new Error("unknown AI engine");
    const schema = req?.schema && typeof req.schema === "object" ? req.schema : undefined;
    // Only folders the user linked through the system picker; anything else is dropped.
    const workspace = grantedWorkspace(req?.workspace);
    // Screenshots by recording + frame name only (main decrypts them itself); labels are short tokens.
    const im = req?.images;
    const frames = Array.isArray(im?.frames) ? im!.frames.filter((f) => typeof f?.name === "string" && /^[A-Za-z0-9_-]{1,16}$/.test(String(f?.label))).slice(0, 30) : [];
    const images = Number.isInteger(im?.session) && frames.length ? { session: im!.session, frames: frames.map((f) => ({ name: f.name, label: f.label })) } : undefined;
    return runAgent(id, { system: String(req?.system ?? ""), user: String(req?.user ?? ""), schema, model: typeof req?.model === "string" ? req.model : null,
      ...(workspace.length ? { workspace } : {}), ...(images ? { images } : {}) });
  });

  // On-device speech: transcription + speaker separation (electron/speech/*, runs in a utility process).
  ipcMain.handle("sutra:stt:status", () => speechStatus());
  ipcMain.handle("sutra:stt:download", (e, id: string) =>
    downloadSpeechModel(String(id), (p) => { if (!e.sender.isDestroyed()) e.sender.send("sutra:stt:progress", p); }));
  ipcMain.handle("sutra:stt:cancel", () => cancelSpeechDownload());
  ipcMain.handle("sutra:stt:delete", (_e, id: string) => deleteSpeechModel(String(id)));
  ipcMain.handle("sutra:stt:transcribe", (_e, wav: ArrayBuffer, opts: { model?: unknown; language?: unknown; speakers?: unknown }) =>
    transcribeSpeech(wav, { model: String(opts?.model ?? ""), language: typeof opts?.language === "string" ? opts.language : null, speakers: opts?.speakers !== false }));

  ipcMain.handle("sutra:permissions:get", () => ({
    microphone: isMac || process.platform === "win32" ? systemPreferences.getMediaAccessStatus("microphone") : "granted",
    screen: isMac ? systemPreferences.getMediaAccessStatus("screen") : "granted",
  }));
  ipcMain.handle("sutra:permissions:request", async (_e, kind: "microphone" | "screen") => {
    if (!isMac) return true;
    if (kind === "microphone") return systemPreferences.askForMediaAccess("microphone");
    await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture");
    return false;
  });
}

// ---- settings: AI-tool connections (sutra:mcp:*) + backup files (sutra:backup:*) ------------------------
// Registered at load (ipcMain works before `ready`). The pairing token comes from the renderer, which
// owns it in the local DB; it's only used to write the configs the user asked for.

function registerMcpAndBackupIpc(): void {
  const tok = (t: unknown) => String(t ?? "");
  ipcMain.handle("sutra:mcp:status", (_e, token: string) => mcpStatus(tok(token)));
  ipcMain.handle("sutra:mcp:snippet", (_e, id: McpClientId | "other", token: string, url?: string) => mcpSnippet(id, tok(token), url));
  ipcMain.handle("sutra:mcp:install", (_e, id: McpClientId, token: string, url?: string) => mcpInstall(id, tok(token), url));
  ipcMain.handle("sutra:mcp:remove", (_e, id: McpClientId) => mcpRemove(id));
  ipcMain.handle("sutra:mcp:reveal", (_e, path: string) => { if (existsSync(String(path))) shell.showItemInFolder(String(path)); });

  // The backup is plaintext (it's the decrypted DB), so it's written 0600 to a place the user picks.
  ipcMain.handle("sutra:backup:save", async (e, json: string, filename: string) => {
    const owner = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const opts = { defaultPath: join(app.getPath("documents"), String(filename || "sutra-backup.json")), filters: [{ name: "Sutra backup", extensions: ["json"] }] };
    const r = owner ? await dialog.showSaveDialog(owner, opts) : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return null;
    writeFileSync(r.filePath, String(json), { mode: 0o600 });
    return r.filePath;
  });
}
registerMcpAndBackupIpc();

// ---- lifecycle -----------------------------------------------------------------------------------------

async function initAutoUpdate(): Promise<void> {
  if (!app.isPackaged) return; // inert in dev (no app-update.yml)
  try {
    const { autoUpdater } = await import("electron-updater");
    await autoUpdater.checkForUpdatesAndNotify();
  } catch {
    /* offline / no feed — never block the app */
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showMain());

  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === "media" || permission === "notifications"));
    loadPrefs();
    void userPath(); // resolve the login-shell PATH once, up front, so Record never waits on it
    const dbError = initDesktopStorage();
    if (dbError) dialog.showErrorBox("Sutra can't open its database", dbError);
    if (isMac && !app.isPackaged) {
      const icon = join(__dirname, "../../public/icon-512.png");
      if (existsSync(icon)) app.dock?.setIcon(nativeImage.createFromPath(icon));
    }
    registerIpc();
    // Phones paired in Settings → Phones send audio and AI jobs here (electron/pairing/*).
    initPairing(() => mainWin);
    createMainWindow();
    createPillWindow();
    tray = new Tray(trayImage());
    tray.on("click", () => { if (!isMac) showMain(); });
    refreshTray();
    if (prefs.detectMeetings) detector.start();
    readNotches();
    // Notches come and go with displays (lid closed, external monitor as main…).
    for (const ev of ["display-metrics-changed", "display-added", "display-removed"] as const) screen.on(ev as "display-added", () => readNotches());
    void initAutoUpdate();

    app.on("activate", () => showMain());
  });

  // Quitting mid-recording: stop first so the last window is transcribed and the notes get written
  // (the turns are already saved, so a later launch would recover anyway — this just avoids the wait).
  app.on("before-quit", (e) => {
    const busy = recorder.status === "recording" || recorder.status === "starting" || recorder.status === "processing";
    if (!quitting && busy && !quitAfterStop) {
      e.preventDefault();
      quitAfterStop = true;
      if (recorder.status !== "processing") stopRecording();
      setTimeout(() => { quitting = true; app.quit(); }, 60000); // never hang the quit forever
      return;
    }
    quitting = true;
    detector.stop();
    void stopPairing();
  });
  app.on("window-all-closed", () => {
    // Windows are hidden, not closed, until quit — nothing to do here.
  });
}
