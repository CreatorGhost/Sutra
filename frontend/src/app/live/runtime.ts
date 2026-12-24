// Live assist in the app: one engine (src/local/liveAssist.ts) for the whole app, wired to the real
// provider, retrieval and storage; the user's choices (Settings keys below); whether an AI engine is there
// to use; and the card the pill shows while Sutra's window is behind the call. The recorder feeds it lines
// (begin / addTurns / end); the live view and the pill read it through the hooks.
//
// Settings: live_assist (bool, default off until turned on once), live_assist_ack (the one-line privacy
// note was seen), live_translate (bool), live_translate_to ("english" | "devanagari" | "hinglish"),
// live_show ("translated" | "original" | "both").
import { useSyncExternalStore } from "react";
import { api, SETTINGS_CHANGED_EVENT } from "../../local/sutra";
import { LiveAssistEngine, type AskedCard, type LiveAssistSnapshot } from "../../local/liveAssist";
import { insertLiveQuestion, liveMemory, setLiveQuestionDismissed, storeLiveTranslations } from "../../local/liveAssistRepo";
import { isLiveLang, type LiveLang } from "../../local/liveAssistPrompts";
import { LANGS, resolveProvider, type Lang } from "../../providers";
import { AI_ENGINE_EVENT, type EngineUse } from "../../providers/agentProvider";
import { AGENTS, autoEngine, agentUsable, isAgentId } from "../../shared/agentProtocol";
import { desktop, type PillAsk } from "../../desktop/bridge";
import { pairingActive } from "../../pairing/model";
import { PILL_ASK_MS } from "./pillAsk";

export type ShowMode = "translated" | "original" | "both";
export interface LiveSettings { assist: boolean; ack: boolean; translate: boolean; translateTo: LiveLang; show: ShowMode; loaded: boolean }

function store<T>(initial: T) {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(v: T) { if (Object.is(v, value)) return; value = v; for (const f of subs) { try { f(); } catch { /* listener */ } } },
    subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; },
  };
}

// ---- engine --------------------------------------------------------------------------------------------

let lastEngine: { label: string; at: number } | null = null;
const providerNow = async () => resolveProvider(await api.getSettings());

export const liveAssist = new LiveAssistEngine({
  provider: providerNow,
  ownerPersonId: async () => {
    const me = ((await api.listPeople().catch(() => [])) as any[]).find((p) => p.is_me);
    return me ? Number(me.id) : null;
  },
  memory: async (text, projectId) => liveMemory(text, projectId, await providerNow()),
  saveQuestion: (c) => insertLiveQuestion(c),
  storeTranslations: (rows) => storeLiveTranslations(rows),
  // Written into the transcript only when it is what English mode would store after the meeting anyway;
  // otherwise the translation is shown live and the transcript keeps the language picked in Settings.
  persistTranslations: async (to) => {
    if (to !== "english") return false;
    const lang = ((await api.getSettings())["transcript_lang"] as Lang) || "english";
    return !!(LANGS[lang] ?? LANGS.english).translate;
  },
  engineLabel: () => (lastEngine && Date.now() - lastEngine.at < 30_000 ? lastEngine.label : desktop ? null : "Sutra cloud"),
});

if (typeof window !== "undefined") {
  // Any AI answer means the engine works again: resume a paused Live assist, and remember who answered.
  window.addEventListener(AI_ENGINE_EVENT, (e) => {
    const d = (e as CustomEvent<EngineUse>).detail;
    if (d?.engine && isAgentId(d.engine)) lastEngine = { label: AGENTS[d.engine].label, at: Date.now() };
    liveAssist.engineRecovered();
  });
}

export function useLiveAssist(): LiveAssistSnapshot {
  return useSyncExternalStore(liveAssist.subscribe, liveAssist.snapshot, liveAssist.snapshot);
}

// ---- settings ------------------------------------------------------------------------------------------

const settingsStore = store<LiveSettings>({ assist: false, ack: false, translate: false, translateTo: "english", show: "translated", loaded: false });
const readSettings = (s: Record<string, unknown>): LiveSettings => ({
  assist: s["live_assist"] === true,
  ack: s["live_assist_ack"] === true,
  translate: s["live_translate"] === true,
  translateTo: isLiveLang(s["live_translate_to"]) ? s["live_translate_to"] : "english",
  show: s["live_show"] === "original" || s["live_show"] === "both" ? s["live_show"] : "translated",
  loaded: true,
});
let userName: string | null = null;
async function loadSettings(): Promise<LiveSettings> {
  const s = await api.getSettings().catch(() => ({} as Record<string, unknown>));
  const next = readSettings(s);
  settingsStore.set(next);
  const me = ((await api.listPeople().catch(() => [])) as any[]).find((p) => p.is_me && !/^me$/i.test(String(p.canonical_name ?? "").trim()));
  userName = me ? String(me.canonical_name) : null;
  applyConfig();
  return next;
}
let loading: Promise<LiveSettings> | null = null;
export const liveSettingsReady = () => (loading ??= loadSettings());
if (typeof window !== "undefined") {
  void liveSettingsReady();
  window.addEventListener(SETTINGS_CHANGED_EVENT, (e) => {
    const keys = ((e as CustomEvent<string[]>).detail ?? []) as string[];
    if (keys.includes("ai_engine") || keys.some((k) => k.startsWith("ai_model_"))) { liveAssist.engineRecovered(); void refreshAvailability(); }
    void loadSettings();
  });
}

