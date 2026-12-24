import { afterEach, describe, expect, it, vi } from "vitest";
import { HandshakeFailed, type LinkSocket } from "../../shared/pairing/link";
import type { Route } from "../../shared/pairing/protocol";
import { backoffDelay, BACKOFF_URGENT_CAP_MS, ConnectionSupervisor, INFO_RETRY_MS, MAC_NOT_REACHABLE, MAC_REMOVED, type SupervisorDeps } from "../connection";
import type { Pairing } from "../model";
import { DialFailed, DIAL_MESSAGES, dialRoutes, MAC_UNREACHABLE, OpenFailed, type OpenSocket } from "../routes";

const lan1: Route = { kind: "lan", url: "ws://192.168.1.4:47321" };
const lan2: Route = { kind: "lan", url: "ws://10.0.0.7:47321" };
const relay: Route = { kind: "relay", url: "wss://relay.example.workers.dev/phone/h1" };

function fakeSocket(url: string, closed: string[]): LinkSocket {
  return { send: () => {}, close: () => { closed.push(url); }, onMessage: () => {}, onClose: () => {} };
}

/** Opens after `delays[url]` ms, or fails when the url has no delay. */
function fakeOpen(delays: Record<string, number>) {
  const opened: string[] = [];
  const closed: string[] = [];
  const open: OpenSocket = (url) => {
    opened.push(url);
    return new Promise((res, rej) => {
      if (delays[url] == null) setTimeout(() => rej(new Error("unreachable")), 1);
      else setTimeout(() => res(fakeSocket(url, closed)), delays[url]);
    });
  };
  return { open, opened, closed };
}

