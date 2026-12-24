import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { plainMessage, rawText } from "./messages";

/** App icon from the OS when we have it, else a letter glyph. */
export function AppIcon({ src, name, size = 22, className = "app-icon" }: { src?: string; name?: string | null; size?: number; className?: string }) {
  if (src) return <img className={className} src={src} alt="" width={size} height={size} />;
  const letter = (name || "•").trim().charAt(0).toUpperCase();
  return <span className={`app-glyph ${className}`} style={{ width: size, height: size }} aria-hidden>{letter}</span>;
}

/** Five bars driven by a 0..1 level. */
export function LevelBars({ level, count = 5 }: { level: number; count?: number }) {
  const l = Math.min(1, Math.max(0, level * 6)); // speech RMS is small; stretch it
  const shape = [0.45, 0.8, 1, 0.7, 0.5, 0.85, 0.6];
  return (
    <span className="bars" aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <i key={i} style={{ height: `${Math.max(3, Math.round(3 + l * shape[i % shape.length] * 15))}px` }} />
      ))}
    </span>
  );
}

/** The live orb: a ring of the thread gradient that swells with your voice while recording, breathes
 *  while idle, and spins while the notes are being written. */
export function LiveOrb({ level = 0, state, children }: { level?: number; state: "ready" | "rec" | "busy"; children?: ReactNode }) {
  const l = Math.min(1, Math.max(0, level * 6)); // same stretch as LevelBars
  return (
    <div className={`orb ${state}`} style={{ ["--lvl" as any]: l.toFixed(3) }} aria-hidden>
      <i className="orb-haze" /><i className="orb-ring" />
      <span className="orb-core">{children}</span>
    </div>
  );
}

/** A click-away popover anchored under its trigger. */
export function Popover({ trigger, children, open, onOpenChange }: {
  trigger: ReactNode; children: ReactNode; open: boolean; onOpenChange: (v: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onOpenChange(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onOpenChange(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open, onOpenChange]);
  return (
    <div className="pop-wrap" ref={ref}>
      {trigger}
      {open && <div className="menu" role="menu">{children}</div>}
    </div>
  );
}

/** How long a toast stays: long enough to read (about 55 ms a character), 1.8–7 s. */
export const toastMs = (msg: string) => Math.min(7000, Math.max(1800, msg.length * 55));

/** Transient confirmation ("Copied"). `ms` overrides how long it stays. */
export function useToast(): [ReactNode, (msg: string, ms?: number) => void] {
  const [msg, setMsg] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const show = useCallback((m: string, ms?: number) => {
    setMsg(m);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setMsg(null), ms ?? toastMs(m));
  }, []);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return [msg ? <div className="toast" role="status">{msg}</div> : null, show];
}

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button type="button" className="switch" role="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)} />;
}

/** Friendly error text: never leak raw SQL/engine errors, stack traces, "[object …]" or vendor names
 *  (see messages.ts). The raw text goes to the console when it was hidden. */
export function friendlyError(e: unknown): string {
  const out = plainMessage(e);
  const raw = rawText(e);
  if (raw && out !== raw && !/SUTRA_DB_UNAVAILABLE/.test(raw)) console.warn("[sutra]", raw);
  return out;
}

/** The real app logo (Google Chrome, WhatsApp, Zoom…) from the OS, via the desktop bridge. */
const iconCache = new Map<string, Promise<string | null>>();
export function useAppIcon(name: string | null | undefined): string | undefined {
  const [src, setSrc] = useState<string | undefined>(undefined);
  useEffect(() => {
    const bridge = (globalThis as any).sutraDesktop;
    if (!name || !bridge?.icon) { setSrc(undefined); return; }
    let alive = true;
    if (!iconCache.has(name)) iconCache.set(name, bridge.icon(name).catch(() => null));
    void iconCache.get(name)!.then((s) => { if (alive) setSrc(s ?? undefined); });
    return () => { alive = false; };
  }, [name]);
  return src;
}
