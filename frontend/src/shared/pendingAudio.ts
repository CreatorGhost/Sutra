// Types shared by the pending-audio spool (electron/audioSpool.ts, main process) and the renderer that
// feeds it (src/capture/uploader.ts, src/capture/pendingAudio.ts). Audio waiting to be transcribed is
// kept encrypted on this computer and deleted once its transcript is stored.

/** 0 = your mic, 1 = the call, null = both in one file / a mic-only recording. */
export type SpoolChannel = 0 | 1 | null;

/** What a spooled window part carries so it can be transcribed later without the recorder that made it. */
export interface SpoolEntryInfo {
  channel: SpoolChannel;
  /** A stereo WAV the speech engine splits itself (the "stereo" channel mode). */
  multichannel?: boolean;
  /** Wall-clock time the window's audio started. */
  startMs: number;
  filename: string;
  mime: string;
  sampleRate: number | null;
  durationMs: number;
}

export interface SpoolEntryInput extends SpoolEntryInfo { bytes: Uint8Array }

export interface SpoolEntryMeta extends SpoolEntryInfo {
  id: string;
  sessionId: number;
  windowIndex: number;
  createdAt: number;
  attempts: number;
  lastError: string | null;
  failed: boolean;
}

export interface SpoolSessionInfo {
  sessionId: number;
  kind: "meeting" | "mic";
  createdAt: number;
  /** Stopped on purpose; false = cut short (crash, kill, power loss) — the notes were never written. */
  stopped: boolean;
}

export interface SpoolListing {
  sessions: SpoolSessionInfo[];
  entries: SpoolEntryMeta[];
  /** Windows still being recorded when the app died: only their ~10 s partials exist. */
  orphans: { sessionId: number; windowIndex: number }[];
}

export interface SpoolPartials { startMs: number; sampleRate: number; pcm: Uint8Array }

/** Pending audio is deleted after this long even if it never got transcribed. */
export const PENDING_AUDIO_RETENTION_MS = 14 * 24 * 3600 * 1000;

const ID = /^(\d{1,12})-(\d{1,7})-([01x])$/;

export function spoolId(sessionId: number, windowIndex: number, channel: SpoolChannel): string {
  return `${sessionId}-${windowIndex}-${channel == null ? "x" : channel}`;
}

export function parseSpoolId(id: unknown): { sessionId: number; windowIndex: number; channel: SpoolChannel } | null {
  const m = typeof id === "string" ? ID.exec(id) : null;
  if (!m) return null;
  const sessionId = Number(m[1]);
  if (!(sessionId > 0)) return null;
  return { sessionId, windowIndex: Number(m[2]), channel: m[3] === "x" ? null : (Number(m[3]) as 0 | 1) };
}