describe("route selection", () => {
  it("tries every LAN address at once and keeps the first to answer", async () => {
    const net = fakeOpen({ [lan1.url]: 40, [lan2.url]: 5, [relay.url]: 1 });
    const r = await dialRoutes([lan1, lan2, relay], async (_s, route) => route.url, net.open);
    expect(r.route).toBe(lan2);
    expect(net.opened).toEqual([lan1.url, lan2.url]); // both dialled together; the relay wasn't needed
    await new Promise((res) => setTimeout(res, 60));
    expect(net.closed).toEqual([lan1.url]);          // the slower one is hung up when it answers
  });

  it("falls back to the relay when no LAN address answers", async () => {
    const net = fakeOpen({ [relay.url]: 1 });
    const r = await dialRoutes([lan1, lan2, relay], async (_s, route) => route.url, net.open);
    expect(r.route).toBe(relay);
    expect(net.opened).toEqual([lan1.url, lan2.url, relay.url]);
  });

  it("moves on when a LAN address belongs to another Mac", async () => {
    const net = fakeOpen({ [lan1.url]: 1, [relay.url]: 1 });
    const r = await dialRoutes([lan1, relay], async (_s, route) => {
      if (route.kind === "lan") throw new HandshakeFailed("host_mismatch", "different Mac");
      return route.url;
    }, net.open);
    expect(r.route).toBe(relay);
    expect(net.closed).toEqual([lan1.url]);
  });

  it("stops at once when the Mac refuses (removed phone, wrong code)", async () => {
    const net = fakeOpen({ [lan1.url]: 1, [relay.url]: 1 });
    const err = await dialRoutes([lan1, relay], async () => { throw new HandshakeFailed("unknown_device", "no"); }, net.open).catch((e) => e);
    expect(err.code).toBe("unknown_device");
    expect(net.opened).toEqual([lan1.url]);
  });

  it("says plainly when nothing answers", async () => {
    const net = fakeOpen({});
    const err = await dialRoutes([lan1, lan2], async () => "x", net.open).catch((e) => e);
    expect(err).toBeInstanceOf(HandshakeFailed);
    expect(err.message).toBe(MAC_UNREACHABLE);
  });

  it("says which part is missing: the relay, or the computer behind it", async () => {
    const noRelay = await dialRoutes([lan1, relay], async () => "x", fakeOpen({}).open).catch((e) => e);
    expect(noRelay).toBeInstanceOf(HandshakeFailed); // older callers still see a handshake failure
    expect(noRelay).toMatchObject({ reason: "relay_unreachable", message: DIAL_MESSAGES.relay_unreachable });

    // The relay answers, then closes with 4004: the computer isn't connected to it.
    const asleep: OpenSocket = async () => fakeSocket(relay.url, []);
    const offline = await dialRoutes([relay], async () => { throw new HandshakeFailed("closed", "closed", 4004); }, asleep).catch((e) => e);
    expect(offline).toMatchObject({ reason: "computer_offline" });
    const busy = await dialRoutes([relay], async () => { throw new HandshakeFailed("closed", "closed", 4029); }, asleep).catch((e) => e);
    expect(busy).toMatchObject({ reason: "busy" });
    // A refusal before the socket opened carries its close code too.
    const refused: OpenSocket = async () => { throw new OpenFailed(4004); };
    expect(await dialRoutes([relay], async () => "x", refused).catch((e) => e)).toMatchObject({ reason: "computer_offline" });
  });

  it("races the relay against the LAN when asked, and closes the loser", async () => {
    // LAN opens only after 200 ms; the relay starts after a 20 ms head start and wins.
    const net = fakeOpen({ [lan1.url]: 200, [relay.url]: 1 });
    const r = await dialRoutes([lan1, relay], async (_s, route) => route.url, net.open, { relayHeadStartMs: 20 });
    expect(r.route).toBe(relay);
    await new Promise((res) => setTimeout(res, 250));
    expect(net.closed).toEqual([lan1.url]); // opened late: hung up without a handshake

    // A LAN handshake already under way when the relay wins finishes, and its result is discarded.
    const slow = fakeOpen({ [lan1.url]: 5, [relay.url]: 1 });
    const discarded: string[] = [];
    const r1 = await dialRoutes([lan1, relay], async (_s, route) => {
      if (route.kind === "lan") await new Promise((res) => setTimeout(res, 100));
      return route.url;
    }, slow.open, { relayHeadStartMs: 20, discard: (x) => discarded.push(x as string) });
    expect(r1.route).toBe(relay);
    await new Promise((res) => setTimeout(res, 150));
    expect(discarded).toEqual([lan1.url]);

    // On the same Wi-Fi the LAN answers within the head start and the relay is never dialled.
    const fast = fakeOpen({ [lan1.url]: 1, [relay.url]: 1 });
    const r2 = await dialRoutes([lan1, relay], async (_s, route) => route.url, fast.open, { relayHeadStartMs: 50 });
    expect(r2.route).toBe(lan1);
    await new Promise((res) => setTimeout(res, 80));
    expect(fast.opened).toEqual([lan1.url]);
  });
});

describe("backoff", () => {
  it("doubles from 1 s to a 60 s cap, jittered in the upper half", () => {
    expect([0, 1, 2, 3].map((n) => backoffDelay(n, () => 1))).toEqual([1000, 2000, 4000, 8000]);
    expect(backoffDelay(0, () => 0)).toBe(500);
    expect(backoffDelay(10, () => 1)).toBe(60_000);
    expect(backoffDelay(50, () => 0)).toBe(30_000);
  });
});

class FakeLink {
  isOpen = true;
  infoCalls = 0;
  keepalive = false;
  private events: ((e: string, d: unknown) => void)[] = [];
  private closes: ((r: string) => void)[] = [];
  startKeepalive() { this.keepalive = true; }
  onEvent(h: (e: string, d: unknown) => void) { this.events.push(h); return () => {}; }
  onClose(h: (r: string) => void) { if (!this.isOpen) h("closed"); else this.closes.push(h); }
  info: Record<string, unknown> = { hostName: "Mac", speech: { ready: true } };
  /** host.info fails this many more times (a computer still starting up). */
  infoFailures = 0;
  probeOk = true;
  probes = 0;
  async request(m: string) {
    if (m !== "host.info") throw new Error(m);
    this.infoCalls++;
    if (this.infoFailures > 0) { this.infoFailures--; throw new Error("Sutra isn't fully running on your Mac right now."); }
    return this.info;
  }
  async probe() { this.probes++; if (!this.probeOk) { this.close(); return false; } return true; }
  close() { if (!this.isOpen) return; this.isOpen = false; this.closes.forEach((h) => h("closed")); }
  emit(e: string) { this.events.forEach((h) => h(e, null)); }
}

