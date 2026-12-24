// The small set of layout pieces every screen is built from, so pages look like one product: a page
// header, sections with a quiet heading, neutral chips, empty states that teach, skeletons, tabs, a
// keyboard hint, initials avatars, a "…" menu and a sheet (a bottom sheet on a phone, a dialog on a
// computer). Styles live in kit.css and only use the tokens in styles.css.
import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { MoreHorizontal, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { shortcutLabel, type Shortcut } from "../platform";
import { initials, personColor } from "./people";
import "./kit.css";

/** Title, an optional line of meta underneath, actions on the right. */
export function PageHeader({ title, eyebrow, meta, actions, className }: {
  title: ReactNode; eyebrow?: ReactNode; meta?: ReactNode; actions?: ReactNode; className?: string;
}) {
  return (
    <header className={`page-header${className ? ` ${className}` : ""}`}>
      {eyebrow && <div className="ph-eyebrow">{eyebrow}</div>}
      <div className="ph-row">
        <h1 className="ph-title">{title}</h1>
        {actions && <div className="ph-actions">{actions}</div>}
      </div>
      {meta && <div className="ph-meta">{meta}</div>}
    </header>
  );
}

/** A titled block: small heading, optional count and something on the right (a toggle, a menu). */
export function Section({ title, count, aside, children, className, id, icon: Icon }: {
  title: ReactNode; count?: number | string | null; aside?: ReactNode; children: ReactNode; className?: string; id?: string; icon?: LucideIcon;
}) {
  const hid = useId();
  return (
    <section className={`ks${className ? ` ${className}` : ""}`} id={id} aria-labelledby={hid}>
      <header className="ks-head">
        <h2 id={hid}>{Icon && <Icon size={14} aria-hidden />}{title}</h2>
        {count != null && count !== "" && <span className="ks-count">{count}</span>}
        {aside && <div className="ks-aside">{aside}</div>}
      </header>
      {children}
    </section>
  );
}

/** A neutral outlined chip — status, owner, a filter. Colour never carries the meaning on its own. */
export function Chip({ children, icon: Icon, onClick, tone, title, active, className, style, ariaLabel }: {
  children: ReactNode; icon?: LucideIcon; onClick?: () => void; tone?: "warn" | "rec" | "ok"; title?: string; active?: boolean;
  className?: string; style?: CSSProperties; ariaLabel?: string;
}) {
  const cls = `kchip${tone ? ` ${tone}` : ""}${active ? " on" : ""}${onClick ? " btn-like" : ""}${className ? ` ${className}` : ""}`;
  const body = <>{Icon && <Icon size={12} aria-hidden />}{children}</>;
  return onClick
    ? <button type="button" className={cls} onClick={onClick} title={title} aria-pressed={active} aria-label={ariaLabel} style={style}>{body}</button>
    : <span className={cls} title={title} aria-label={ariaLabel} style={style}>{body}</span>;
}

/** What goes where nothing is yet: what this place is for, and the one thing to do. */
export function EmptyState({ icon: Icon, title, children, action, compact }: {
  icon?: LucideIcon; title: ReactNode; children?: ReactNode; action?: ReactNode; compact?: boolean;
}) {
  return (
    <div className={`kempty${compact ? " compact" : ""}`}>
      {Icon && <span className="kempty-ic" aria-hidden><Icon size={compact ? 16 : 20} /></span>}
      <div className="kempty-title">{title}</div>
      {children && <div className="kempty-text">{children}</div>}
      {action && <div className="kempty-action">{action}</div>}
    </div>
  );
}

/** Grey lines where text is coming. */
export function Skeleton({ lines = 3, widths, height = 12 }: { lines?: number; widths?: number[]; height?: number }) {
  return (
    <div className="kskel" aria-hidden>
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="skel" style={{ height, width: `${widths?.[i % widths.length] ?? 96 - i * 11}%` }} />
      ))}
    </div>
  );
}

export interface TabItem<T extends string> { id: T; label: ReactNode; count?: number | null; icon?: LucideIcon }

