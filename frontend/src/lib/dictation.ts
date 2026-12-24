import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

/** Voice typing on Android: a mic bubble over any app's text field (android/…/DictationService.java). */
export interface Snippet { say: string; type: string }
export interface DictationStatus {
  supported: boolean;
  /** The bubble's accessibility service is on. */
  running: boolean;
  mic: boolean;
  hasKey: boolean;
  /** Android 13+, installed from a file: Accessibility is blocked until "Allow restricted settings" is chosen. */
  restricted: boolean;
  enabled: boolean;
  /** Turn the bubble off by itself when a bank or payment app opens. */
  offInPayApps: boolean;
  snoozed: boolean;
  language: string;
  size: number;
  /** One word or phrase per line. */
  words: string;
  snippets: Snippet[];
  keepHistory: boolean;
}
export type DictationPatch = Partial<Pick<DictationStatus, "enabled" | "offInPayApps" | "snoozed" | "language" | "size" | "words" | "snippets" | "keepHistory">>;

interface DictationPlugin {
  status(): Promise<DictationStatus>;
  set(patch: DictationPatch): Promise<DictationStatus>;
  setKey(o: { key: string }): Promise<DictationStatus>;
  requestMic(): Promise<unknown>;
  openAccessibility(): Promise<void>;
  openAppInfo(): Promise<void>;
  /** The colour behind the status and navigation bars, "#rrggbb" (Android 15+). */
  barColor(o: { color: string }): Promise<void>;
  /** Turn the bubble's accessibility service off (payments); turning it on again is up to the user. */
  turnOff(): Promise<DictationStatus>;
  history(): Promise<{ items: { at: number; text: string }[] }>;
  clearHistory(): Promise<void>;
  addListener(event: "open", cb: (e: { section: string }) => void): Promise<PluginListenerHandle>;
}

export const dictation = registerPlugin<DictationPlugin>("Dictation");
export const dictationAvailable = () => Capacitor.getPlatform() === "android";

/** Coming back from Android's settings, where the switches are. Returns a remover. */
export function onDictationMaybeChanged(cb: () => void): () => void {
  if (!dictationAvailable()) return () => {};
  const on = () => { if (document.visibilityState === "visible") cb(); };
  document.addEventListener("visibilitychange", on);
  return () => document.removeEventListener("visibilitychange", on);
}
