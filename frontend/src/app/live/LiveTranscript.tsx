// The live transcript: Me / speaker labels with the time into the meeting, the live translation (with the
// spoken line muted underneath in "Both"), stretches that couldn't be transcribed, auto-scroll that stops
// when you scroll up (with a "Jump to latest" chip), and a small menu on each line: Ask about this ·
// Translate · Copy.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, Copy, Languages, MessageSquareText } from "lucide-react";
import { speakerName, isMe } from "../../local/speakers";
import { turnKey } from "../../local/liveAssist";
import { api } from "../../local/sutra";
import { parseTs } from "../format";
import { GapMarker } from "../PendingAudio";
import { interleave } from "../gaps";
import { plainMessage } from "../messages";
import type { LiveGap } from "../recorder";
import type { ShowMode } from "./runtime";

const offset = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`; };

export function LiveTranscript({ turns, gaps, startedAt, recording, translations, show, onAsk, onTranslate, onCopied, empty }: {
  turns: any[]; gaps: LiveGap[]; startedAt: number | null; recording: boolean;
  translations: Record<string, string>; show: ShowMode;
  onAsk?: (quote: string) => void; onTranslate: (turn: any) => void; onCopied: () => void; empty?: React.ReactNode;
}) {
  const items = useMemo(() => interleave(turns, gaps, (t) => parseTs(t.abs_start)?.getTime() ?? null, (g) => g.startMs), [turns, gaps]);
  const scroller = useRef<HTMLDivElement | null>(null);
  const [atEnd, setAtEnd] = useState(true);
  const [unseen, setUnseen] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);

  // Follow the newest line while you're at the bottom; otherwise offer to jump.
  useEffect(() => {
    const el = scroller.current?.closest(".la-main") as HTMLElement | null;
    if (!el) return;
    const on = () => { const end = el.scrollHeight - el.scrollTop - el.clientHeight < 80; setAtEnd(end); if (end) setUnseen(false); };
    el.addEventListener("scroll", on, { passive: true });
    return () => el.removeEventListener("scroll", on);
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current?.closest(".la-main") as HTMLElement | null;
    if (!el) return;
    if (atEnd) el.scrollTop = el.scrollHeight;
    else if (items.length) setUnseen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length, translations]);
  const jump = () => {
    const el = scroller.current?.closest(".la-main") as HTMLElement | null;
    if (!el) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: reduce ? "auto" : "smooth" });
    setUnseen(false);
  };

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => { if (!(e.target as HTMLElement)?.closest?.(".la-line.menu-open")) setMenu(null); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(null); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); };
  }, [menu]);

  if (!items.length) return <div ref={scroller}>{empty}</div>;
  return (
    <div ref={scroller}>
      <div className="la-lines" role="log" aria-label="Live transcript" aria-live="off">
        {items.map((it, k) => {
          if ("gap" in it) {
            return <GapMarker key={`gap-${k}`} startMs={it.gap.startMs} durationMs={it.gap.durationMs} meetingStartMs={startedAt}
              reason={`couldn't be transcribed: ${plainMessage(it.gap.reason).replace(/\.$/, "")}`} live={recording} />;
          }
          const t = it.turn;
          const key = turnKey(t);
          const text = String(t.text ?? "");
          const tr = translations[key];
          const at = parseTs(t.abs_start)?.getTime();
          const mine = isMe(t);
          const shown = show === "original" || !tr ? text : tr;
          const open = menu === key;
          return (
            <div key={key} className={`la-line${mine ? " me" : ""}${open ? " menu-open" : ""}`} role="button" tabIndex={0} aria-haspopup="menu" aria-expanded={open}
              onClick={() => setMenu(open ? null : key)}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setMenu(open ? null : key); } }}>
              <div className="la-who">
                <b>{speakerName(t)}</b>
                {at != null && startedAt ? <time>{offset(at - startedAt)}</time> : null}
              </div>
              <div>
                <div className="la-text">{shown}</div>
                {tr && show === "both" && <div className="la-orig">{text}</div>}
              </div>
              {open && (
                <div className="la-menu" role="menu" onClick={(e) => e.stopPropagation()}>
                  {onAsk && <button role="menuitem" autoFocus onClick={() => { setMenu(null); onAsk(text); }}><MessageSquareText size={14} /> Ask about this</button>}
                  {(!tr || show === "original") && <button role="menuitem" onClick={() => { setMenu(null); onTranslate(t); }}><Languages size={14} /> Translate</button>}
                  <button role="menuitem" onClick={() => { setMenu(null); void api.copyText(tr && show !== "original" ? `${tr}\n${text}` : text).then(onCopied); }}><Copy size={14} /> Copy</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {!atEnd && unseen && (
        <div className="la-jump"><button onClick={jump}><ArrowDown size={14} /> Jump to latest</button></div>
      )}
    </div>
  );
}
