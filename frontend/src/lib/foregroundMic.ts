import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

/** Android: the system took the mic from us ("interrupted", e.g. a phone call), gave it back
 *  ("resumed"), or the audio route changed ("routeChanged", e.g. a headset unplugged). */
export type MicInterruption = "interrupted" | "resumed" | "routeChanged";

interface ForegroundMicPlugin {
  start(): Promise<void>;
  stop(): Promise<void>;
  routeToBuiltinMic(): Promise<void>;
  addListener(event: "micInterruption", cb: (e: { state: MicInterruption }) => void): Promise<PluginListenerHandle>;
}

const Plugin = registerPlugin<ForegroundMicPlugin>("ForegroundMic");

const isAndroid = () => Capacitor.getPlatform() === "android";

/** Keep the mic alive with the screen off (Android foreground service). No-op on web/iOS. */
export const ForegroundMic = {
  /** Null when it started (or there's nothing to start); otherwise why it couldn't — recording still
   *  works while Sutra is on screen, but may stop when the screen goes off. */
  async start(): Promise<string | null> {
    if (!isAndroid()) return null;
    try { await Plugin.start(); return null; }
    catch (e) {
      const why = String((e as Error)?.message ?? e);
      // An app build without the plugin (a browser) has nothing to start.
      if (/not implemented|unimplemented/i.test(why)) return null;
      return `Couldn't keep recording in the background (${why.slice(0, 120)}). Keep Sutra open on screen while you record.`;
    }
  },
  async stop(): Promise<void> {
    if (isAndroid()) {
      try { await Plugin.stop(); } catch { /* ignore */ }
    }
  },
  /** Android: pin capture to the built-in mic so Chromium doesn't pick a Bluetooth HFP/SCO
   *  comms device (paired watch/carkit) that can't bind -> getUserMedia NotReadableError. */
  async routeToBuiltinMic(): Promise<void> {
    if (isAndroid()) {
      try { await Plugin.routeToBuiltinMic(); } catch { /* ignore */ }
    }
  },
  /** Android: hear about the mic being taken away and given back. Returns a remover. */
  onInterruption(cb: (state: MicInterruption) => void): () => void {
    if (!isAndroid()) return () => {};
    let handle: PluginListenerHandle | null = null;
    let removed = false;
    Plugin.addListener("micInterruption", (e) => cb(e.state)).then(
      (h) => { if (removed) void h.remove(); else handle = h; },
      () => { /* an older app build without the event */ },
    );
    return () => { removed = true; void handle?.remove(); };
  },
};
