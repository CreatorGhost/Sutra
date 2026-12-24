// Phone side of "pair your phone with your Mac", wired into the app: the one connection, the one
// queue of recordings waiting for the Mac, what starts them, and hooks for the UI.
import { useEffect, useState, useSyncExternalStore } from "react";
import { App as CapApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { desktop } from "../desktop/bridge";
import { processSession } from "../local/extraction";
import { ingestWindow } from "../local/ingest";
import { exportMeetingBundle } from "../local/meetingBundle";
import { preuploadAudio, uploadBlob } from "../providers/pairedMacProvider";
import * as repo from "../local/repo";
import { macProvider } from "../providers";
import { setWindowSpoolSource } from "../lib/capture";
import type { PairOffer } from "../shared/pairing/protocol";
import { macConnection, setAudioWaiting, type MacSnapshot, type Reachability } from "./connection";
import { thisDevice, type Pairing } from "./model";
import { capacitorQueueFs, Outbox, type QueueStats } from "./outbox";
import { forgetPairing, getPairing, pairWithOffer } from "./state";

/** The Mac can take audio: connected, and its speech engine is ready. */
function macReady(): boolean {
  const c = macConnection();
  return c.isOnline && c.snapshot().hostInfo?.speech.ready === true;
}

/** Notes need an AI engine on the computer. An older computer that lists no engines gets the benefit
 *  of the doubt (writing the notes says what's wrong if it can't). */
function notesReady(): boolean {
  const engines = macConnection().snapshot().hostInfo?.engines;
  return !engines?.length || engines.some((e) => e.ready);
}

let box: Outbox | null = null;
/** Bundles bigger than this go up as a blob (sealed frames must stay well under the relay's 1 MiB). */
const INLINE_BUNDLE_BYTES = 256 * 1024;
/** While anything waits, look again this often even if nothing else says to (a safety net). */
const PERIODIC_DRAIN_MS = 2 * 60_000;

export function outbox(): Outbox {
  return (box ??= new Outbox({
    fs: capacitorQueueFs,
    storageKey: async () => (await getPairing())?.storageKey ?? null,
    ready: macReady,
    notesReady,
    ingest: async (sid, blob, index, filename, startMs) => ingestWindow(sid, blob, index, macProvider(await repo.getSettings()), filename, startMs),
    preupload: async (blob) => preuploadAudio(await macConnection().whenOnline(5_000), blob),
    onNotReady: (error) => macConnection().markNotReady(error),
    process: async (sid) => processSession(sid, macProvider(await repo.getSettings())),
    conversations: async (sid) => {
      const [all, noNotes] = await Promise.all([repo.sessionConversationIds(sid), repo.sessionConversationsWithoutMemory(sid)]);
      return all.map((id) => ({ id, finished: !noNotes.includes(id) }));
    },
    sync: async (cid) => {
      const bundle = await exportMeetingBundle(cid, thisDevice());
      const link = await macConnection().whenOnline();
      // A long meeting won't fit in one relay message: upload it in chunks and send the id instead.
      const json = new TextEncoder().encode(JSON.stringify(bundle));
      const params = json.length > INLINE_BUNDLE_BYTES ? { blobId: await uploadBlob(link, json) } : { bundle };
      await link.request("meetings.put", params, 60_000);
    },
  }));
}

let started = false;
/** Start once per app launch (phone/web only): connect to the paired Mac, redial on resume and when the
 *  network returns, recover recordings cut short by the app being killed, and send what's waiting. */
export function startPairingRuntime(): void {
  if (desktop || started) return;
  started = true;
  const conn = macConnection();
  // The recorder's chunks go to the queue as they're recorded, while a paired recording is live.
  setWindowSpoolSource(() => outbox().liveSpool());

  let wasReady = false;
  let wasNotes = false;
  let lastLink: unknown = null;
  conn.subscribe(() => {
    const ready = macReady();
    const notes = ready && notesReady();
    const link = conn.link();
    // A new link: errors from the old one (timeouts on a dead route) shouldn't keep audio waiting.
    if (ready && link !== lastLink) void outbox().nudge();
    else if ((ready && !wasReady) || (notes && !wasNotes)) void outbox().drain();
    wasReady = ready;
    wasNotes = notes;
    if (link) lastLink = link;
  });
  // Is audio waiting? The connection redials sooner while it is.
  const track = () => { void outbox().stats().then((s) => setAudioWaiting(s.windows > 0 || s.recordings > 0)).catch(() => {}); };
  outbox().subscribe((e) => { if (e.t === "changed") track(); });
  setInterval(() => {
    void outbox().stats().then((s) => {
      setAudioWaiting(s.windows > 0 || s.recordings > 0);
      if (s.windows > 0 || s.recordings > s.notesFailed) void outbox().drain();
    }).catch(() => {});
  }, PERIODIC_DRAIN_MS);

  // The network changed under us: a link that looks open may be dead — probe it (or dial now).
  const netChanged = () => conn.kick();
  window.addEventListener("online", netChanged);
  window.addEventListener("offline", netChanged);
  (navigator as Navigator & { connection?: EventTarget }).connection?.addEventListener?.("change", netChanged);
  if (Capacitor.isNativePlatform()) {
    void CapApp.addListener("appStateChange", ({ isActive }) => {
      if (!isActive) return;
      conn.kick();
      void outbox().nudge();
    });
  }
  void (async () => {
    await conn.start();
    if (!(await getPairing())) return;
    for (const sid of await outbox().recover()) await repo.closeSession(sid).catch(() => {});
    track();
    void outbox().drain();
  })().catch((e) => console.warn("[pairing] start failed", String((e as Error)?.message ?? e)));
}

/** Pair with the Mac whose code was scanned or pasted, and start using it. */
export async function pair(offer: PairOffer): Promise<Pairing> {
  const { pairing, link, route } = await pairWithOffer(offer);
  macConnection().adopt(pairing, link, route.kind);
  return pairing;
}

/** What unpairing would delete: audio not yet transcribed, and recordings without notes. */
export type UnpairResult = { unpaired: true } | { unpaired: false; waiting: QueueStats };

/** Forget the Mac. Recordings still waiting for it would be deleted with it, so when there are any,
 *  nothing happens unless `discardWaiting` is set: the caller gets what would be lost, to confirm. */
export async function unpair(opts: { discardWaiting?: boolean } = {}): Promise<UnpairResult> {
  const waiting = await outbox().stats();
  if (!opts.discardWaiting && (waiting.windows || waiting.failed || waiting.recordings)) return { unpaired: false, waiting };
  await forgetPairing();
  await macConnection().reload();
  await outbox().clear();
  return { unpaired: true };
}

/** Can the paired computer take a recording right now? Cheap — for the recorder to say at record start
 *  that the recording will be kept on the phone and sent later. Null when this phone isn't paired. */
export function macReachability(): Reachability | null {
  const c = macConnection();
  return c.snapshot().pairing ? c.reachability() : null;
}

// ---- hooks ----

export function useMac(): MacSnapshot {
  const conn = macConnection();
  return useSyncExternalStore((cb) => conn.subscribe(cb), () => conn.snapshot());
}

/** What's waiting on the phone for the Mac (null until read, or when `enabled` is false). */
export function useQueueStats(enabled = true): QueueStats | null {
  const [stats, setStats] = useState<QueueStats | null>(null);
  useEffect(() => {
    if (!enabled) { setStats(null); return; }
    let alive = true;
    const load = () => { void outbox().stats().then((s) => { if (alive) setStats(s); }).catch(() => {}); };
    load();
    const off = outbox().subscribe((e) => { if (e.t === "changed") load(); });
    return () => { alive = false; off(); };
  }, [enabled]);
  return stats;
}
