// Keeps one secure link to the paired Mac. Dials the best route (routes.ts), keeps it alive with pings,
// and redials with jittered backoff when it drops — at once when the app comes back to the foreground
// or the network returns. If the Mac says it no longer knows this phone (or tells us it removed it),
// the pairing is marked removed and retrying stops; recordings waiting on the phone stay put.
//
// A link that looks open may be dead (the phone switched networks, or slept): on resume and on network
// changes it's probed with one quick ping and redialled at once if that goes unanswered. host.info is
// re-read until it arrives (a computer still starting up answers "not fully running"), and again
// whenever the computer says something changed or the phone learns its speech engine isn't ready.
import { connectPhone, HandshakeFailed, type PhoneConnection, type SecureLink } from "../shared/pairing/link";
import { PING_INTERVAL_MS, sanitizeRoutes, type HostInfo, type Route } from "../shared/pairing/protocol";
import type { Pairing } from "./model";
import { DialFailed, DIAL_MESSAGES, dialRoutes, MAC_UNREACHABLE, RELAY_HANDSHAKE_FAST_MS, type DialReason } from "./routes";
import { getPairing, markRevoked, saveRoutes } from "./state";

export type MacStatus =
  | { state: "unpaired" }
  | { state: "connecting" }
  | { state: "online"; route: Route["kind"] }
  | { state: "offline"; error: string | null; reason?: DialReason }
  | { state: "revoked" };

export interface MacSnapshot { status: MacStatus; hostInfo: HostInfo | null; pairing: Pairing | null }

export interface SupervisorDeps {
  load(): Promise<Pairing | null>;
  /** `fast`: a link has worked this session, so a relay handshake can give up sooner. */
  dial(p: Pairing, opts?: { fast: boolean }): Promise<{ conn: PhoneConnection; route: Route }>;
  revoke(): Promise<void>;
  /** Persist the Mac's current routes (it may have gained a relay, or a new Wi-Fi address). */
  saveRoutes?(routes: Route[]): Promise<void>;
  random?: () => number;
  /** Audio is waiting for the Mac: redial sooner (the backoff caps at BACKOFF_URGENT_CAP_MS). */
  urgent?(): boolean;
  /** False when the phone knows it has no network (navigator.onLine): don't dial, say so. */
  networkUp?(): boolean;
}

/** Whether the paired computer can be used right now, and if not, why (for the recorder and Settings). */
export interface Reachability { online: boolean; reason: DialReason | "not_ready" | "connecting" | "revoked" | "unpaired" | null; message: string | null }

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 60_000;
export const BACKOFF_URGENT_CAP_MS = 12_000;
/** host.info retries while the link is up but the computer didn't answer it. */
export const INFO_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/** How often to look again while the computer's speech engine isn't ready (it also tells us). */
export const NOT_READY_POLL_MS = 60_000;
export const PROBE_TIMEOUT_MS = 3_000;
export const MAC_NOT_REACHABLE = "Your Mac isn't reachable right now. Open Sutra on your Mac and check that both are online, then try again.";
export const MAC_REMOVED = "Your Mac removed this phone. Pair again in Settings → Your Mac.";

/** Delay before redial number `attempt` (0-based): doubling from 1 s to a 60 s cap, with the upper
 *  half jittered so phones that lost the Mac together don't all knock at once. */
export function backoffDelay(attempt: number, random: () => number = Math.random, cap = BACKOFF_CAP_MS): number {
  const ceiling = Math.min(cap, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 16));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

export class ConnectionSupervisor {
  private snap: MacSnapshot = { status: { state: "unpaired" }, hostInfo: null, pairing: null };
  private current: SecureLink | null = null;
  private running = false;
  private dialing = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped whenever the pairing changes or we stop, so a dial already in flight is discarded. */
  private generation = 0;
  private listeners = new Set<() => void>();
  private infoTimer: ReturnType<typeof setTimeout> | null = null;
  private probing = false;
  /** A link worked at least once since the app started. */
  private everOnline = false;

  constructor(private readonly deps: SupervisorDeps) {}

  snapshot(): MacSnapshot { return this.snap; }
  link(): SecureLink | null { return this.current?.isOpen ? this.current : null; }
  get isOnline(): boolean { return !!this.link(); }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  async start(): Promise<void> {
    this.running = true;
    await this.reload();
  }

  stop(): void {
    this.running = false;
    this.reset();
  }

  /** Re-read the pairing (after unpairing, or a change made elsewhere) and connect if there is one. */
  async reload(): Promise<void> {
    this.reset();
    const gen = this.generation;
    const pairing = await this.deps.load();
    if (gen !== this.generation) return;
    this.set({ pairing, hostInfo: null, status: !pairing ? { state: "unpaired" } : pairing.revokedAt ? { state: "revoked" } : { state: "offline", error: null } });
    if (pairing && !pairing.revokedAt && this.running) this.dial();
  }