export const getLiveSettings = () => settingsStore.get();
export const subscribeLiveSettings = (f: () => void) => settingsStore.subscribe(f);
export function useLiveSettings(): LiveSettings {
  return useSyncExternalStore(settingsStore.subscribe, settingsStore.get, settingsStore.get);
}
/** Save Live assist choices (remembered in Settings). */
export async function setLiveSettings(patch: Partial<Omit<LiveSettings, "loaded">>): Promise<void> {
  settingsStore.set({ ...settingsStore.get(), ...patch });
  applyConfig();
  const map: Record<string, unknown> = {};
  if (patch.assist !== undefined) map["live_assist"] = patch.assist;
  if (patch.ack !== undefined) map["live_assist_ack"] = patch.ack;
  if (patch.translate !== undefined) map["live_translate"] = patch.translate;
  if (patch.translateTo !== undefined) map["live_translate_to"] = patch.translateTo;
  if (patch.show !== undefined) map["live_show"] = patch.show;
  await api.putSettings(map).catch((e) => console.warn("[sutra] live assist settings not saved", e));
}
/** Shorter windows while Live assist or live translation is on, so text (and questions) arrive sooner. */
export const wantsFastWindows = () => { const s = settingsStore.get(); return s.assist || s.translate; };

// ---- the recording it follows ----------------------------------------------------------------------

let project: { id: number | null; name: string | null } = { id: null, name: null };
function applyConfig(): void {
  const s = settingsStore.get();
  const ok = availabilityStore.get().state !== "phone";
  liveAssist.configure({ assist: ok && s.assist, translateTo: ok && s.translate ? s.translateTo : null, userName, projectId: project.id, projectName: project.name });
}

/** A recording started (desktop, or a phone/browser that isn't sending its audio to a paired computer). */
export function beginLive(sessionId: number, startedAt: number, proj?: { id: number | null; name: string | null }): void {
  try {
    project = proj ?? { id: null, name: null };
    liveAssist.begin(sessionId, startedAt);
    applyConfig();
    void refreshAvailability();
  } catch (e) { console.warn("[sutra] live assist didn't start", e); }
}
export function addLiveTurns(turns: any[]): void {
  try { liveAssist.addTurns(turns); } catch { /* never the recording's problem */ }
}
export function endLive(): void {
  try { liveAssist.end(); pillAskStore.set(null); } catch { /* ignore */ }
}
/** The project changed mid-recording: retrieval and answers follow at once. */
export function setLiveProject(proj: { id: number | null; name: string | null }): void {
  project = proj;
  applyConfig();
}

export async function dismissCard(c: AskedCard): Promise<void> {
  liveAssist.dismiss(c.key);
  if (pillAskStore.get()?.key === c.key) pillAskStore.set(null);
  if (c.id != null) await setLiveQuestionDismissed(c.id).catch(() => {});
}

// ---- is there an engine? -------------------------------------------------------------------------------

export interface Availability {
  /** ready: an engine answers; none: no engine connected; phone: this phone sends its audio to a computer;
   *  checking: not known yet. */
  state: "checking" | "ready" | "none" | "phone";
  /** "Claude Code", "Sutra's cloud AI"… */
  engine: string | null;
  /** The engine runs on this device (nothing leaves it). */
  local: boolean;
}
const availabilityStore = store<Availability>({ state: "checking", engine: null, local: false });
export async function refreshAvailability(): Promise<Availability> {
  let a: Availability;
  try {
    const s = await api.getSettings();
    if (!desktop && pairingActive(s)) a = { state: "phone", engine: null, local: false };
    else if (!desktop) {
      const p = resolveProvider(s);
      a = p.id === "ondevice" ? { state: "ready", engine: "the on-device model", local: true } : { state: "ready", engine: "Sutra's cloud AI", local: false };
    } else {
      const list = await desktop.ai.detect().catch(() => []);
      const chosen = s["ai_engine"];
      const st = isAgentId(chosen) ? list.find((x) => x.id === chosen) ?? null : autoEngine(list);
      const usable = st && (agentUsable(st) || (st.installed && st.signedIn !== false));
      a = usable ? { state: "ready", engine: AGENTS[st.id].label, local: false } : { state: "none", engine: null, local: false };
    }
  } catch { a = { state: "none", engine: null, local: false }; }
  const was = availabilityStore.get();
  if (was.state !== a.state || was.engine !== a.engine || was.local !== a.local) availabilityStore.set(a);
  applyConfig();
  return a;
}
export function useLiveAvailability(): Availability {
  return useSyncExternalStore(availabilityStore.subscribe, availabilityStore.get, availabilityStore.get);
}

// ---- the pill ------------------------------------------------------------------------------------------

const pillAskStore = store<PillAsk | null>(null);
export const getPillAsk = () => pillAskStore.get();
export const subscribePillAsk = (f: () => void) => pillAskStore.subscribe(f);
/** The card to bring into view when Sutra's window comes forward (the pill was clicked). */
let focusKey: string | null = null;
export const takeFocusCard = () => { const k = focusKey; focusKey = null; return k; };

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/** Sutra's window isn't what the user is looking at (hidden, minimised, or behind the call app). */
const windowAway = () => typeof document !== "undefined" && (document.visibilityState === "hidden" || !document.hasFocus());

let pillTimer: ReturnType<typeof setTimeout> | null = null;
liveAssist.onCard((c) => {
  if (!desktop || !windowAway()) return;
  focusKey = c.key;
  pillAskStore.set({ key: c.key, question: short(c.question, 110), answer: short(c.answer, 180), speaker: c.speaker, at: Date.now() });
  if (pillTimer) clearTimeout(pillTimer);
  pillTimer = setTimeout(() => { if (pillAskStore.get()?.key === c.key) pillAskStore.set(null); }, PILL_ASK_MS + 500);
});
if (typeof window !== "undefined") {
  // Back in Sutra: the card is on screen, the pill can let go of it.
  window.addEventListener("focus", () => pillAskStore.set(null));
}
