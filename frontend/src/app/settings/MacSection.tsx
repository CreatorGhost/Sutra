// Settings → Your Mac (phone only): pair with Sutra on a Mac so it transcribes and writes the notes,
// see whether it's reachable, what's waiting on the phone for it, and unpair.
import { useState } from "react";
import { ClipboardPaste, QrCode, RotateCw, Trash2 } from "lucide-react";
import { AGENTS } from "../../shared/agentProtocol";
import { decodePairLink } from "../../shared/pairing/protocol";
import { macConnection, type MacStatus } from "../../pairing/connection";
import { PAIRED_ENGINE_KEY, PAIRED_MODEL_KEY, pairedAiChoice } from "../../pairing/model";
import { outbox, pair, unpair, useMac, useQueueStats } from "../../pairing/runtime";
import type { QueueStats } from "../../pairing/outbox";
import { ENGINE_EVENT } from "../EnginePicker";
import { prettyModel } from "../modelPicker";
import { friendlyError } from "../ui";
import { Group, Row, Status, type SectionProps } from "./kit";
import { QrScanner } from "./QrScanner";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function statusLine(s: MacStatus, q: QueueStats | null, hostName: string): { kind?: "ok" | "err"; text: string } {
  const waiting = q?.recordings ? ` — ${plural(q.recordings, "recording")} waiting` : "";
  switch (s.state) {
    case "online": return { kind: "ok", text: s.route === "lan" ? "Connected over Wi-Fi" : "Connected through your relay" };
    case "connecting": return { text: `Connecting…${waiting}` };
    case "revoked": return { kind: "err", text: `Removed by ${hostName}` };
    default: {
      // Say which part is missing: this phone's network, the relay, or the computer itself.
      const why = s.state === "offline" ? s.reason : undefined;
      const text = why === "no_internet" ? "This phone is offline"
        : why === "relay_unreachable" ? "Your relay isn't reachable"
        : why === "computer_offline" ? `${hostName} is asleep or offline`
        : why === "busy" ? `${hostName} is busy — retrying`
        : `${hostName} isn't reachable`;
      return { text: `${text}${waiting}` };
    }
  }
}

const lossOf = (q: QueueStats | null) => (q ? q.windows + q.failed : 0);

