// The running app's pending-audio spool (electron/audioSpool.ts): its key (sealed with the OS keychain,
// like the recordings store), the 14-day sweep, and IPC for the renderer (sutra:spool:*). Only this
// process reads or writes the files.
import { app, ipcMain, safeStorage } from "electron";
import { join } from "node:path";
import { AudioSpoolStore } from "./audioSpool";
import { loadKey } from "./recordingMedia";
import { PENDING_AUDIO_RETENTION_MS, type SpoolEntryInput } from "../src/shared/pendingAudio";

let store: AudioSpoolStore | null = null;
export function audioSpool(): AudioSpoolStore {
  if (!store) {
    const root = join(app.getPath("userData"), "pending-audio");
    const key = loadKey(root, {
      get available() { return safeStorage.isEncryptionAvailable(); },
      seal: (b) => safeStorage.encryptString(b.toString("base64")).toString("base64"),
      open: (s) => Buffer.from(safeStorage.decryptString(Buffer.from(s, "base64")), "base64"),
    });
    store = new AudioSpoolStore(root, key);
  }
  return store;
}

const u8 = (v: unknown) => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(0));

export function registerAudioSpoolIpc(): void {
  ipcMain.handle("sutra:spool:begin", (_e, sid: number, kind: string) => audioSpool().begin(sid, kind));
  ipcMain.handle("sutra:spool:partial", (_e, sid: number, w: number, part: number, startMs: number, rate: number, pcm: Uint8Array) =>
    void audioSpool().partial(sid, w, part, startMs, rate, u8(pcm)));
  ipcMain.handle("sutra:spool:commit", (_e, sid: number, w: number, entries: SpoolEntryInput[]) =>
    audioSpool().commit(sid, w, (Array.isArray(entries) ? entries : []).map((x) => ({ ...x, bytes: u8(x?.bytes) }))));
  ipcMain.handle("sutra:spool:update", (_e, id: string, patch: Record<string, unknown>) => void audioSpool().update(id, patch ?? {}));
  ipcMain.handle("sutra:spool:remove", (_e, ids: string[]) => audioSpool().remove(ids));
  ipcMain.handle("sutra:spool:stopped", (_e, sid: number) => audioSpool().markStopped(sid));
  ipcMain.handle("sutra:spool:dropSession", (_e, sid: number) => audioSpool().dropSession(sid));
  ipcMain.handle("sutra:spool:list", (_e, sid?: number) => audioSpool().list(sid ?? undefined));
  ipcMain.handle("sutra:spool:read", (_e, id: string) => {
    const r = audioSpool().read(id);
    return r ? { meta: r.meta, bytes: new Uint8Array(r.bytes) } : null;
  });
  ipcMain.handle("sutra:spool:readPartials", (_e, sid: number, w: number) => audioSpool().readPartials(sid, w));
  // Audio nobody managed to transcribe in two weeks goes; checked at launch and twice a day.
  const sweep = () => { try { audioSpool().sweep(PENDING_AUDIO_RETENTION_MS); } catch (e) { console.warn("[sutra] pending-audio sweep failed", e); } };
  sweep();
  setInterval(sweep, 12 * 3600 * 1000).unref?.();
}
