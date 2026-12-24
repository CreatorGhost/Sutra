import { describe, expect, it } from "vitest";
import { pcm16ToWav } from "../../../src/capture/wav";
import { BASE_ALLOWANCE_MS, COLD_START_MS, jobTimeoutMs, wavSeconds } from "../timeouts";

describe("speech job watchdog", () => {
  it("reads the audio length from the WAV header (any rate / channel count)", () => {
    expect(wavSeconds(pcm16ToWav(new Int16Array(16000 * 3), 16000, 1))).toBeCloseTo(3);
    expect(wavSeconds(pcm16ToWav(new Int16Array(48000 * 2 * 2), 48000, 2))).toBeCloseTo(2);
    expect(wavSeconds(new ArrayBuffer(32000))).toBeCloseTo(1); // not a WAV: estimated
  });
  it("scales with the audio and adds a generous allowance for a cold model load", () => {
    const warm45 = jobTimeoutMs(45, false);
    expect(warm45).toBeGreaterThan(45_000 * 4);
    expect(jobTimeoutMs(45, true) - warm45).toBe(COLD_START_MS);
    expect(jobTimeoutMs(0, false)).toBe(BASE_ALLOWANCE_MS);
    expect(jobTimeoutMs(NaN, false)).toBe(BASE_ALLOWANCE_MS);
  });
});
