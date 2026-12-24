// CloudProvider retries: network errors, 429 and 5xx get two more tries with jittered backoff (or the
// server's Retry-After); 400/401/402/403 and `"retryable": false` never do; a timeout isn't retried.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CloudProvider, ProxyError, proxyErrorMessage, retryAfterMs, type RetryPolicy } from "../cloudProvider";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

let replies: (Response | Error)[] = [];
const fetchMock = vi.fn(async () => {
  const r = replies.shift();
  if (!r) throw new Error("no more replies");
  if (r instanceof Error) throw r;
  return r;
});
const sleeps: number[] = [];
const policy: RetryPolicy = { retries: 2, baseMs: 100, maxWaitMs: 5000, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5 };

beforeEach(() => { replies = []; sleeps.length = 0; fetchMock.mockClear(); vi.stubGlobal("fetch", fetchMock); });
afterEach(() => vi.unstubAllGlobals());

const extract = () => new CloudProvider("http://proxy", policy).extract({}, "s", "u");

describe("CloudProvider retries", () => {
  it("retries a network error and a 503, with backoff, then succeeds", async () => {
    replies = [new TypeError("Failed to fetch"), json(503, { detail: "busy" }), json(200, { ok: 1 })];
    expect(await extract()).toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([100, 200]); // base × 2^attempt × (0.5 + random)
  });

  it("honours Retry-After on a 429", async () => {
    replies = [json(429, { detail: { code: "rate_limited" } }, { "Retry-After": "2" }), json(200, { ok: 2 })];
    expect(await extract()).toEqual({ ok: 2 });
    expect(sleeps).toEqual([2000]);
  });

  it("gives up after two retries and reports the last error", async () => {
    replies = [json(500, {}), json(502, {}), json(500, { detail: "still down" })];
    await expect(extract()).rejects.toMatchObject({ status: 500, path: "/extract" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("never retries 400/403, nor a body that says it isn't retryable", async () => {
    replies = [json(400, { detail: "bad" })];
    await expect(extract()).rejects.toMatchObject({ status: 400 });
    replies = [json(403, { detail: "no" })];
    await expect(extract()).rejects.toMatchObject({ status: 403 });
    replies = [json(503, { code: "model_unavailable", retryable: false })];
    await expect(extract()).rejects.toMatchObject({ status: 503, code: "model_unavailable" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([]);
  });

  it("retries a status it wouldn't by default when the body says retryable", async () => {
    replies = [json(409, { detail: { code: "busy", retryable: true } }), json(200, { ok: 3 })];
    expect(await extract()).toEqual({ ok: 3 });
  });

  it("keeps the 402 quota handling (no retry)", async () => {
    replies = [json(402, { detail: { code: "quota_exceeded", resets_at: "2026-12-31T00:00:00Z" } })];
    await expect(extract()).rejects.toThrow(/Monthly limit reached/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("doesn't retry a timeout (it already waited the full time)", async () => {
    replies = [Object.assign(new Error("aborted"), { name: "AbortError" })];
    await expect(extract()).rejects.toThrow(/timed out/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("doesn't wait out a very long Retry-After", async () => {
    replies = [json(429, {}, { "Retry-After": "120" })];
    await expect(extract()).rejects.toMatchObject({ status: 429 });
    expect(sleeps).toEqual([]);
  });

  it("reads Retry-After as seconds or an HTTP date", () => {
    expect(retryAfterMs("3")).toBe(3000);
    expect(retryAfterMs("Thu, 01 Jan 2026 00:00:10 GMT", Date.parse("Thu, 01 Jan 2026 00:00:00 GMT"))).toBe(10000);
    expect(retryAfterMs("soon")).toBeNull();
    expect(retryAfterMs(null)).toBeNull();
  });
});

describe("CloudProvider error messages", () => {
  const transcribe = () => new CloudProvider("http://proxy", policy).transcribeDiarize(new Blob(["x"]), "w.wav");

  it("turns the proxy's codes into plain words (never the raw body)", async () => {
    replies = [json(504, { code: "stt_timeout", retryable: false, message: "vendor X timed out" })];
    const e = await transcribe().catch((x) => x);
    expect(e).toBeInstanceOf(ProxyError);
    expect(e.message).toBe("Transcribing this part took too long.");
    expect(e.message).not.toMatch(/vendor|proxy|504/);
    expect(e).toMatchObject({ status: 504, code: "stt_timeout", path: "/transcribe" });
  });

  it("reads the code under `detail` too", async () => {
    replies = [json(413, { detail: { code: "request_too_large", retryable: false, message: "too big" } })];
    await expect(extract()).rejects.toThrow("This is too long to send to the AI in one go.");
  });

  it("treats audio that's too short as an empty transcript, not an error", async () => {
    replies = [json(400, { code: "audio_too_short", retryable: false, message: "short" })];
    expect(await transcribe()).toEqual({ text: "", duration: 0, segments: [] });
  });

  it("keeps a partial transcript's text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    replies = [json(200, { text: "hi", duration: 30, segments: [{ speaker: "0", start: 0, end: 1, text: "hi" }], partial: true, failed_windows: [{ start: 10, end: 20 }] })];
    const r: any = await transcribe();
    expect(r.text).toBe("hi");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("maps statuses without a code by endpoint", () => {
    expect(proxyErrorMessage(502, "", "/transcribe")).toMatch(/transcription service had a problem/);
    expect(proxyErrorMessage(502, "", "/extract")).toMatch(/AI service had a problem/);
    expect(proxyErrorMessage(429, "", "/chat")).toMatch(/Too many requests/);
    expect(proxyErrorMessage(413, "", "/transcribe")).toBe("This part of the recording is too large to send.");
    expect(proxyErrorMessage(503, "upstream_unavailable", "/chat")).toBe("The AI service isn't available right now.");
  });

  it("says plainly when the service can't be reached", async () => {
    replies = [new TypeError("Failed to fetch"), new TypeError("Failed to fetch"), new TypeError("Failed to fetch")];
    await expect(extract()).rejects.toThrow("Can't reach the Sutra service. Check your connection.");
  });
});
