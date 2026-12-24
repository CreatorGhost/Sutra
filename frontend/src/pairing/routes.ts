// Picking a way to the Mac. The pairing code lists every route it can be reached on: its LAN
// address(es) and, if set up, the user's own relay. LAN is tried first — every LAN address at once,
// briefly, since on the same Wi-Fi one answers in milliseconds and the others never do — then the relay.
// Reconnects can race the two instead (`relayHeadStartMs`): the relay starts shortly after the LAN, not
// only once every LAN address has timed out. The first route that completes the handshake wins.
//
// When nothing works, the error says why (DialFailed.reason): no internet, the relay can't be reached,
// the relay says the computer is offline (close 4004), or it's busy — so Settings can say something
// more useful than "couldn't reach your Mac".
import { browserSocket, HandshakeFailed, type LinkSocket } from "../shared/pairing/link";
import type { Route } from "../shared/pairing/protocol";

export const LAN_OPEN_MS = 2_500;
export const LAN_HANDSHAKE_MS = 8_000;
export const RELAY_OPEN_MS = 10_000;
export const RELAY_HANDSHAKE_MS = 15_000;
/** Once a link has worked this session, a relay handshake that takes longer than this won't succeed. */
export const RELAY_HANDSHAKE_FAST_MS = 8_000;

export const MAC_UNREACHABLE = "Couldn't reach your Mac. Check that it's on with Sutra open and online, then try again.";

/** Why a dial failed, most specific first. */
export type DialReason = "no_internet" | "relay_unreachable" | "computer_offline" | "busy" | "unreachable";

export const DIAL_MESSAGES: Record<DialReason, string> = {
  no_internet: "This phone is offline. Recordings are kept here and sent when it's back online.",
  relay_unreachable: "Couldn't reach your relay. Check this phone's internet connection; recordings are kept here until it works.",
  computer_offline: "Your computer is asleep, off, or not connected. Recordings are kept here and sent when Sutra is running on it again.",
  busy: "Your computer is busy with other phones. Trying again shortly.",
  unreachable: MAC_UNREACHABLE,
};

/** The relay's close codes (infra/sutra-relay/src/hub.ts CLOSE). */
const RELAY_MAC_OFFLINE = 4004;
const RELAY_TOO_MANY = 4029;

/** A dial that failed for a reason the UI can name; still a HandshakeFailed for older callers. */
export class DialFailed extends HandshakeFailed {
  constructor(readonly reason: DialReason) { super("closed", DIAL_MESSAGES[reason]); }
}

/** A socket that never opened; `closeCode` when the server closed it with one. */
export class OpenFailed extends Error {
  constructor(readonly closeCode?: number) { super("unreachable"); }
}

/** Opens a socket and resolves once it can send. */
export type OpenSocket = (url: string, timeoutMs: number) => Promise<LinkSocket>;

export const openWebSocket: OpenSocket = (url, timeoutMs) => new Promise((resolve, reject) => {
  let ws: WebSocket;
  try { ws = new WebSocket(url); } catch { reject(new OpenFailed()); return; }
  let settled = false;
  const fail = (code?: number) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { ws.close(); } catch { /* not open yet */ }
    reject(new OpenFailed(code));
  };
  const timer = setTimeout(() => fail(), timeoutMs);
  ws.addEventListener("open", () => { if (settled) return; settled = true; clearTimeout(timer); resolve(browserSocket(ws)); }, { once: true });
  ws.addEventListener("error", () => fail(), { once: true });
  ws.addEventListener("close", (e: CloseEvent) => fail(e.code), { once: true });
});

/** Failures that another route can't fix (the Mac itself said no). */
const FINAL = new Set(["bad_code", "expired", "unknown_device", "version", "busy"]);
const isFinal = (e: unknown) => e instanceof HandshakeFailed && !(e instanceof DialFailed) && FINAL.has(e.code);

/** What a failed relay attempt says about the computer behind it. */
function relayReason(e: unknown, opened: boolean): DialReason {
  const code = e instanceof OpenFailed || e instanceof HandshakeFailed ? e.closeCode : undefined;
  if (code === RELAY_MAC_OFFLINE) return "computer_offline";
  if (code === RELAY_TOO_MANY || code === 1013) return "busy";
  // The relay answered but the computer never did (an older relay keeps a sleeping Mac's socket open).
  if (opened) return "computer_offline";
  return "relay_unreachable";
}

const RANK: DialReason[] = ["computer_offline", "busy", "relay_unreachable", "unreachable"];

