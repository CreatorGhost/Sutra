import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

/** Voice typing on Android: a mic bubble over any app's text field (android/…/DictationService.java). */
export interface Snippet { say: string; type: string }
export interface DictationStatus {
  supported: boolean;
  /** The bubble's accessibility service is on. */
  running: boolean;
  mic: boolean;
  hasKey: boolean;
  /** Android 13+: the switch may be greyed out until "Allow restricted settings" is chosen. */
  mayBeRestricted: boolean;
  enabled: boolean;
  snoozed: boolean;
  language: string;
  size: number;
  /** One word or phrase per line. */
  words: string;
  snippets: Snippet[];
  keepHistory: boolean;
}
export type DictationPatch = Partial<Pick<DictationStatus, "enabled" | "snoozed" | "language" | "size" | "words" | "snippets" | "keepHistory">>;

interface DictationPlugin {
  status(): Promise<DictationStatus>;
  set(patch: DictationPatch): Promise<DictationStatus>;
  setKey(o: { key: string }): Promise<DictationStatus>;
  requestMic(): Promise<unknown>;
  openAccessibility(): Promise<void>;
  openAppInfo(): Promise<void>;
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
