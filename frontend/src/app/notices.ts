// What the app-wide banner shows (AppBanner.tsx): the recorder's error and notice, plus notices any part
// of the app posts (a recording recovered at launch, notes a paired computer couldn't write, a start
// that's taking too long). The store is a tiny external store; bannerItems() is PURE and tested in
// __tests__/notices.test.ts.
import { useSyncExternalStore } from "react";
import { fixFor, plainMessage, type FixContext, type FixKind } from "./messages";

export interface NoticeAction { label: string; run: () => void }

/** A notice posted from anywhere. Same id → replaces the earlier one. */
export interface AppNotice {
  id: string;
  kind: "error" | "notice";
  text: string;
  action?: NoticeAction;
  /** Override the fix the text implies (null = no fix button). */
  fix?: FixKind | null;
  /** Errors stay until dismissed; notices too unless they set this. */
  autoHideMs?: number;
}

export interface BannerItem {
  id: string;
  source: "recorder" | "app";
  kind: "error" | "notice";
  text: string;
  fix: FixKind | null;
  action?: NoticeAction;
}

// ---- store ----

let notices: AppNotice[] = [];
const subs = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const emit = () => { for (const f of subs) f(); };

export function pushAppNotice(n: AppNotice): void {
  notices = [...notices.filter((x) => x.id !== n.id), n];
  const old = timers.get(n.id);
  if (old) clearTimeout(old);
  if (n.autoHideMs) timers.set(n.id, setTimeout(() => dismissAppNotice(n.id), n.autoHideMs));
  emit();
}

export function dismissAppNotice(id: string): void {
  const t = timers.get(id);
  if (t) { clearTimeout(t); timers.delete(id); }
  if (!notices.some((x) => x.id === id)) return;
  notices = notices.filter((x) => x.id !== id);
  emit();
}

export function currentAppNotices(): AppNotice[] { return notices; }

export function useAppNotices(): AppNotice[] {
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, currentAppNotices, currentAppNotices);
}

// ---- what to show ----

/** PURE: the banner's rows, errors first. Texts are made plain; a notice that repeats the error (or
 *  another row) is dropped. */
export function bannerItems(rec: { error: string | null; notice: string | null }, extra: readonly AppNotice[], ctx: FixContext): BannerItem[] {
  const rows: BannerItem[] = [];
  const seen = new Set<string>();
  const add = (row: Omit<BannerItem, "fix"> & { fix?: FixKind | null }) => {
    const key = row.text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({ ...row, fix: row.fix === undefined ? fixFor(row.text, ctx) : row.fix });
  };
  if (rec.error) add({ id: "rec-error", source: "recorder", kind: "error", text: plainMessage(rec.error) });
  for (const n of extra) if (n.kind === "error") add({ id: n.id, source: "app", kind: "error", text: plainMessage(n.text), action: n.action, fix: n.fix });
  if (rec.notice) add({ id: "rec-notice", source: "recorder", kind: "notice", text: plainMessage(rec.notice) });
  for (const n of extra) if (n.kind === "notice") add({ id: n.id, source: "app", kind: "notice", text: plainMessage(n.text), action: n.action, fix: n.fix });
  return rows;
}