  /** A link that was just made by pairing: use it instead of dialling again. */
  adopt(pairing: Pairing, link: SecureLink, route: Route["kind"]): void {
    this.reset();
    this.set({ pairing, hostInfo: null });
    this.attach(link, route);
  }

  /** Try now (app resumed, network back, or someone is waiting) instead of at the next backoff tick.
   *  An open link is probed instead: one that doesn't answer within PROBE_TIMEOUT_MS is redialled. */
  kick(): void {
    const s = this.snap.status.state;
    if (s === "online") { void this.probe(); return; }
    if (!this.running || this.dialing || s === "unpaired" || s === "revoked") return;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.attempt = 0;
    this.dial();
  }

  /** Is the open link really alive? False (and a redial under way) when it isn't. */
  async probe(): Promise<boolean> {
    const l = this.current;
    if (!l?.isOpen || this.probing) return !!l?.isOpen;
    this.probing = true;
    try {
      const ok = await l.probe(PROBE_TIMEOUT_MS);
      if (!ok && this.running && this.current === null) this.kick(); // closed by the probe: dial now, not after backoff
      return ok;
    } finally { this.probing = false; }
  }

  /** A request failed because the computer's speech engine (or the app itself) isn't ready: stop
   *  sending audio until it says it is, and ask again. */
  markNotReady(error: string): void {
    const info = this.snap.hostInfo;
    if (info?.speech.ready) this.set({ hostInfo: { ...info, speech: { ...info.speech, ready: false, error } } });
    const l = this.current;
    if (l) this.scheduleInfo(l, 5_000);
  }

  /** Cheap: can the computer be used right now, and if not, a sentence saying why. */
  reachability(): Reachability {
    const st = this.snap.status;
    if (st.state === "online") {
      const sp = this.snap.hostInfo?.speech;
      if (sp && !sp.ready) return { online: false, reason: "not_ready", message: `Transcription isn't ready on your computer yet${sp.error ? ` (${sp.error})` : ""}. Recordings are kept here until it is.` };
      return { online: true, reason: null, message: null };
    }
    if (st.state === "offline") return { online: false, reason: st.reason ?? "unreachable", message: st.error ?? DIAL_MESSAGES[st.reason ?? "unreachable"] };
    if (st.state === "connecting") return { online: false, reason: "connecting", message: null };
    if (st.state === "revoked") return { online: false, reason: "revoked", message: MAC_REMOVED };
    return { online: false, reason: "unpaired", message: null };
  }

  /** The link, waiting up to `timeoutMs` for the Mac; fails with a message the user can act on. */
  whenOnline(timeoutMs = 20_000): Promise<SecureLink> {
    const now = this.link();
    if (now) return Promise.resolve(now);
    const s = this.snap.status.state;
    if (s === "revoked") return Promise.reject(new Error(MAC_REMOVED));
    if (s === "unpaired") return Promise.reject(new Error("This phone isn't paired with a Mac."));
    this.kick();
    return new Promise((resolve, reject) => {
      const done = (fn: () => void) => { clearTimeout(timer); off(); fn(); };
      const timer = setTimeout(() => done(() => reject(new Error(MAC_NOT_REACHABLE))), timeoutMs);
      const off = this.subscribe(() => {
        const l = this.link();
        if (l) done(() => resolve(l));
        else if (this.snap.status.state === "revoked") done(() => reject(new Error(MAC_REMOVED)));
        else if (this.snap.status.state === "unpaired") done(() => reject(new Error("This phone isn't paired with a Mac.")));
      });
    });
  }

  private reset(): void {
    this.generation++;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.attempt = 0;
    this.dialing = false;
    if (this.infoTimer) { clearTimeout(this.infoTimer); this.infoTimer = null; }
    const l = this.current;
    this.current = null;
    l?.close("reset");
  }