const pairing = (revokedAt: string | null = null): Pairing => ({
  hostId: "h1", hostName: "Mac", hostKey: "k", routes: [lan1, relay], deviceId: "dev-1", linkKey: "lk",
  identity: { publicKey: "p", privateJwk: {} }, storageKey: "sk", pairedAt: "", revokedAt,
});

function supervisor(dial: SupervisorDeps["dial"], p: Pairing | null = pairing()) {
  const revoke = vi.fn(async () => {});
  const sup = new ConnectionSupervisor({ load: async () => p, dial, revoke, random: () => 0 });
  return { sup, revoke };
}
const online = (link: FakeLink, kind: Route["kind"] = "lan") => async () => ({ conn: { link, deviceId: "dev-1", linkKey: "lk", hostName: "Mac" } as any, route: kind === "lan" ? lan1 : relay });

describe("connection supervisor", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("learns the Mac's current routes (a relay set up after pairing) and saves them", async () => {
    const link = new FakeLink();
    const fresh: Route[] = [lan2, { kind: "relay", url: "wss://sutra-relay.me.workers.dev/phone/h1" }];
    link.info = { hostName: "Mac", speech: { ready: true }, routes: [...fresh, { kind: "lan", url: "http://bad" }] };
    const saveRoutes = vi.fn(async () => {});
    const sup = new ConnectionSupervisor({ load: async () => pairing(), dial: online(link), revoke: async () => {}, saveRoutes, random: () => 0 });
    await sup.start();
    await vi.waitFor(() => expect(saveRoutes).toHaveBeenCalledWith(fresh));
    expect(sup.snapshot().pairing?.routes).toEqual(fresh);
    // Nothing new on the next refresh: nothing saved again.
    link.emit("host.changed");
    await vi.waitFor(() => expect(link.infoCalls).toBe(2));
    expect(saveRoutes).toHaveBeenCalledTimes(1);
    sup.stop();
  });

  it("keeps the paired routes when an older Mac sends none", async () => {
    const link = new FakeLink();
    const saveRoutes = vi.fn(async () => {});
    const sup = new ConnectionSupervisor({ load: async () => pairing(), dial: online(link), revoke: async () => {}, saveRoutes, random: () => 0 });
    await sup.start();
    await vi.waitFor(() => expect(link.infoCalls).toBe(1));
    expect(saveRoutes).not.toHaveBeenCalled();
    expect(sup.snapshot().pairing?.routes).toEqual([lan1, relay]);
    sup.stop();
  });

  it("redials with backoff while the Mac is away, and kick() skips the wait", async () => {
    vi.useFakeTimers();
    const dial = vi.fn(async () => { throw new Error("down"); });
    const { sup } = supervisor(dial);
    await sup.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(dial).toHaveBeenCalledTimes(1);
    expect(sup.snapshot().status).toMatchObject({ state: "offline" });
    await vi.advanceTimersByTimeAsync(499);
    expect(dial).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);   // 0.5 s
    expect(dial).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000); // 1 s
    expect(dial).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1000); // the next wait is 2 s — not yet
    expect(dial).toHaveBeenCalledTimes(3);
    sup.kick();                              // app resumed / network back
    await vi.advanceTimersByTimeAsync(0);
    expect(dial).toHaveBeenCalledTimes(4);
    sup.stop();
  });

  it("goes online over the route that worked, caches host.info, refreshes it on host.changed", async () => {
    const link = new FakeLink();
    const { sup } = supervisor(online(link, "relay"));
    await sup.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(sup.snapshot().status).toEqual({ state: "online", route: "relay" });
    expect(link.keepalive).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(sup.snapshot().hostInfo?.hostName).toBe("Mac");
    link.emit("host.changed");
    await new Promise((r) => setTimeout(r, 0));
    expect(link.infoCalls).toBe(2);
    expect(await sup.whenOnline()).toBe(link);
    sup.stop();
  });

  it("redials soon after the link drops", async () => {
    vi.useFakeTimers();
    const links: FakeLink[] = [];
    const dial = vi.fn(async () => { const l = new FakeLink(); links.push(l); return online(l)(); });
    const { sup } = supervisor(dial);
    await sup.start();
    await vi.advanceTimersByTimeAsync(0);
    links[0].close();
    expect(sup.snapshot().status.state).toBe("offline");
    await vi.advanceTimersByTimeAsync(1000);
    expect(dial).toHaveBeenCalledTimes(2);
    expect(sup.snapshot().status.state).toBe("online");
    sup.stop();
  });

  it("stops for good when the Mac doesn't know this phone any more", async () => {
    vi.useFakeTimers();
    const dial = vi.fn(async () => { throw new HandshakeFailed("unknown_device", "forgotten"); });
    const { sup, revoke } = supervisor(dial);
    await sup.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sup.snapshot().status.state).toBe("revoked");
    expect(sup.snapshot().pairing?.revokedAt).toBeTruthy();
    expect(revoke).toHaveBeenCalledTimes(1);
    sup.kick();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(dial).toHaveBeenCalledTimes(1);
    await expect(sup.whenOnline()).rejects.toThrow(MAC_REMOVED);
  });

  it("does the same when the Mac says it removed this phone", async () => {
    vi.useFakeTimers();
    const link = new FakeLink();
    const dial = vi.fn(online(link));
    const { sup, revoke } = supervisor(dial);
    await sup.start();
    await vi.advanceTimersByTimeAsync(0);
    link.emit("revoked");
    await vi.advanceTimersByTimeAsync(0);
    expect(sup.snapshot().status.state).toBe("revoked");
    expect(link.isOpen).toBe(false);
    expect(revoke).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(dial).toHaveBeenCalledTimes(1);
  });

  it("doesn't dial a removed or missing pairing", async () => {
    const dial = vi.fn(async () => { throw new Error("no"); });
    const a = supervisor(dial, pairing("2026-01-01"));
    await a.sup.start();
    expect(a.sup.snapshot().status.state).toBe("revoked");
    const b = supervisor(dial, null);
    await b.sup.start();
    expect(b.sup.snapshot().status.state).toBe("unpaired");
    await expect(b.sup.whenOnline()).rejects.toThrow(/isn't paired/);
    expect(dial).not.toHaveBeenCalled();
  });

  it("whenOnline waits for the Mac, then gives up with a friendly error", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const link = new FakeLink();
    const dial = vi.fn(() => new Promise<any>((res) => { release = () => res(online(link)()); }));
    const { sup } = supervisor(dial);
    await sup.start();
    const waiting = sup.whenOnline(5_000);
    await vi.advanceTimersByTimeAsync(1_000);
    release();
    await expect(waiting).resolves.toBe(link);

    link.close();
    dial.mockImplementation(async () => { throw new Error("down"); });
    const late = sup.whenOnline(3_000).catch((e) => e);
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await late).message).toBe(MAC_NOT_REACHABLE);
    sup.stop();
  });

  it("keeps asking for host.info until the computer answers it (it may still be starting)", async () => {
    vi.useFakeTimers();
    const link = new FakeLink();
    link.infoFailures = 2;
    const { sup } = supervisor(online(link));
    await sup.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sup.snapshot().status.state).toBe("online");
    expect(sup.snapshot().hostInfo).toBeNull();
    await vi.advanceTimersByTimeAsync(INFO_RETRY_MS[0]);
    expect(sup.snapshot().hostInfo).toBeNull();
    await vi.advanceTimersByTimeAsync(INFO_RETRY_MS[1]);
    expect(sup.snapshot().hostInfo?.hostName).toBe("Mac");
    expect(link.infoCalls).toBe(3);
    sup.stop();
  });

  it("forgets the last link's host.info on a new link, and marks speech not ready when told", async () => {
    vi.useFakeTimers();
    const links: FakeLink[] = [];
    const dial = vi.fn(async () => { const l = new FakeLink(); links.push(l); return online(l)(); });
    const { sup } = supervisor(dial);
    await sup.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sup.snapshot().hostInfo?.speech.ready).toBe(true);
    sup.markNotReady("On your Mac: The speech model is still downloading.");
    expect(sup.snapshot().hostInfo?.speech).toMatchObject({ ready: false, error: "On your Mac: The speech model is still downloading." });
    expect(sup.reachability()).toMatchObject({ online: false, reason: "not_ready" });
    await vi.advanceTimersByTimeAsync(5_000); // asks again
    expect(links[0].infoCalls).toBe(2);
    expect(sup.snapshot().hostInfo?.speech.ready).toBe(true);
    expect(sup.reachability()).toEqual({ online: true, reason: null, message: null });

    links[0].infoFailures = 99;
    links[0].close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sup.snapshot().status.state).toBe("online");
    expect(links).toHaveLength(2);
    sup.stop();
  });

  it("probes an open link on kick() and redials at once when it's dead", async () => {
    vi.useFakeTimers();
    const links: FakeLink[] = [];
    const dial = vi.fn(async () => { const l = new FakeLink(); links.push(l); return online(l)(); });
    const { sup } = supervisor(dial);
    await sup.start();
    await vi.advanceTimersByTimeAsync(0);
    sup.kick(); // app resumed: the link answers, nothing changes
    await vi.advanceTimersByTimeAsync(0);
    expect(links[0].probes).toBe(1);
    expect(dial).toHaveBeenCalledTimes(1);
    links[0].probeOk = false; // the network flipped under a link that still looks open
    sup.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(dial).toHaveBeenCalledTimes(2); // no backoff wait
    expect(sup.snapshot().status.state).toBe("online");
    sup.stop();
  });

  it("says why it's offline, and doesn't dial without a network", async () => {
    vi.useFakeTimers();
    let up = false;
    const dial = vi.fn(async () => { throw new DialFailed("computer_offline"); });
    const sup = new ConnectionSupervisor({ load: async () => pairing(), dial, revoke: async () => {}, random: () => 1, networkUp: () => up });
    await sup.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(dial).not.toHaveBeenCalled();
    expect(sup.snapshot().status).toMatchObject({ state: "offline", reason: "no_internet" });
    up = true;
    sup.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(sup.snapshot().status).toMatchObject({ state: "offline", reason: "computer_offline", error: DIAL_MESSAGES.computer_offline });
    expect(sup.reachability()).toMatchObject({ online: false, reason: "computer_offline" });
    sup.stop();
  });

  it("redials sooner while audio is waiting", () => {
    expect(backoffDelay(10, () => 1, BACKOFF_URGENT_CAP_MS)).toBe(BACKOFF_URGENT_CAP_MS);
    expect(BACKOFF_URGENT_CAP_MS).toBeLessThanOrEqual(15_000);
  });

  it("uses a shorter relay handshake once a link has worked", async () => {
    vi.useFakeTimers();
    const links: FakeLink[] = [];
    const seen: boolean[] = [];
    const dial = vi.fn(async (_p: Pairing, o?: { fast: boolean }) => { seen.push(!!o?.fast); const l = new FakeLink(); links.push(l); return online(l)(); });
    const { sup } = supervisor(dial);
    await sup.start();
    await vi.advanceTimersByTimeAsync(0);
    links[0].close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen).toEqual([false, true]);
    sup.stop();
  });
});

