// The app-wide banner: recording problems (and other things worth knowing) on every page, desktop and
// phone — not only on the live screen. Errors are announced as alerts, notices politely. Each row can
// carry the button that fixes it: a permission prompt, or the Settings page that matters.
import { useState } from "react";
import { AlertTriangle, Info, X } from "lucide-react";
import { desktop } from "../desktop/bridge";
import { useMac } from "../pairing/runtime";
import { useRecorder } from "./recorder";
import { fixLabel, type FixKind } from "./messages";
import { bannerItems, dismissAppNotice, useAppNotices, type BannerItem } from "./notices";
import { computerName } from "./platform";

const openSettings = (section: string) => window.dispatchEvent(new CustomEvent("sutra:open-settings", { detail: section }));

export function AppBanner() {
  const { state: rec, dismiss, cancelStart } = useRecorder();
  const extra = useAppNotices();
  const mac = useMac();
  const paired = !desktop && !!mac.pairing;
  const computer = computerName(mac.pairing?.hostName);
  const [busy, setBusy] = useState<string | null>(null);

  const slow = rec.capture === "starting" && rec.slowStart
    ? [{
        id: "slow-start", kind: "notice" as const,
        text: desktop?.platform === "darwin"
          ? "Recording is taking a long time to start. If macOS is asking for permission, answer it — or cancel and try again."
          : "Recording is taking a long time to start. If a permission prompt is open, answer it — or cancel and try again.",
        action: { label: "Cancel", run: cancelStart }, fix: null,
      }]
    : [];
  const items = bannerItems(rec, [...slow, ...extra], { desktop: !!desktop, platform: desktop?.platform ?? null, paired });

  const runFix = async (item: BannerItem, kind: FixKind) => {
    if (kind === "mic-permission" || kind === "screen-permission") {
      setBusy(item.id);
      try {
        const ok = await desktop?.permissions.request(kind === "mic-permission" ? "microphone" : "screen");
        // Allowed: the error is fixed (the next recording uses the mic). Screen opens System Settings, so it stays.
        if (ok && kind === "mic-permission") close(item);
      } catch { /* the prompt itself failed: the message stays */ }
      finally { setBusy(null); }
      return;
    }
    openSettings(kind === "paired-computer" ? "mac" : "intelligence");
  };
  const close = (item: BannerItem) => {
    if (item.source === "recorder") dismiss(item.kind);
    else if (item.id === "slow-start") cancelStart();
    else dismissAppNotice(item.id);
  };

  const row = (item: BannerItem) => (
    <div key={item.id} className={`app-banner ${item.kind}`}>
      <span className="app-banner-ic" aria-hidden>{item.kind === "error" ? <AlertTriangle size={15} /> : <Info size={15} />}</span>
      <span className="app-banner-text">{item.text}</span>
      <span className="app-banner-actions">
        {item.fix && (
          <button className="btn sm" disabled={busy === item.id} onClick={() => void runFix(item, item.fix!)}>{fixLabel(item.fix, computer)}</button>
        )}
        {item.action && <button className="btn sm" onClick={() => { item.action!.run(); if (item.source === "app" && item.id !== "slow-start") dismissAppNotice(item.id); }}>{item.action.label}</button>}
        {item.id !== "slow-start" && (
          <button className="icon-btn ghost sm" onClick={() => close(item)} aria-label="Dismiss" title="Dismiss"><X size={14} /></button>
        )}
      </span>
    </div>
  );

  // Both regions always exist, so screen readers notice what's added to them.
  return (
    <div className={`app-banners${items.length ? "" : " empty"}`}>
      <div role="alert">{items.filter((i) => i.kind === "error").map(row)}</div>
      <div aria-live="polite">{items.filter((i) => i.kind === "notice").map(row)}</div>
    </div>
  );
}
