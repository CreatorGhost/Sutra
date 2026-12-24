// Meeting auto-detection — the PURE half. The Electron main process (electron/meetingDetector.ts)
// gathers raw observations from the OS every few seconds (which app is using the microphone, open
// browser tabs, window titles, running processes); everything that turns those into "Google Chrome
// is in a call" lives here so it is deterministic and unit-tested. No Electron, no Node, no DOM.
//
// Signals, strongest first:
//   1. mic consumer  — the OS says app X is recording from the mic right now (Windows registry,
//                      PulseAudio/PipeWire). The most reliable "in a call" signal where available.
//   2. meeting tab   — a browser tab is on a meeting URL (meet.google.com/abc-defg-hij, …).
//   3. process       — a process that only exists during a call (Zoom's CptHost).
//   4. window title  — "Zoom Meeting", "Meet - abc-defg-hij", "… | Microsoft Teams" call windows.
// macOS exposes no mic-consumer API without native code, so there 2–4 carry the detection.
// Windows has no browser tabs to read: a browser holding the mic counts only alongside a meeting window
// title (Observation.browserNeedsService), which also names the service.

export interface MicConsumer { name?: string; path?: string }
export interface BrowserTab { browser: string; url: string }
export interface WindowInfo { title: string; app?: string }

export interface Observation {
  micConsumers?: MicConsumer[];
  tabs?: BrowserTab[];
  windows?: WindowInfo[];
  /** Executable names or full paths of running processes. */
  processes?: string[];
  /** A browser holding the mic is a call only when a meeting tab or window title names the service (and
   *  then it's reported under that service). Set on Windows, where browsers also hold the mic for voice
   *  typing, voice notes and the like, and no tabs can be read. */
  browserNeedsService?: boolean;
}

export interface Detection {
  /** The app hosting the call, as people know it: "Google Chrome", "Zoom", "Microsoft Teams". */
  app: string;
  /** The meeting service when known: "Google Meet", "Zoom", "Microsoft Teams", … */
  service?: string;
  /** Path to the app/executable, for the OS icon (best-effort). */
  appPath?: string;
  source: "mic" | "tab" | "process" | "window";
  /** Stable identity for debouncing / dismissal. */
  key: string;
}

// ---- app naming -----------------------------------------------------------------------------------

const BROWSERS = new Set(["Google Chrome", "Microsoft Edge", "Firefox", "Safari", "Arc", "Brave Browser", "Chromium", "Opera", "Vivaldi", "Comet", "Helium", "Dia", "Zen", "Orion", "ego lite"]);

/** Executable / bundle / package ids → the product name people recognise. Keys are lowercase. */
const KNOWN_APPS: Record<string, string> = {
  "chrome": "Google Chrome", "google chrome": "Google Chrome", "chrome.exe": "Google Chrome", "google-chrome": "Google Chrome",
  "msedge": "Microsoft Edge", "msedge.exe": "Microsoft Edge", "microsoft edge": "Microsoft Edge",
  "firefox": "Firefox", "firefox.exe": "Firefox", "safari": "Safari", "arc": "Arc", "arc.exe": "Arc",
  "brave": "Brave Browser", "brave.exe": "Brave Browser", "brave browser": "Brave Browser",
  "chromium": "Chromium", "chromium-browser": "Chromium", "opera": "Opera", "opera.exe": "Opera", "vivaldi": "Vivaldi", "vivaldi.exe": "Vivaldi",
  "comet": "Comet", "comet.exe": "Comet", "helium": "Helium", "helium.exe": "Helium", "dia": "Dia", "zen": "Zen", "zen.exe": "Zen", "orion": "Orion", "ego lite": "ego lite",
  "zoom": "Zoom", "zoom.us": "Zoom", "zoom.exe": "Zoom", "cpthost": "Zoom", "cpthost.exe": "Zoom",
  "teams": "Microsoft Teams", "teams.exe": "Microsoft Teams", "ms-teams": "Microsoft Teams", "ms-teams.exe": "Microsoft Teams",
  "microsoft teams": "Microsoft Teams", "microsoft teams (work or school)": "Microsoft Teams", "msteams": "Microsoft Teams",
  "slack": "Slack", "slack.exe": "Slack", "discord": "Discord", "discord.exe": "Discord",
  "webex": "Webex", "webex.exe": "Webex", "ciscocollabhost": "Webex", "ciscocollabhost.exe": "Webex", "cisco webex meetings": "Webex",
  "facetime": "FaceTime", "whatsapp": "WhatsApp", "whatsapp.exe": "WhatsApp", "skype": "Skype", "skype.exe": "Skype",
  "telegram": "Telegram", "telegram.exe": "Telegram", "signal": "Signal", "signal.exe": "Signal",
  "gotomeeting": "GoTo Meeting", "g2mcomm.exe": "GoTo Meeting", "bluejeans": "BlueJeans", "ringcentral": "RingCentral",
};