  private set(patch: Partial<MacSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const fn of [...this.listeners]) { try { fn(); } catch { /* listener bug */ } }
  }

  private dial(): void {
    const pairing = this.snap.pairing;
    if (!pairing || this.dialing) return;
    if (this.deps.networkUp?.() === false) {
      // Nothing to dial over; the `online` event kicks us when the network is back.
      this.set({ status: { state: "offline", error: DIAL_MESSAGES.no_internet, reason: "no_internet" } });
      this.schedule();
      return;
    }
    const gen = this.generation;
    this.dialing = true;
    this.set({ status: { state: "connecting" } });
    this.deps.dial(pairing, { fast: this.everOnline }).then(
      ({ conn, route }) => {
        if (gen !== this.generation) { conn.link.close("stale"); return; }
        this.dialing = false;
        this.attach(conn.link, route.kind);
      },
      (e) => {
        if (gen !== this.generation) return;
        this.dialing = false;
        if (e instanceof HandshakeFailed && e.code === "unknown_device") { void this.revoked(); return; }
        const reason: DialReason = e instanceof DialFailed ? e.reason : "unreachable";
        this.set({ status: { state: "offline", error: e instanceof HandshakeFailed ? e.message : MAC_UNREACHABLE, reason } });
        this.schedule();
      },
    );
  }

  private attach(link: SecureLink, route: Route["kind"]): void {
    this.current = link;
    this.attempt = 0;
    this.everOnline = true;
    // Pings every 20 s; 15 s without an answer means the route is gone.
    link.startKeepalive(PING_INTERVAL_MS, 15_000);
    link.onEvent((e) => {
      if (e === "host.changed") void this.refreshInfo(link);
      else if (e === "revoked") void this.revoked();
    });
    link.onClose(() => {
      if (this.current !== link) return;
      this.current = null;
      if (this.infoTimer) { clearTimeout(this.infoTimer); this.infoTimer = null; }
      this.set({ status: { state: "offline", error: null } });
      this.schedule();
    });
    if (!link.isOpen) return; // closed before we got here; onClose above already rescheduled
    // What the last link said about the computer may be stale (it may have restarted): ask again.
    this.set({ status: { state: "online", route }, hostInfo: null });
    void this.refreshInfo(link);
  }

  private scheduleInfo(link: SecureLink, ms: number, attempt = 0): void {
    if (this.infoTimer) clearTimeout(this.infoTimer);
    this.infoTimer = setTimeout(() => { this.infoTimer = null; void this.refreshInfo(link, attempt); }, ms);
  }

  private async refreshInfo(link: SecureLink, attempt = 0): Promise<void> {
    let info: HostInfo;
    try {
      info = await link.request("host.info", {}, 15_000);
    } catch {
      // Busy, starting up, or a dying link: try again while this link is the one we use.
      if (this.current === link && link.isOpen) this.scheduleInfo(link, INFO_RETRY_MS[Math.min(attempt, INFO_RETRY_MS.length - 1)], attempt + 1);
      return;
    }
    try {
      if (this.current !== link) return;
      if (this.infoTimer) { clearTimeout(this.infoTimer); this.infoTimer = null; }
      this.set({ hostInfo: info });
      // Speech not ready yet (a model downloading): look again now and then — it also says when it is.
      if (!info.speech?.ready) this.scheduleInfo(link, NOT_READY_POLL_MS);
      // An older Mac sends no routes: keep the ones from pairing.
      const routes = sanitizeRoutes(info.routes);
      const p = this.snap.pairing;
      if (p && routes.length && JSON.stringify(routes) !== JSON.stringify(p.routes)) {
        this.set({ pairing: { ...p, routes } });
        await this.deps.saveRoutes?.(routes).catch(() => {});
      }
    } catch { /* saving routes is best-effort */ }
  }

  private schedule(): void {
    if (!this.running || this.timer || this.snap.status.state === "revoked") return;
    const delay = backoffDelay(this.attempt++, this.deps.random, this.deps.urgent?.() ? BACKOFF_URGENT_CAP_MS : BACKOFF_CAP_MS);
    this.timer = setTimeout(() => { this.timer = null; this.dial(); }, delay);
  }

  private async revoked(): Promise<void> {
    if (this.snap.status.state === "revoked") return;
    this.reset();
    const pairing = this.snap.pairing ? { ...this.snap.pairing, revokedAt: new Date().toISOString() } : null;
    this.set({ status: { state: "revoked" }, pairing, hostInfo: null });
    try { await this.deps.revoke(); } catch { /* the in-memory state already stops us */ }
  }
}

/** The relay starts this long after the LAN when reconnecting (LAN still wins on the same Wi-Fi). */
export const RELAY_HEAD_START_MS = 400;

/** The real dialler: LAN and relay raced, reconnecting with the stored link key. */
export function dialPairing(p: Pairing, open?: Parameters<typeof dialRoutes>[2], opts: { fast?: boolean } = {}): Promise<{ conn: PhoneConnection; route: Route }> {
  return dialRoutes(p.routes, (sock, _route, timeoutMs) => connectPhone(sock, {
    hostId: p.hostId, hostKey: p.hostKey, identity: p.identity, deviceId: p.deviceId, linkKey: p.linkKey, timeoutMs,
  }), open, {
    relayHeadStartMs: RELAY_HEAD_START_MS,
    relayHandshakeMs: opts.fast ? RELAY_HANDSHAKE_FAST_MS : undefined,
    discard: (c) => (c as PhoneConnection).link.close("another route won"),
  }).then(({ result, route }) => ({ conn: result, route }));
}

let shared: ConnectionSupervisor | null = null;
/** The app's one connection to the paired Mac (created on first use; started by the pairing runtime). */
export function macConnection(): ConnectionSupervisor {
  return (shared ??= new ConnectionSupervisor({
    load: getPairing, dial: (p, o) => dialPairing(p, undefined, o), revoke: markRevoked, saveRoutes,
    urgent: () => audioWaiting,
    networkUp: () => (typeof navigator === "undefined" || navigator.onLine !== false),
  }));
}

let audioWaiting = false;
/** The queue tells the connection whether audio is waiting (it then redials sooner). */
export function setAudioWaiting(v: boolean): void { audioWaiting = v; }
