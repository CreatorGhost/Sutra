// "Where does the thinking happen?" — local speech models + the AI engine for notes/questions.
// Shown in Settings and as the first-run setup on Home (desktop). The two halves live in their own
// components (SpeechSettings / EngineSettings).
import { useEffect, useState } from "react";
import { Cloud, Lock } from "lucide-react";
import { desktop } from "../desktop/bridge";
import { AGENTS, agentReady, autoEngine, isAgentId } from "../shared/agentProtocol";
import { findSpeechModel } from "../shared/speechModels";
import { engineChoice } from "../providers";
import { EngineSettings } from "./EngineSettings";
import { SpeechSettings, speechBehaviour } from "./SpeechSettings";

export { localSttReady } from "./SpeechSettings";

/** Where the work happens, said plainly: "On this computer" (lock) or "Sent to <company>" (cloud). */
export function WhereChip({ local, vendor }: { local: boolean; vendor?: string | null }) {
  return local
    ? <span className="kchip where-chip local"><Lock size={11} aria-hidden /> On this computer</span>
    : <span className="kchip where-chip cloud"><Cloud size={11} aria-hidden /> Sent to {vendor || "the AI's company"}</span>;
}

/** Settings → Intelligence: two rows on top — "Writes notes with…" and "Transcribes with…" — each saying
 *  where it runs, then the full choices for each. */
export function Intelligence({ settings, onChange }: { settings: Record<string, unknown>; onChange: (patch: Record<string, unknown>) => Promise<void> }) {
  const choice = engineChoice(settings);
  const [engine, setEngine] = useState<{ label: string; vendor: string } | null | undefined>(undefined);
  useEffect(() => {
    if (!desktop) { setEngine(null); return; }
    let alive = true;
    void desktop.ai.detect(false).then((list) => {
      if (!alive) return;
      const st = (isAgentId(settings["ai_engine"]) ? list.find((a) => a.id === settings["ai_engine"]) : null) ?? autoEngine(list);
      setEngine(st && agentReady(st) ? { label: AGENTS[st.id].label, vendor: AGENTS[st.id].vendor } : null);
    }).catch(() => { if (alive) setEngine(null); });
    return () => { alive = false; };
  }, [settings]);
  const model = findSpeechModel(choice.sttModel);
  const go = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });

  return (
    <>
      {desktop && (
        <div className="set-group">
          <div className="set-card intel-summary">
            <button type="button" className="set-row intel-sum-row" onClick={() => go("intel-notes")}>
              <div className="grow">
                <div className="d">Writes notes with…</div>
                <div className="t">{engine === undefined ? "Checking…" : engine ? engine.label : "No AI app set up yet"}</div>
              </div>
              {engine && <WhereChip local={false} vendor={engine.vendor} />}
            </button>
            <button type="button" className="set-row intel-sum-row" onClick={() => go("intel-speech")}>
              <div className="grow">
                <div className="d">Transcribes with…</div>
                <div className="t">{model ? <>{model.label} <span className="faint">· {speechBehaviour(model)}</span></> : "No speech model yet"}</div>
              </div>
              <WhereChip local />
            </button>
          </div>
          <p className="set-hint">Audio never leaves this computer. Only the transcript goes to the AI app you pick, and only to write notes and answer questions.</p>
        </div>
      )}
      <div id="intel-notes" className="intel-block">
        <div className="intel-title">Writes notes with…</div>
        <EngineSettings settings={settings} onChange={onChange} />
      </div>
      <div id="intel-speech" className="intel-block">
        <div className="intel-title">Transcribes with…</div>
        <SpeechSettings settings={settings} onChange={onChange} />
      </div>
    </>
  );
}