/** macOS bundle identifiers → product name. Helper processes ("com.google.Chrome.helper.renderer") map
 *  to their parent app by prefix. */
const BUNDLE_IDS: [string, string][] = [
  ["com.google.Chrome", "Google Chrome"], ["com.microsoft.edgemac", "Microsoft Edge"], ["org.mozilla.firefox", "Firefox"],
  ["com.apple.Safari", "Safari"], ["com.apple.WebKit", "Safari"], ["company.thebrowser.Browser", "Arc"], ["com.brave.Browser", "Brave Browser"],
  ["org.chromium.Chromium", "Chromium"], ["com.vivaldi.Vivaldi", "Vivaldi"], ["com.operasoftware.Opera", "Opera"],
  ["ai.perplexity.comet", "Comet"], ["net.imput.helium", "Helium"], ["company.thebrowser.dia", "Dia"], ["app.zen-browser.zen", "Zen"],
  ["com.kagi.kagimacOS", "Orion"], ["com.citrolabs.ego.lite", "ego lite"],
  ["us.zoom.xos", "Zoom"], ["com.microsoft.teams", "Microsoft Teams"], ["com.tinyspeck.slackmacgap", "Slack"], ["com.hnc.Discord", "Discord"],
  ["net.whatsapp.WhatsApp", "WhatsApp"], ["desktop.WhatsApp", "WhatsApp"], ["com.apple.FaceTime", "FaceTime"], ["com.apple.avconferenced", "FaceTime"],
  ["com.cisco.webexmeetingsapp", "Webex"], ["Cisco-Systems.Spark", "Webex"], ["com.skype.skype", "Skype"],
  ["ru.keepcoder.Telegram", "Telegram"], ["org.telegram.desktop", "Telegram"], ["org.whispersystems.signal-desktop", "Signal"],
];

export function appFromBundleId(id: string | null | undefined): string | null {
  const s = String(id ?? "");
  for (const [prefix, name] of BUNDLE_IDS) if (s === prefix || s.startsWith(prefix + ".")) return name;
  return null;
}

/** Where an app usually lives on macOS — used to find its real icon when we only know its name. */
export function macAppCandidates(app: string): string[] {
  const special: Record<string, string[]> = {
    "Zoom": ["zoom.us"], "Microsoft Teams": ["Microsoft Teams", "Microsoft Teams (work or school)", "Microsoft Teams classic"],
    "Webex": ["Webex", "Cisco Webex Meetings"], "FaceTime": ["FaceTime"], "Safari": ["Safari"],
  };
  const names = special[app] ?? [app];
  return names.flatMap((n) => [`/Applications/${n}.app`, `/System/Applications/${n}.app`, `/System/Cryptexes/App/System/Applications/${n}.app`]);
}

/** Store-app package family prefixes (Windows "packaged" mic consumers). */
const PACKAGE_APPS: [RegExp, string][] = [
  [/^MSTeams_/i, "Microsoft Teams"], [/^MicrosoftTeams/i, "Microsoft Teams"], [/WhatsAppDesktop/i, "WhatsApp"],
  [/SkypeApp/i, "Skype"], [/Zoom/i, "Zoom"], [/Discord/i, "Discord"], [/Slack/i, "Slack"],
];

/** Apps that use the mic but are never "a call": ourselves, OS services, meters, dictation. */
const IGNORED = /(^|[\\/])(sutra|electron|coreaudiod|siri|dictation|pavucontrol|pulseaudio|pipewire|wireplumber|speech|voice ?memos|obs|audacity)(\.exe|\.app)?$/i;

/** Names that can host calls when they hold the mic (anything else is ignored as a mic consumer). */
const CALL_CAPABLE = new Set([...BROWSERS, "Zoom", "Microsoft Teams", "Slack", "Discord", "Webex", "FaceTime", "WhatsApp", "Skype", "Telegram", "Signal", "GoTo Meeting", "BlueJeans", "RingCentral"]);

