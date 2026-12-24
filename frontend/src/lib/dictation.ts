import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

/** Voice typing on Android: a mic bubble over any app's text field (android/…/DictationService.java). */
export interface Snippet { say: string; type: string }
export interface DictationStatus {
  supported: boolean;
  /** The bubble's accessibility service is on. */
  running: boolean;
  /** Why it's off: its switch (or Android's floating shortcut button), a payment app, or the phone stopped Sutra. */
  whyOff?: "user" | "pay" | "phone";
  /** Left out of battery saving. */
  battery: boolean;
  /** Android's floating shortcut button is on; a tap on it turns voice typing off. */
  shortcut: boolean;
  /** The phone's maker, lower case. */
  brand: string;
  fromPlay: boolean;
  mic: boolean;
  hasKey: boolean;
  /** Android 13+, installed from a file: Accessibility is blocked until "Allow restricted settings" is chosen. */
  restricted: boolean;
  enabled: boolean;
  /** Turn the bubble off by itself when a bank or payment app opens. */
  offInPayApps: boolean;
  /** Keep a quiet permanent notification, so clearing all apps leaves the bubble alone. */
  stayOn: boolean;
  snoozed: boolean;
  language: string;
  size: number;
  /** One word or phrase per line. */
  words: string;
  snippets: Snippet[];
  keepHistory: boolean;
}
export type DictationPatch = Partial<Pick<DictationStatus, "enabled" | "offInPayApps" | "stayOn" | "snoozed" | "language" | "size" | "words" | "snippets" | "keepHistory">>;

interface DictationPlugin {
  status(): Promise<DictationStatus>;
  set(patch: DictationPatch): Promise<DictationStatus>;
  setKey(o: { key: string }): Promise<DictationStatus>;
  requestMic(): Promise<unknown>;
  openAccessibility(): Promise<void>;
  openAppInfo(): Promise<void>;
  /** The colour behind the status and navigation bars, "#rrggbb" (Android 15+). */
  barColor(o: { color: string }): Promise<void>;
  askBattery(): Promise<void>;
  /** Turn the bubble's accessibility service off (payments); turning it on again is up to the user. */
  turnOff(): Promise<DictationStatus>;
  history(): Promise<{ items: { at: number; text: string }[] }>;
  clearHistory(): Promise<void>;
  addListener(event: "open", cb: (e: { section: string }) => void): Promise<PluginListenerHandle>;
}

export const dictation = registerPlugin<DictationPlugin>("Dictation");
/** Where each maker hides the switch that lets an app keep running. All start from Sutra's App info. */
export function keepRunningSteps(brand: string): string {
  if (brand === "samsung") return "In App info, open Battery and choose Unrestricted. Then in Settings → Battery → Background usage limits, add Sutra to Never auto sleeping apps.";
  if (/oppo|realme|oneplus/.test(brand)) return "In App info, open Battery usage and turn on Allow auto launch and Allow background activity. In recent apps, open Sutra's menu and choose Lock.";
  if (/xiaomi|redmi|poco/.test(brand)) return "In App info, turn on Autostart, and set Battery saver to No restrictions.";
  if (/vivo|iqoo/.test(brand)) return "In App info, open Battery and allow high background power use, then turn on Autostart.";
  return "In App info, open Battery and choose Unrestricted.";
}

/** Plain words for why the bubble went off. Null when it's on, or was never on. */
export function whyOffText(why: DictationStatus["whyOff"]): string | null {
  if (why === "phone") return "Your phone stopped Sutra, which turned voice typing off.";
  if (why === "pay") return "Voice typing turned itself off for a payment app.";
  if (why === "user") return "Voice typing was turned off, by its switch or Android's floating shortcut button.";
  return null;
}

export const dictationAvailable = () => Capacitor.getPlatform() === "android";

/** Coming back from Android's settings, where the switches are. Returns a remover. */
export function onDictationMaybeChanged(cb: () => void): () => void {
  if (!dictationAvailable()) return () => {};
  const on = () => { if (document.visibilityState === "visible") cb(); };
  document.addEventListener("visibilitychange", on);
  return () => document.removeEventListener("visibilitychange", on);
}
