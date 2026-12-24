// Gathers the facts the "Ready to record" checklist needs (ready/model.ts decides what they mean):
// the AI engine, the speech model, OS permissions, paired phones / the paired computer, and the owner's
// name. Re-checks when the window regains focus (coming back from System Settings), when settings or
// data change, and when a model download moves.
import { useCallback, useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { api, SETTINGS_CHANGED_EVENT } from "../../local/sutra";
import { desktop } from "../../desktop/bridge";
import { AGENTS, agentReady, autoEngine, isAgentId } from "../../shared/agentProtocol";
import { findSpeechModel } from "../../shared/speechModels";
import { engineChoice } from "../../providers";
import { useMac } from "../../pairing/runtime";
import { useDataVersion } from "../events";
import { dictation, dictationAvailable, onDictationMaybeChanged } from "../../lib/dictation";
import { localSttReady } from "../SpeechSettings";
import { osOf } from "../platform";
import { readiness, type PermState, type ReadyInput, type ReadyOs, type Readiness } from "./model";

export function currentReadyOs(): ReadyOs {
  if (desktop) { const o = osOf(desktop.platform); return o === "other" ? "linux" : o; }
  return Capacitor.isNativePlatform() ? "phone" : "web";
}

const asPerm = (s: string | undefined | null): PermState =>
  s === "granted" || s === "denied" || s === "restricted" || s === "not-determined" ? s : "unknown";

async function browserMic(): Promise<PermState> {
  try {
    const st = await (navigator as any).permissions?.query({ name: "microphone" });
    if (!st) return "unknown";
    return st.state === "granted" ? "granted" : st.state === "denied" ? "denied" : "not-determined";
  } catch { return "unknown"; }
}

/** Is a person named as "me" (not the old "Me" placeholder)? */
async function ownerName(): Promise<string | null> {
  const ps = (await api.listPeople()) as any[];
  return ps.find((p) => p.is_me && !/^me$/i.test(String(p.canonical_name).trim()))?.canonical_name ?? null;
}

export interface ReadinessState { input: ReadyInput; result: Readiness; refresh: () => void; settings: Record<string, unknown> | null }

export function useReadiness(): ReadinessState {
  const os = currentReadyOs();
  const version = useDataVersion();
  const mac = useMac();
  const [input, setInput] = useState<ReadyInput>({ os, name: undefined });
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  // Cheap facts: name, permissions, speech, phones. Re-read often.
  useEffect(() => {
    let alive = true;
    const set = (patch: Partial<ReadyInput>) => { if (alive) setInput((cur) => ({ ...cur, ...patch })); };
    void ownerName().then((name) => set({ name })).catch(() => set({ name: null }));
    void api.getSettings().then(async (s) => {
      if (!alive) return;
      setSettings(s);
      if (!desktop) return;
      const choice = engineChoice(s);
      const model = findSpeechModel(choice.sttModel)?.label ?? null;
      const st = await desktop.stt.status().catch(() => null);
      const problem = await localSttReady(s).catch((e) => String(e?.message ?? e));
      set({ speech: { problem: st?.downloading ? null : problem, downloading: !!st?.downloading, model } });
    }).catch(() => {});
    if (desktop) {
      void desktop.permissions.get().then((p) => set({ mic: asPerm(p.microphone), screen: asPerm(p.screen) })).catch(() => set({ mic: "unknown", screen: "unknown" }));
      if (desktop.pairing) void desktop.pairing.status().then((p) => set({ phones: { paired: p.devices.length, connected: p.devices.filter((d) => d.connected).length } })).catch(() => {});
    } else {
      // Android's WebView says "denied" even when the app has the mic, so ask the app itself.
      if (dictationAvailable()) void dictation.status().then((d) => set({ mic: d.mic ? "granted" : "denied", dictation: d.supported ? d : null })).catch(() => void browserMic().then((mic) => set({ mic })));
      else void browserMic().then((mic) => set({ mic }));
    }
    return () => { alive = false; };
  }, [tick, version]);

  // The engine check runs each engine's CLI: only on load and when asked.
  useEffect(() => {
    if (!desktop) return;
    let alive = true;
    void (async () => {
      const [prefs, s] = await Promise.all([desktop!.prefs.get().catch(() => null), api.getSettings().catch(() => ({} as Record<string, unknown>))]);
      if (!alive) return;
      if (prefs && prefs.enabledEngines === null) { setInput((c) => ({ ...c, engine: { state: "unchosen" } })); return; }
      setInput((c) => ({ ...c, engine: c.engine ?? { state: "checking" } }));
      const list = await desktop!.ai.detect(false).catch(() => []);
      if (!alive) return;
      const chosen = isAgentId(s["ai_engine"]) ? list.find((a) => a.id === s["ai_engine"]) : null;
      const st = chosen ?? autoEngine(list);
      const info = st ? AGENTS[st.id] : null;
      const state = !st ? "missing" : agentReady(st) ? (st.unavailable ? "paused" : "ready") : st.installed ? "signin" : "missing";
      setInput((c) => ({ ...c, engine: { state, label: info?.label ?? null, vendor: info?.vendor ?? null } }));
    })();
    return () => { alive = false; };
  }, [tick]);

  // Back from System Settings, a settings change, a download: look again.
  useEffect(() => {
    const on = () => refresh();
    window.addEventListener("focus", on);
    window.addEventListener(SETTINGS_CHANGED_EVENT, on);
    const offDl = desktop?.stt.onProgress((p) => { if (p.done || p.error) refresh(); else setInput((c) => (c.speech?.downloading ? c : { ...c, speech: { ...(c.speech ?? { problem: null }), downloading: true } })); });
    const offPair = desktop?.pairing?.onChange(() => refresh());
    const offDict = onDictationMaybeChanged(refresh);
    return () => { offDict(); window.removeEventListener("focus", on); window.removeEventListener(SETTINGS_CHANGED_EVENT, on); offDl?.(); offPair?.(); };
  }, [refresh]);

  const full: ReadyInput = os === "phone"
    ? { ...input, computer: { paired: !!mac.pairing && !mac.pairing.revokedAt, name: mac.pairing?.hostName ?? null, online: mac.status.state === "online" } }
    : input;
  return { input: full, result: readiness(full), refresh, settings };
}