/** Friendly app name from an executable path, a macOS bundle path, a Windows registry key, or a name. */
export function appName(raw: string): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  // macOS bundle: …/Google Chrome.app/Contents/MacOS/Google Chrome → "Google Chrome"
  const bundle = s.match(/([^/]+)\.app(?:\/|$)/);
  if (bundle) return KNOWN_APPS[bundle[1].toLowerCase()] ?? bundle[1];
  for (const [re, name] of PACKAGE_APPS) if (re.test(s) && !/[\\/#]/.test(s)) return name;
  const base = s.split(/[\\/#]/).pop() ?? s;
  const known = KNOWN_APPS[base.toLowerCase()] ?? KNOWN_APPS[base.toLowerCase().replace(/\.exe$/, "")];
  if (known) return known;
  return base.replace(/\.exe$/i, "");
}

/** macOS: the .app bundle path for an executable path (for the icon); null elsewhere. */
export function bundlePath(execPath: string): string | null {
  const m = String(execPath ?? "").match(/^(.*?\.app)(?:\/|$)/);
  return m ? m[1] : null;
}

export const isBrowser = (name: string) => BROWSERS.has(name);

// ---- service rules ------------------------------------------------------------------------------

const URL_RULES: [RegExp, string][] = [
  [/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:[/?#]|$)/i, "Google Meet"],
  [/^https:\/\/([\w-]+\.)?zoom\.(us|com)\/wc\//i, "Zoom"],
  [/^https:\/\/app\.zoom\.us\/wc\//i, "Zoom"],
  [/^https:\/\/teams\.(microsoft|live)\.com\/.*(meetup-join|light-meetings|pre-join-calling|\/meet\/|calling|meetingjoin)/i, "Microsoft Teams"],
  [/^https:\/\/app\.slack\.com\/huddle\//i, "Slack Huddle"],
  [/^https:\/\/([\w-]+\.)?webex\.com\/(meet|wbxmjs|webappng)/i, "Webex"],
  [/^https:\/\/whereby\.com\/[\w-]+\/?(?:[?#]|$)/i, "Whereby"],
  [/^https:\/\/meet\.jit\.si\/[^/?#]+/i, "Jitsi Meet"],
  [/^https:\/\/around\.co\/r\//i, "Around"],
  [/^https:\/\/([\w-]+\.)?gather\.town\/app\//i, "Gather"],
];

const TITLE_RULES: [RegExp, string, string | null][] = [
  // [pattern, service, app when the title alone implies it (null → the window's own app / a browser)]
  [/^Zoom (Meeting|Webinar)\b/i, "Zoom", "Zoom"],
  [/^Meet\s*[-–—:]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i, "Google Meet", null],
  [/^Meet\s*[-–—]\s*\S/i, "Google Meet", null],
  [/\b(Meeting|Call)\b.*\|\s*Microsoft Teams/i, "Microsoft Teams", "Microsoft Teams"],
  [/^Microsoft Teams\s*[-–|]\s*.*\b(Meeting|Call)\b/i, "Microsoft Teams", "Microsoft Teams"],
  [/\bHuddle\b/i, "Slack Huddle", "Slack"],
  [/^(Cisco )?Webex( Meetings?)?\b.*(Meeting|Personal Room)/i, "Webex", "Webex"],
];

const PROCESS_RULES: [RegExp, string, string][] = [
  // Zoom spawns CptHost only while a meeting is in progress (macOS + Windows).
  [/(^|[\\/])CptHost(\.exe)?$/i, "Zoom", "Zoom"],
];

/** The browser a window belongs to, from the title Windows/Linux browsers give their windows ("Meet -
 *  abc-defg-hij - Google Chrome", "… - Profile 1 - Microsoft​ Edge", "… — Mozilla Firefox"); null when
 *  the title doesn't say (macOS titles never do). */
export function browserFromWindowTitle(title: string): string | null {
  const t = String(title ?? "").replace(/\u200b/g, "").trim();
  const m = t.match(/\s[-–—]\s(Google Chrome|Microsoft Edge|Mozilla Firefox|Firefox(?: Developer Edition| Nightly)?|Brave|Opera|Vivaldi|Chromium|Arc|Zen Browser)(?:\s+(?:Private Browsing|\([^)]*\)))?$/i);
  if (!m) return null;
  const n = m[1].toLowerCase();
  if (n === "google chrome") return "Google Chrome";
  if (n === "microsoft edge") return "Microsoft Edge";
  if (n.includes("firefox")) return "Firefox";
  if (n === "brave") return "Brave Browser";
  if (n === "zen browser") return "Zen";
  return m[1][0].toUpperCase() + m[1].slice(1).toLowerCase(); // Opera, Vivaldi, Chromium, Arc
}

/** The meeting service a window's title shows, preferring `browser`'s own windows (any window whose
 *  owner isn't known comes second; another browser's windows never count). */
function titleService(windows: WindowInfo[], browser: string): string | null {
  const owned = (w: WindowInfo) => (w.app ? appName(w.app) : browserFromWindowTitle(w.title));
  for (const pass of [(o: string | null) => o === browser, (o: string | null) => o == null]) {
    for (const w of windows) {
      if (!pass(owned(w))) continue;
      const hit = TITLE_RULES.find(([re]) => re.test(w.title));
      if (hit) return hit[1];
    }
  }
  return null;
}

export function serviceForUrl(url: string): string | null {
  for (const [re, svc] of URL_RULES) if (re.test(url)) return svc;
  return null;
}

const key = (app: string, service?: string) => `${app}|${service ?? ""}`;

/** Decide whether a call is in progress from one round of observations. PURE. */
export function detectMeeting(obs: Observation): Detection | null {
  const tabs = obs.tabs ?? [];
  const tabHit = tabs.map((t) => ({ t, svc: serviceForUrl(t.url) })).find((x) => x.svc);

  // 1) mic consumers — the app actually holding the mic
  for (const c of obs.micConsumers ?? []) {
    const raw = c.path || c.name || "";
    if (!raw || IGNORED.test(raw) || IGNORED.test(c.name ?? "")) continue;
    // Path first (…/Google Chrome.app/… → the outer app), then a macOS bundle id, then the name.
    const app = (c.path ? appName(c.path) : "") || appFromBundleId(c.name) || appName(c.name ?? raw);
    if (IGNORED.test(app) || !CALL_CAPABLE.has(app)) continue;
    let svc = isBrowser(app) ? (tabHit && tabHit.t.browser === app ? tabHit.svc! : undefined) : app;
    if (!svc && obs.browserNeedsService) {
      // Windows: a browser on the mic is a call only with a meeting window open (voice typing isn't).
      svc = titleService(obs.windows ?? [], app) ?? undefined;
      if (!svc) continue;
    }
    return { app, service: svc, appPath: c.path, source: "mic", key: key(app, svc) };
  }

  // 2) a meeting URL open in a browser
  if (tabHit) return { app: tabHit.t.browser, service: tabHit.svc!, source: "tab", key: key(tabHit.t.browser, tabHit.svc!) };

  // 3) call-only processes
  for (const p of obs.processes ?? []) {
    for (const [re, svc, app] of PROCESS_RULES) {
      if (re.test(p)) return { app, service: svc, source: "process", key: key(app, svc) };
    }
  }

  // 4) window titles
  for (const w of obs.windows ?? []) {
    for (const [re, svc, fixedApp] of TITLE_RULES) {
      if (!re.test(w.title)) continue;
      // The browser showing it when the title says so (Zoom's or Teams' web client too); else the app the
      // title implies; else "Browser" (sameCall matches it to the call seen through another signal).
      const owner = w.app ? appName(w.app) : browserFromWindowTitle(w.title);
      const app = owner && isBrowser(owner) ? owner : fixedApp ?? owner ?? "Browser";
      return { app, service: svc, source: "window", key: key(app, svc) };
    }
  }
  return null;
}

// ---- which window is the call ---------------------------------------------------------------------

export interface ScreenWindow { app: string; title: string; x: number; y: number; width: number; height: number }

/** The window showing the call, front-most first: a meeting title, else the detected app's window (a
 *  browser's audible tab 🔊 first), else any audible window. Null → caller keeps its default screen. PURE. */
export function meetingWindow(windows: ScreenWindow[], d: Pick<Detection, "app"> | null): ScreenWindow | null {
  const ws = windows.filter((w) => w.width >= 200 && w.height >= 150 && !IGNORED.test(w.app));
  const audible = (w: ScreenWindow) => w.title.includes("🔊");
  const titled = ws.find((w) => TITLE_RULES.some(([re]) => re.test(w.title)));
  if (titled) return titled;
  const mine = d ? ws.filter((w) => appName(w.app) === d.app) : [];
  return mine.find(audible) ?? mine.find((w) => w.title) ?? mine[0] ?? ws.find(audible) ?? null;
}

// ---- debounce / dismissal state machine -----------------------------------------------------------

/** One call seen through different signals on different ticks: the mic/tab say "Google Chrome|Google Meet",
 *  a window title says "Browser|Google Meet", and the mic alone (tab not matched yet) "Google Chrome|".
 *  Treating those as different calls ended the first one mid-meeting — and auto-stopped its recording. */
export function sameCall(a: Pick<Detection, "app" | "service" | "key">, b: Pick<Detection, "app" | "service" | "key">): boolean {
  if (a.key === b.key) return true;
  if (a.service && b.service) return a.service === b.service;
  return a.app === b.app || a.app === "Browser" || b.app === "Browser";
}

export interface TrackerUpdate {
  /** The call currently considered active (after debouncing), or null. */
  active: Detection | null;
  /** Whether the pill should offer to record (active and not dismissed). */
  visible: boolean;
  /** Set on the tick a previously-active call ends. */
  ended?: Detection;
  changed: boolean;
}

/**
 * Debounces raw per-tick detections so a flickering signal doesn't flash the pill: a call must be seen
 * `raiseAfter` consecutive ticks to become active and missed `clearAfter` consecutive ticks to end.
 * Dismissing hides the prompt for THIS call only — it re-arms once that call ends.
 */
export class DetectionTracker {
  private active: Detection | null = null;
  private pending: Detection | null = null;
  private hits = 0;
  private misses = 0;
  private dismissedKey: string | null = null;

  constructor(private readonly raiseAfter = 2, private readonly clearAfter = 3) {}

  update(det: Detection | null): TrackerUpdate {
    let changed = false;
    let ended: Detection | undefined;
    if (det) {
      this.misses = 0;
      if (this.active && sameCall(this.active, det)) {
        // The same call (maybe through another signal): refresh its details without a state change, keeping
        // its identity — the key auto-stop and dismissal match on — and the best name/service seen so far.
        const a = this.active;
        this.active = { ...det, key: a.key, app: det.app === "Browser" ? a.app : det.app, service: det.service ?? a.service, appPath: det.appPath ?? a.appPath };
        // Reported when the evidence changes (mic → window title): auto-stop treats "only the title is
        // left" as the call being over once the mic has been seen (see AutoStop).
        if (det.source !== a.source) changed = true;
      } else {
        if (this.pending && sameCall(this.pending, det)) this.hits++;
        else { this.pending = det; this.hits = 1; }
        if (this.hits >= this.raiseAfter) {
          if (this.active) ended = this.active;
          this.active = det;
          this.pending = null;
          this.hits = 0;
          changed = true;
        }
      }
    } else {
      this.pending = null;
      this.hits = 0;
      if (this.active && ++this.misses >= this.clearAfter) {
        ended = this.active;
        this.active = null;
        this.misses = 0;
        changed = true;
      }
    }
    if (ended && ended.key === this.dismissedKey) this.dismissedKey = null;
    return { active: this.active, visible: this.visible, ended, changed };
  }

  /** Hide the prompt for the current call (re-arms when it ends). */
  dismiss(): void {
    if (this.active) this.dismissedKey = this.active.key;
  }

  get visible(): boolean {
    return !!this.active && this.active.key !== this.dismissedKey;
  }

  get current(): Detection | null {
    return this.active;
  }
}

/**
 * "Stop when the call ends", forgiving. A call can vanish for a moment — a Meet seen only through its
 * window title disappears while you look at another Chrome tab — so the recording stops only after the
 * call it was started for has stayed gone for `graceMs`, and never if it comes back first.
 */
export class AutoStop {
  private call: Detection | null = null;
  private timer: unknown = null;
  /** The call was seen holding the mic: from then on, losing the mic means it's over, whatever the window
   *  title says (Meet's tab keeps "Meet – …" after you leave). */
  private micSeen = false;

  constructor(
    private readonly stop: () => void,
    private readonly graceMs = 45_000,
    /** Only the window title left after the call held the mic: likely left — or muted in an app that
     *  releases the mic while muted, so wait longer before calling it over. */
    private readonly titleOnlyGraceMs = 120_000,
    private readonly timers: { set: (fn: () => void, ms: number) => unknown; clear: (t: unknown) => void } =
      { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>) },
  ) {}

  /** A recording started (for this call, when one is detected — else the first call seen during it). */
  recording(call: Detection | null): void { this.cancel(); this.call = call; this.micSeen = call?.source === "mic"; }
  /** The recording ended for any reason. */
  idle(): void { this.cancel(); this.call = null; this.micSeen = false; }

  /** Each detector change while recording. */
  update(up: Pick<TrackerUpdate, "active" | "ended">, enabled: boolean): void {
    // A recording started before the call was detected (or from the app window) follows the first call seen.
    if (!this.call && up.active) { this.call = up.active; this.micSeen = up.active.source === "mic"; }
    const call = this.call;
    if (!call) return;
    const same = !!up.active && sameCall(up.active, call);
    if (same && up.active!.source === "mic") this.micSeen = true;
    const present = same && !(this.micSeen && up.active!.source !== "mic");
    if (present) { this.cancel(); return; } // it's back (or never left)
    if (enabled && !this.timer) {
      const wait = same ? this.titleOnlyGraceMs : this.graceMs;
      this.timer = this.timers.set(() => { this.timer = null; if (this.call === call) this.stop(); }, wait);
    }
  }

  private cancel(): void {
    if (this.timer) this.timers.clear(this.timer);
    this.timer = null;
  }
}

// ---- platform output parsers (pure; the detector feeds them raw command output) -------------------

/**
 * Windows: parse `reg query HKCU\…\CapabilityAccessManager\ConsentStore\microphone /s`. An app is using
 * the mic right now when its key has LastUsedTimeStart > 0 and LastUsedTimeStop == 0. NonPackaged keys
 * encode the exe path with '#' for '\'; packaged (Store) apps use their package family name.
 */
export function parseWindowsMicRegistry(text: string): MicConsumer[] {
  const out: MicConsumer[] = [];
  let keyName: string | null = null;
  let start = 0n, stop = -1n;
  const flush = () => {
    if (keyName && start > 0n && stop === 0n) {
      const leaf = keyName.split("\\").pop() ?? "";
      const isPath = leaf.includes("#");
      const path = isPath ? leaf.replace(/#/g, "\\") : undefined;
      out.push({ name: appName(isPath ? path! : leaf), path });
    }
    start = 0n; stop = -1n;
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^HKEY_/i.test(line.trim())) { flush(); keyName = line.trim(); continue; }
    const m = line.match(/^\s*(LastUsedTimeStart|LastUsedTimeStop)\s+REG_QWORD\s+0x([0-9a-f]+)/i);
    if (!m) continue;
    const v = BigInt("0x" + m[2]);
    if (m[1].toLowerCase() === "lastusedtimestart") start = v; else stop = v;
  }
  flush();
  // The parent "NonPackaged" key itself has no values; leaves only. Dedupe by name.
  const seen = new Set<string>();
  return out.filter((c) => c.name && !/^(NonPackaged|microphone)$/i.test(c.name) && !seen.has(c.name!) && (seen.add(c.name!), true));
}

/** Linux: parse `pactl list source-outputs` — every block is an app currently recording. */
export function parsePactlSourceOutputs(text: string): MicConsumer[] {
  const out: MicConsumer[] = [];
  for (const block of text.split(/\n(?=Source Output #)/)) {
    if (!/Source Output #/.test(block)) continue;
    if (/Corked:\s*yes/i.test(block)) continue; // paused stream
    const prop = (k: string) => block.match(new RegExp(`${k.replace(/\./g, "\\.")}\\s*=\\s*"([^"]*)"`))?.[1];
    const binary = prop("application.process.binary");
    const name = prop("application.name") || binary;
    if (!name) continue;
    if (/pavucontrol|pulseaudio|pipewire|peak detect/i.test(`${name} ${prop("application.id") ?? ""} ${prop("media.name") ?? ""}`)) continue;
    out.push({ name: appName(binary || name), path: binary });
  }
  return out;
}

/** Windows: image names from `tasklist /fo csv /nh` ("CptHost.exe","1234","Console","1","12,345 K");
 *  the "INFO: No tasks are running…" line when nothing matched a filter yields nothing. */
export function parseTasklistCsv(text: string): string[] {
  const out: string[] = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)","\d+"/);
    if (m) out.push(m[1]);
  }
  return out;
}

/** Extract every http(s) URL from AppleScript/osascript list output ("url1, url2, url3"). */
export function parseUrlList(text: string): string[] {
  return (String(text ?? "").match(/https?:\/\/[^\s,]+/g) ?? []);
}
