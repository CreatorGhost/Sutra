// How long one speech job may take before the speech process is presumed hung, killed and respawned
// (the renderer then retries the window). PURE — tested in __tests__/timeouts.test.ts.
//
// Scaled to the audio: on a slow CPU a large model can run several times slower than real time, so the
// allowance is generous; a cold start (the model isn't loaded in the process yet) adds minutes, since
// loading a 1–2 GB model from a slow disk is the slowest step of all.

/** Fixed overhead per job. */
export const BASE_ALLOWANCE_MS = 60_000;
/** Processing time allowed per second of audio (6× slower than real time). */
export const REALTIME_FACTOR = 6;
/** Extra for loading the models into a fresh process. */
export const COLD_START_MS = 4 * 60_000;
/** Warming (loading only) never needs more than the cold allowance plus the base. */
export const WARM_TIMEOUT_MS = COLD_START_MS + BASE_ALLOWANCE_MS;

/** Seconds of audio in a WAV (from its header), or an estimate from the size for anything else. */
export function wavSeconds(wav: ArrayBuffer): number {
  const b = new Uint8Array(wav);
  if (b.byteLength >= 44 && String.fromCharCode(b[0], b[1], b[2], b[3]) === "RIFF") {
    const byteRate = new DataView(wav).getUint32(28, true);
    if (byteRate > 0) return Math.max(0, b.byteLength - 44) / byteRate;
  }
  return b.byteLength / 32000; // 16 kHz mono 16-bit
}

export function jobTimeoutMs(audioSeconds: number, cold: boolean): number {
  const secs = Number.isFinite(audioSeconds) && audioSeconds > 0 ? audioSeconds : 0;
  return Math.round(BASE_ALLOWANCE_MS + secs * 1000 * REALTIME_FACTOR + (cold ? COLD_START_MS : 0));
}