/** Underlined tabs with counts; arrow keys move between them. */
export function Tabs<T extends string>({ items, value, onChange, label, className, trailing }: {
  items: TabItem<T>[]; value: T; onChange: (v: T) => void; label: string; className?: string; trailing?: ReactNode;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const n = (i + d + items.length) % items.length;
    onChange(items[n].id);
    refs.current[n]?.focus();
  };
  return (
    <div className={`ktabs${className ? ` ${className}` : ""}`}>
      <div role="tablist" aria-label={label} className="ktabs-list">
        {items.map((t, i) => (
          <button key={t.id} ref={(el) => { refs.current[i] = el; }} role="tab" type="button" aria-selected={t.id === value}
            tabIndex={t.id === value ? 0 : -1} onClick={() => onChange(t.id)} onKeyDown={(e) => onKey(e, i)}>
            {t.icon && <t.icon size={14} aria-hidden />}{t.label}
            {t.count != null && <span className="ktabs-count">{t.count}</span>}
          </button>
        ))}
      </div>
      {trailing && <div className="ktabs-trail">{trailing}</div>}
    </div>
  );
}

/** "⌘K" on a Mac, "Ctrl+K" elsewhere; hidden on touch screens. */
export function Kbd({ s, className }: { s: Shortcut; className?: string }) {
  return <kbd className={`kbd${className ? ` ${className}` : ""}`}>{shortcutLabel(s)}</kbd>;
}

/** Initials in a soft circle; the colour is stable per person. */
export function Avatar({ name, colorKey, size = 24, me }: { name: string; colorKey?: string | number | null; size?: number; me?: boolean }) {
  const c = me ? "var(--text-2)" : personColor(String(colorKey ?? name));
  return (
    <span className="kavatar" aria-hidden style={{ width: size, height: size, fontSize: Math.round(size * 0.42), ["--pc" as any]: c }}>
      {initials(name)}
    </span>
  );
}

export interface MenuItem { label: string; icon?: ReactNode; danger?: boolean; hint?: string; disabled?: boolean; onSelect: () => void }

/** A "…" button with a short menu. Opens leftward from the right edge by default. */
export function DotsMenu({ label, items, align = "right", trigger }: { label: string; items: MenuItem[]; align?: "left" | "right"; trigger?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    // Focus the first item, so the menu works from the keyboard.
    requestAnimationFrame(() => ref.current?.querySelector<HTMLButtonElement>(".menu button:not(:disabled)")?.focus());
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey, true); };
  }, [open]);
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const btns = [...(ref.current?.querySelectorAll<HTMLButtonElement>(".menu button:not(:disabled)") ?? [])];
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    btns[(i + (e.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length]?.focus();
  };
  return (
    <div className={`pop-wrap kmenu ${align}`} ref={ref}>
      {trigger ? <span onClick={() => setOpen((v) => !v)}>{trigger}</span> : (
        <button type="button" className="icon-btn ghost sm" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <MoreHorizontal size={16} />
        </button>
      )}
      {open && (
        <div className="menu" role="menu" onKeyDown={move}>
          {items.map((it) => (
            <button key={it.label} role="menuitem" type="button" disabled={it.disabled} className={it.danger ? "danger" : undefined}
              onClick={() => { setOpen(false); it.onSelect(); }}>
              {it.icon}<span className="grow">{it.label}</span>{it.hint && <span className="hint">{it.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** A modal sheet: slides up from the bottom on a phone, a centred dialog on a computer. Esc and the
 *  backdrop close it; focus moves in and comes back to where it was. */
export function Sheet({ open, onClose, title, children, footer, className, size = "md" }: {
  open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; className?: string; size?: "md" | "lg";
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const hid = useId();
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); onClose(); } };
    document.addEventListener("keydown", onKey);
    requestAnimationFrame(() => (box.current?.querySelector<HTMLElement>("[autofocus], input, button:not(.ksheet-x), [tabindex='0']") ?? box.current)?.focus());
    return () => { document.removeEventListener("keydown", onKey); before?.focus?.(); };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="ksheet-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={box} className={`ksheet ${size}${className ? ` ${className}` : ""}`} role="dialog" aria-modal="true" aria-labelledby={hid} tabIndex={-1}>
        <span className="ksheet-grip" aria-hidden />
        <div className="ksheet-head">
          <h2 id={hid}>{title}</h2>
          <button type="button" className="icon-btn ghost sm ksheet-x" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <div className="ksheet-body">{children}</div>
        {footer && <div className="ksheet-foot">{footer}</div>}
      </div>
    </div>
  );
}

/** A determinate bar (downloads, progress through a checklist). */
export function ProgressBar({ value, label }: { value: number; label?: string }) {
  const v = Math.max(0, Math.min(1, value));
  return (
    <div className="kbar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(v * 100)} aria-label={label}>
      <i style={{ transform: `scaleX(${v})` }} />
    </div>
  );
}
