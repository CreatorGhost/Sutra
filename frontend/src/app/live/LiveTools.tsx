// The slim row under the live header: [Live assist ◯] [Translate → English ▾] [Show: Translated ▾],
// plus the one-line privacy note the first time it's turned on, a quiet hint when no AI engine is
// connected, and nothing but a line on a phone that sends its audio to a computer.
import { useEffect, useState } from "react";
import { Check, ChevronDown, Languages, Monitor, Sparkles } from "lucide-react";
import { LIVE_LANGS, type LiveLang } from "../../local/liveAssistPrompts";
import { Popover, Switch } from "../ui";
import { refreshAvailability, setLiveSettings, useLiveAvailability, useLiveSettings, type ShowMode } from "./runtime";

const SHOW: Record<ShowMode, string> = { translated: "Translated", original: "Original", both: "Both" };

/** "Live assist sends what's said to Claude Code during the meeting, the same as notes do after it." */
export function privacyLine(engine: string | null, local: boolean): string {
  if (local) return `Live assist runs on ${engine ?? "this computer"}: what's said stays on this computer.`;
  return `Live assist sends what's said to ${engine ?? "your AI engine"} during the meeting, the same as notes do after it.`;
}

export function LiveTools({ onToast }: { onToast?: (m: string) => void }) {
  const s = useLiveSettings();
  const a = useLiveAvailability();
  const [langOpen, setLangOpen] = useState(false);
  const [showOpen, setShowOpen] = useState(false);
  useEffect(() => { void refreshAvailability(); }, []);

  if (a.state === "phone") {
    return <div className="la-tools"><span className="note"><Monitor size={13} aria-hidden /> Live assist works on the desktop app.</span></div>;
  }
  const noEngine = a.state === "none";
  const turnOn = (patch: Parameters<typeof setLiveSettings>[0]) => void setLiveSettings(patch);
  const firstUse = (s.assist || s.translate) && !s.ack && !noEngine;
  const line = privacyLine(a.engine, a.local);
  return (
    <>
      <div className="la-tools" role="toolbar" aria-label="Live assist">
        <label className="la-tool" title={line}>
          <Sparkles size={13} aria-hidden /> Live assist
          <Switch checked={s.assist && !noEngine} label="Live assist" onChange={(v) => { if (!noEngine) { turnOn({ assist: v }); onToast?.(v ? "Live assist is on" : "Live assist is off"); } }} />
        </label>
        <span className="sep" aria-hidden />
        <Popover open={langOpen} onOpenChange={setLangOpen} trigger={
          <button className="la-tool" aria-haspopup="menu" aria-expanded={langOpen} disabled={noEngine} onClick={() => setLangOpen((o) => !o)}>
            <Languages size={13} aria-hidden />
            {s.translate ? <>Translate <span className="muted">→</span> {LIVE_LANGS[s.translateTo].label.replace(/ \(.*\)$/, "")}</> : <>Translate <span className="muted">off</span></>}
            <ChevronDown size={13} aria-hidden />
          </button>
        }>
          <button role="menuitemradio" aria-checked={!s.translate} onClick={() => { setLangOpen(false); turnOn({ translate: false }); }}>
            <span style={{ width: 14 }}>{!s.translate && <Check size={13} />}</span>Don't translate
          </button>
          {(Object.keys(LIVE_LANGS) as LiveLang[]).map((l) => (
            <button key={l} role="menuitemradio" aria-checked={s.translate && s.translateTo === l} onClick={() => { setLangOpen(false); turnOn({ translate: true, translateTo: l }); }}>
              <span style={{ width: 14 }}>{s.translate && s.translateTo === l && <Check size={13} />}</span>{LIVE_LANGS[l].label}
            </button>
          ))}
        </Popover>
        {s.translate && (
          <Popover open={showOpen} onOpenChange={setShowOpen} trigger={
            <button className="la-tool" aria-haspopup="menu" aria-expanded={showOpen} onClick={() => setShowOpen((o) => !o)}>
              Show <span className="muted">{SHOW[s.show]}</span><ChevronDown size={13} aria-hidden />
            </button>
          }>
            {(Object.keys(SHOW) as ShowMode[]).map((m) => (
              <button key={m} role="menuitemradio" aria-checked={s.show === m} onClick={() => { setShowOpen(false); turnOn({ show: m }); }}>
                <span style={{ width: 14 }}>{s.show === m && <Check size={13} />}</span>{SHOW[m]}
                <span className="hint">{m === "both" ? "original underneath" : ""}</span>
              </button>
            ))}
          </Popover>
        )}
        {noEngine && (
          <span className="note">No AI engine is connected.
            <button className="link" onClick={() => window.dispatchEvent(new CustomEvent("sutra:open-settings", { detail: "intelligence" }))}>Settings → Intelligence</button>
          </span>
        )}
      </div>
      {firstUse && (
        <div className="la-privacy" role="note">
          <span className="grow">{line}</span>
          <button className="btn sm" onClick={() => turnOn({ ack: true })}>Got it</button>
        </div>
      )}
    </>
  );
}
