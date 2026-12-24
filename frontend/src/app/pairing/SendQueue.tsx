// Phone paired with a computer: the send queue. A quiet line in the sidebar ("3 waiting for Studio")
// opens a sheet with each recording's state — recording, waiting, sending, sent, failed + Retry — and
// Retry all. Reads the outbox (pairing/outbox.ts) and never changes how it works.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, CloudUpload, Loader2, RotateCw } from "lucide-react";
import { macConnection } from "../../pairing/connection";
import { outbox, useMac } from "../../pairing/runtime";
import type { QueueRecording } from "../../pairing/outbox";
import { computerName } from "../platform";
import { Sheet } from "../ui/kit";
import { queueHeadline, queueRows, type QueueState } from "./queueModel";
import "./queue.css";

/** Window event: open the send-queue sheet (the sidebar banner's "Details"). */
export const OPEN_SEND_QUEUE_EVENT = "sutra:send-queue";

function useQueue(enabled: boolean): { recs: QueueRecording[]; busy: boolean; reload: () => void } {
  const [recs, setRecs] = useState<QueueRecording[]>([]);
  const [busy, setBusy] = useState(false);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!enabled) { setRecs([]); return; }
    let alive = true;
    const load = () => { void outbox().recordings().then((r) => { if (alive) { setRecs(r); setBusy(outbox().busy()); } }).catch(() => {}); };
    load();
    const off = outbox().subscribe(() => load());
    const t = setInterval(load, 5000);
    return () => { alive = false; off(); clearInterval(t); };
  }, [enabled, n]);
  return { recs, busy, reload: () => setN((x) => x + 1) };
}

const ICON: Record<QueueState, ReactNode> = {
  recording: <span className="live-dot" aria-hidden />,
  sending: <Loader2 size={14} className="spin" aria-hidden />,
  waiting: <CloudUpload size={14} aria-hidden />,
  retrying: <RotateCw size={14} aria-hidden />,
  writing: <Loader2 size={14} className="spin" aria-hidden />,
  failed: <AlertTriangle size={14} aria-hidden />,
  sent: <Check size={14} aria-hidden />,
};
const LABEL: Record<QueueState, string> = { recording: "Recording", sending: "Sending", waiting: "Waiting", retrying: "Will retry", writing: "Writing notes", failed: "Failed", sent: "Sent" };

export function SendQueueButton() {
  const mac = useMac();
  const paired = !!mac.pairing;
  const [open, setOpen] = useState(false);
  const { recs, busy, reload } = useQueue(paired);
  // Recordings that left the queue while the sheet was open show as Sent.
  const seen = useRef(new Map<number, number | null>());
  const [sent, setSent] = useState<{ sessionId: number; startedMs: number | null }[]>([]);
  useEffect(() => {
    if (!open) { seen.current = new Map(recs.map((r) => [r.sessionId, r.startedMs])); setSent([]); return; }
    const now = new Set(recs.map((r) => r.sessionId));
    const gone = [...seen.current.entries()].filter(([sid]) => !now.has(sid)).map(([sessionId, startedMs]) => ({ sessionId, startedMs }));
    if (gone.length) setSent((s) => [...s, ...gone.filter((g) => !s.some((x) => x.sessionId === g.sessionId))]);
    for (const r of recs) seen.current.set(r.sessionId, r.startedMs);
  }, [recs, open]);
  useEffect(() => {
    const on = () => setOpen(true);
    window.addEventListener(OPEN_SEND_QUEUE_EVENT, on);
    return () => window.removeEventListener(OPEN_SEND_QUEUE_EVENT, on);
  }, []);
  if (!paired) return null;

  const computer = computerName(mac.pairing!.hostName);
  const online = mac.status.state === "online";
  const rows = queueRows(recs, { online, busy, computer, sent });
  const headline = queueHeadline(rows, computer);
  const waiting = rows.filter((r) => r.state !== "sent" && r.state !== "writing").length;
  const failed = rows.filter((r) => r.retry).length;
  const retryAll = async () => {
    macConnection().kick();
    await outbox().retryFailed().catch(() => {});
    await outbox().retryNotes().catch(() => {});
    void outbox().nudge();
    reload();
  };

  return (
    <>
      <button type="button" className={`queue-btn${failed ? " failed" : ""}`} onClick={() => setOpen(true)}
        title={headline} aria-label={`Send queue: ${headline}`}>
        <CloudUpload size={13} aria-hidden />{waiting ? `${waiting} waiting` : online ? "Synced" : "Offline"}
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} title={headline}
        footer={<>
          <button className="btn" onClick={() => setOpen(false)}>Close</button>
          {(failed > 0 || waiting > 0) && <button className="btn primary" onClick={() => void retryAll()} disabled={mac.status.state === "revoked"}><RotateCw size={14} /> {failed ? "Retry all" : "Send now"}</button>}
        </>}>
        <p className="queue-sub">
          {mac.status.state === "revoked" ? `${computer} removed this phone. Pair again in Settings → Your computer; nothing here is lost.`
            : online ? `Connected to ${computer}. Recordings are kept encrypted on this phone until it has transcribed them, then deleted.`
            : `${computerName(mac.pairing!.hostName, true)} isn't reachable right now. Recordings stay on this phone, encrypted, and go as soon as it's back.`}
        </p>
        {!rows.length ? (
          <p className="queue-empty">Nothing waiting — every recording has reached {computer}.</p>
        ) : (
          <ul className="queue-rows">
            {rows.map((r) => (
              <li key={r.sessionId} className={`queue-row ${r.state}`}>
                <span className="queue-ic">{ICON[r.state]}</span>
                <span className="grow">
                  <span className="t">{r.title}</span>
                  <span className="d">{r.detail}</span>
                </span>
                <span className="kchip">{LABEL[r.state]}</span>
                {r.retry && <button className="btn sm" onClick={() => void retryAll()}><RotateCw size={13} /> Retry</button>}
              </li>
            ))}
          </ul>
        )}
      </Sheet>
    </>
  );
}