/** Scan the Mac's pairing code (or paste its link) and pair. Used here and on the phone's first screen. */
export function PairControls({ onPaired, large = false }: { onPaired: (hostName: string) => void; large?: boolean }) {
  const [scanning, setScanning] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async (text: string) => {
    setScanning(false);
    setError(null);
    setBusy(true);
    try {
      const p = await pair(decodePairLink(text));
      setPasting(false);
      setLink("");
      onPaired(p.hostName);
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };
  const size = large ? "" : " sm";
  return (
    <div className="pair-controls">
      <div className="actions">
        <button className={`btn${size}`} onClick={() => setPasting((v) => !v)} disabled={busy}><ClipboardPaste size={14} /> Paste link</button>
        <button className={`btn${size} primary`} onClick={() => { setError(null); setScanning(true); }} disabled={busy}><QrCode size={14} /> {busy ? "Pairing…" : "Scan pairing code"}</button>
      </div>
      {pasting && (
        <form className="mac-paste" onSubmit={(e) => { e.preventDefault(); if (link.trim()) void connect(link); }}>
          <input value={link} onChange={(e) => setLink(e.target.value)} placeholder="sutra-pair:1:…" aria-label="Pairing link" autoFocus spellCheck={false} autoCapitalize="off" autoCorrect="off" />
          <button className="btn sm" disabled={busy || !link.trim()}>Pair</button>
        </form>
      )}
      {error && <div className="d mac-error">{error}</div>}
      {scanning && <QrScanner onCode={(t) => void connect(t)} onClose={() => setScanning(false)} />}
    </div>
  );
}

export function MacSection({ settings, put, toast }: SectionProps) {
  const mac = useMac();
  const paired = !!mac.pairing;
  const stats = useQueueStats(paired);
  const [justPaired, setJustPaired] = useState<string | null>(null);
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  /** What unpairing would delete, as last reported by unpair() itself (fresher than the stats). */
  const [loss, setLoss] = useState<QueueStats | null>(null);

  const doUnpair = async () => {
    const shown = loss ?? stats;
    try {
      // Only what this confirmation showed may be deleted; if more turned up since, show that and ask again.
      const r = await unpair({ discardWaiting: !!shown && (lossOf(shown) > 0 || shown.recordings > 0) });
      if (!r.unpaired) { setLoss(r.waiting); return; }
      setConfirmUnpair(false);
      setLoss(null);
      setJustPaired(null);
      toast("Unpaired");
    } catch (e) { toast(friendlyError(e)); }
  };

  const followMac = async () => {
    await put({ [PAIRED_ENGINE_KEY]: null, [PAIRED_MODEL_KEY]: null });
    window.dispatchEvent(new Event(ENGINE_EVENT));
  };

  const sendNow = () => {
    macConnection().kick();
    void (stats?.failed ? outbox().retryFailed() : outbox().nudge());
  };

  const pairButtons = <PairControls onPaired={setJustPaired} />;

  if (!mac.pairing) {
    return (
      <>
        <Group label="Your computer" hint="On your computer, open Sutra → Settings → Phones to show the pairing code.">
          <Row title="Let your computer do the work"
            desc="Pair this phone with Sutra on your Mac or Windows PC. It transcribes your recordings and writes the notes with the AI you use there, and every meeting shows up on both. Nothing goes to the Sutra cloud." />
          <Row title="Pair with your computer" className="stack">{pairButtons}</Row>
        </Group>
      </>
    );
  }

  const p = mac.pairing;
  const info = mac.hostInfo;
  const line = statusLine(mac.status, stats, p.hostName);
  const own = pairedAiChoice(settings);
  const engineId = own.engine ?? info?.activeEngine ?? null;
  const engineModel = own.engine ? own.model : info?.activeModel ?? null;
  const engineText = engineId
    ? `${AGENTS[engineId].label}${engineModel ? ` · ${prettyModel(engineModel)}` : ""}${own.engine ? "" : ` (${p.hostName}'s choice)`}`
    : `${p.hostName}'s choice`;
  const speech = info?.speech;

  return (
    <>
      <Group label="Your computer" hint={justPaired ? `Paired with ${justPaired}. Recordings from this phone are now transcribed on ${justPaired}.`
        : mac.status.state === "offline" ? mac.status.error ?? undefined : undefined}>
        <Row title={p.hostName} desc={<Status kind={line.kind}>{line.text}</Status>} />
        {mac.status.state === "revoked" ? (
          <>
            <Row title="Pair again" className="stack"
              desc={`${p.hostName} no longer recognises this phone.${stats?.recordings ? ` ${plural(stats.recordings, "recording")} still waiting here will be sent once you pair again.` : ""}`}>
              {pairButtons}
            </Row>
          </>
        ) : info && (
          <>
            <Row title="AI" desc={engineText}>
              {own.engine && <button className="btn sm" onClick={() => void followMac()}>Use {p.hostName}'s choice</button>}
            </Row>
            <Row title="Transcription"
              desc={speech?.ready ? `Ready on ${p.hostName}${speech.model ? ` · ${speech.model}` : ""}` : speech?.error ?? `Not set up on ${p.hostName} yet — choose a model in Settings → Intelligence there.`} />
          </>
        )}
      </Group>

      {!!stats && (stats.windows > 0 || stats.recordings > 0 || stats.failed > 0 || stats.notesFailed > 0) && (
        <Group label="Waiting on this phone" hint={`Kept encrypted on this phone only until ${p.hostName} transcribes it, then deleted.`}>
          {(stats.windows > 0 || stats.recordings > stats.notesFailed) && (
            <Row title={plural(stats.recordings || 1, "recording")} desc={mac.status.state === "online" ? `Sending to ${p.hostName}…` : `It'll be sent when ${p.hostName} is reachable.`}>
              {mac.status.state !== "revoked" && <button className="btn sm" onClick={sendNow}><RotateCw size={14} /> Send now</button>}
            </Row>
          )}
          {stats.notesFailed > 0 && (
            <Row title={`Notes for ${plural(stats.notesFailed, "recording")} couldn't be written`}
              desc={`The transcript is safe on this phone. Check the AI engine on ${p.hostName}, then try again.`}>
              {mac.status.state !== "revoked" && <button className="btn sm" onClick={() => void outbox().retryNotes()}><RotateCw size={14} /> Retry</button>}
            </Row>
          )}
          {stats.failed > 0 && (
            <Row title={`${plural(stats.failed, "part")} couldn't be transcribed`} desc={`${p.hostName} couldn't read this audio after several tries.`}>
              <div className="actions">
                <button className="btn sm" onClick={() => void outbox().discardFailed()}><Trash2 size={14} /> Delete</button>
                <button className="btn sm" onClick={() => void outbox().retryFailed()}><RotateCw size={14} /> Retry</button>
              </div>
            </Row>
          )}
        </Group>
      )}

      <Group>
        {!confirmUnpair ? (
          <Row title="Unpair" desc="This phone goes back to working on its own. Your meetings stay on both devices.">
            <button className="btn sm danger" onClick={() => { setLoss(null); setConfirmUnpair(true); }}>Unpair</button>
          </Row>
        ) : (
          <Row title={`Unpair from ${p.hostName}?`}
            desc={lossOf(loss ?? stats) ? `${plural(Math.max(1, (loss ?? stats)!.recordings), "recording")} waiting on this phone will be deleted (${plural(lossOf(loss ?? stats), "audio part")} not transcribed yet). This can't be undone.`
              : (loss ?? stats)?.recordings ? `${plural((loss ?? stats)!.recordings, "recording")} waiting for notes from ${p.hostName} will stay on this phone without notes.`
              : "Pair again any time from this screen."}>
            <div className="actions">
              <button className="btn sm" onClick={() => { setConfirmUnpair(false); setLoss(null); }}>Cancel</button>
              <button className="btn sm danger" onClick={() => void doUnpair()}>{lossOf(loss ?? stats) ? "Delete and unpair" : "Unpair"}</button>
            </div>
          </Row>
        )}
      </Group>
    </>
  );
}