/** The first of several sockets to open; the rest are closed when they do. */
function openFirst(routes: Route[], timeoutMs: number, open: OpenSocket): Promise<{ route: Route; sock: LinkSocket }> {
  return new Promise((resolve, reject) => {
    let left = routes.length;
    let won = false;
    for (const route of routes) {
      open(route.url, timeoutMs).then(
        (sock) => { if (won) { sock.close(1000, "another route won"); return; } won = true; resolve({ route, sock }); },
        () => { if (--left === 0 && !won) reject(new Error("unreachable")); },
      );
    }
  });
}

export interface DialOptions {
  /** Race: start the relay this long after the LAN instead of after every LAN address failed. */
  relayHeadStartMs?: number;
  relayHandshakeMs?: number;
  /** Close a result that lost the race (only needed with relayHeadStartMs). */
  discard?: (result: unknown) => void;
}

/** Connect over the best route: LAN (all addresses in parallel), then the relay. `handshake` runs on
 *  the opened socket; a handshake the Mac refused (wrong code, removed phone, …) ends the search. */
export async function dialRoutes<T>(
  routes: Route[],
  handshake: (sock: LinkSocket, route: Route, timeoutMs: number) => Promise<T>,
  open: OpenSocket = openWebSocket,
  opts: DialOptions = {},
): Promise<{ result: T; route: Route }> {
  let last: unknown = null;
  const reasons: DialReason[] = [];
  let done = false;

  const lanPath = async (): Promise<{ result: T; route: Route } | null> => {
    let lan = routes.filter((r) => r.kind === "lan");
    while (lan.length && !done) {
      let opened: { route: Route; sock: LinkSocket };
      try { opened = await openFirst(lan, LAN_OPEN_MS, open); } catch { break; }
      const { route, sock } = opened;
      if (done) { sock.close(1000, "another route won"); return null; }
      lan = lan.filter((r) => r !== route);
      try { return { result: await handshake(sock, route, LAN_HANDSHAKE_MS), route }; }
      catch (e) { if (isFinal(e)) throw e; last = e; sock.close(1000, "handshake failed"); }
    }
    if (routes.some((r) => r.kind === "lan")) reasons.push("unreachable");
    return null;
  };

  const relayPath = async (): Promise<{ result: T; route: Route } | null> => {
    for (const route of routes.filter((r) => r.kind === "relay")) {
      if (done) return null;
      let sock: LinkSocket;
      try { sock = await open(route.url, RELAY_OPEN_MS); } catch (e) { reasons.push(relayReason(e, false)); continue; }
      if (done) { sock.close(1000, "another route won"); return null; }
      try { return { result: await handshake(sock, route, opts.relayHandshakeMs ?? RELAY_HANDSHAKE_MS), route }; }
      catch (e) { if (isFinal(e)) throw e; last = e; reasons.push(relayReason(e, true)); sock.close(1000, "handshake failed"); }
    }
    return null;
  };

  const failure = (): never => {
    // A route that answered as a different Mac says more than "unreachable".
    if (last instanceof HandshakeFailed && last.code === "host_mismatch") throw last;
    const best = RANK.find((r) => reasons.includes(r));
    throw best && best !== "unreachable" ? new DialFailed(best) : new HandshakeFailed("closed", MAC_UNREACHABLE);
  };

  if (opts.relayHeadStartMs === undefined || !routes.some((r) => r.kind === "lan") || !routes.some((r) => r.kind === "relay")) {
    const won = (await lanPath()) ?? (await relayPath());
    return won ?? failure();
  }

  // Race: the relay starts after its head start, or as soon as the LAN has nothing left to try.
  return new Promise((resolve, reject) => {
    let pending = 2;
    let startRelay: () => void = () => {};
    const relayGo = new Promise<void>((r) => { startRelay = r; });
    const timer = setTimeout(() => startRelay(), opts.relayHeadStartMs);
    const finish = (p: Promise<{ result: T; route: Route } | null>) => p.then(
      (won) => {
        if (won && !done) { done = true; clearTimeout(timer); startRelay(); resolve(won); return; }
        if (won) { opts.discard?.(won.result); return; }
        if (--pending === 0 && !done) { done = true; try { failure(); } catch (e) { reject(e); } }
      },
      (e) => { if (!done) { done = true; clearTimeout(timer); startRelay(); reject(e); } },
    );
    // The LAN gave up: no reason to wait out the head start. (When it wins, `finish` releases the relay
    // path only after `done` is set, so the relay is never dialled.)
    void finish(lanPath().then((won) => { if (!won) { clearTimeout(timer); startRelay(); } return won; }));
    void finish(relayGo.then(() => (done ? null : relayPath())));
  });
}
