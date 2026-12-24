// The paired-Mac provider over a REAL secure link to a fake Mac: audio goes up in chunks, every text job
// maps to ai.call with the phone's engine pick, and ingest treats it like the desktop's local speech.
import { describe, it, expect, vi, beforeAll } from "vitest";
import Database from "better-sqlite3";
import { adapt } from "../../storage/desktopAdapter";
import { runMigrations } from "../../storage/migrate";
import { fromB64u, generateIdentity } from "../../shared/pairing/crypto";
import { acceptPhone, connectPhone, type SecureLink } from "../../shared/pairing/link";
import { BLOB_CHUNK_BYTES } from "../../shared/pairing/protocol";
import { hostFixture, socketPair } from "../../pairing/__tests__/fixtures";
import { PairedMacProvider, preuploadAudio } from "../pairedMacProvider";

const raw = new Database(":memory:");
runMigrations({
  exec: (sql) => raw.exec(sql),
  getUserVersion: () => Number(raw.pragma("user_version", { simple: true })),
  setUserVersion: (v) => raw.exec(`PRAGMA user_version=${v};`),
  columns: (t) => (raw.prepare(`PRAGMA table_info(${t})`).all() as any[]).map((r) => String(r.name)),
});
const store = adapt(raw as any);
vi.mock("../../local/db", () => ({ q: (s: string, p?: any[]) => store.q(s, p), run: (s: string, p?: any[]) => store.run(s, p), exec: (s: string) => store.exec(s), batch: (list: any[]) => store.batch(list), persist: async () => {} }));

type Call = { m: string; p: any };
const calls: Call[] = [];
let answer: (m: string, p: any) => unknown = () => null;

async function pairedLink(): Promise<SecureLink> {
  const { auth, identity: mac } = await hostFixture();
  const [phoneSock, hostSock] = socketPair();
  const host = acceptPhone(hostSock, auth);
  const phone = await connectPhone(phoneSock, { hostId: auth.hostId, hostKey: mac.publicKey, identity: await generateIdentity(), pairing: { code: "ABCDEFGHJKMN", deviceName: "Pixel", platform: "android" } });
  (await host).link.onRequest(async (m, p) => { calls.push({ m, p }); return answer(m, p); });
  return phone.link;
}

let link: SecureLink;
const provider = (engine: any = null, model: string | null = null) => new PairedMacProvider(() => ({ whenOnline: async () => link }), { engine, model });
beforeAll(async () => { link = await pairedLink(); });

describe("PairedMacProvider", () => {
  it("uploads audio in ordered chunks, then asks the Mac to transcribe it", async () => {
    calls.length = 0;
    const audio = new Uint8Array(BLOB_CHUNK_BYTES * 2 + 10).map((_, i) => i % 251);
    answer = (m) => (m === "blob.put" ? { received: 1 } : { text: "hi", duration: 3, segments: [], translated: false });
    const r = await provider().transcribeDiarize(new Blob([audio], { type: "audio/ogg;codecs=opus" }), "window-0.ogg", { language: "hinglish", voiceprints: true });
    expect(r).toEqual({ text: "hi", duration: 3, segments: [], translated: false });
    const puts = calls.filter((c) => c.m === "blob.put").map((c) => c.p);
    expect(puts.map((p) => [p.seq, p.last])).toEqual([[0, false], [1, false], [2, true]]);
    expect(new Set(puts.map((p) => p.id)).size).toBe(1);
    const joined = Buffer.concat(puts.map((p) => fromB64u(p.data)));
    expect(joined.equals(Buffer.from(audio))).toBe(true);
    const stt = calls.find((c) => c.m === "stt.transcribe")!.p;
    expect(stt).toMatchObject({ blobId: puts[0].id, mime: "audio/ogg;codecs=opus", filename: "window-0.ogg", opts: { language: "hinglish", voiceprints: true } });
    expect(calls.at(-1)!.m).toBe("stt.transcribe");
  });

  it("sends an empty recording as one final chunk", async () => {
    calls.length = 0;
    answer = (m) => (m === "blob.put" ? { received: 0 } : { text: "", duration: 0, segments: [] });
    await provider().transcribeDiarize(new Blob([], { type: "audio/webm" }), "w.webm");
    expect(calls.filter((c) => c.m === "blob.put").map((c) => [c.p.seq, c.p.last, c.p.data])).toEqual([[0, true, ""]]);
  });

  it("maps every text job to ai.call with the phone's engine pick", async () => {
    calls.length = 0;
    answer = (_m, p) => (p.fn === "translate" || p.fn === "refine" ? p.args[0].map((t: string) => t.toUpperCase()) : p.fn === "rerank" ? [0.5] : { ok: p.fn });
    const p = provider("codex", "gpt-5");
    expect(await p.extract({ s: 1 }, "sys", "user")).toEqual({ ok: "extract" });
    expect(await p.chat({ s: 2 }, "sys2", "q")).toEqual({ ok: "chat" });
    expect(await p.translate(["namaste"])).toEqual(["NAMASTE"]);
    expect(await p.refine(["a"], { mode: "english" })).toEqual(["A"]);
    expect(await p.rerank("q", ["d"])).toEqual([0.5]);
    expect(calls.map((c) => [c.p.fn, c.p.engine, c.p.model])).toEqual([
      ["extract", "codex", "gpt-5"], ["chat", "codex", "gpt-5"], ["translate", "codex", "gpt-5"], ["refine", "codex", "gpt-5"], ["rerank", "codex", "gpt-5"],
    ]);
    expect(calls[0].p.args).toEqual([{ s: 1 }, "sys", "user"]);
    expect(calls[3].p.args).toEqual([["a"], { mode: "english" }]);
    // No engine picked on the phone = the Mac's own choice.
    calls.length = 0;
    await provider().chat({}, "s", "u");
    expect(calls[0].p).toMatchObject({ engine: null, model: null });
    // A project question names the project and meeting — never folder paths (the Mac finds its own).
    calls.length = 0;
    await provider().chat({}, "s", "u", { projectId: 3, projectName: "Acme", folders: ["/phone/never"], meetingUid: "u1" });
    expect(calls[0].p.args).toEqual([{}, "s", "u", { projectName: "Acme", meetingUid: "u1" }]);
    calls.length = 0;
    await provider().chat({}, "s", "u", { projectId: null, projectName: "", folders: [] });
    expect(calls[0].p.args).toEqual([{}, "s", "u"]);
  });

  it("can't embed (search falls back to keywords) and says so when the Mac is away", async () => {
    const p = provider();
    expect(p.canEmbed).toBe(false);
    expect(p.sttId).toBe("local");
    await expect(p.embed()).rejects.toThrow(/Embeddings/);
    const away = new PairedMacProvider(() => ({ whenOnline: async () => { throw new Error("Your Mac isn't reachable right now."); } }), { engine: null, model: null });
    await expect(away.chat({}, "s", "u")).rejects.toThrow(/isn't reachable/);
    await expect(away.transcribeDiarize(new Blob([new Uint8Array(4)]), "w.ogg")).rejects.toThrow(/isn't reachable/);
  });
});

describe("retrying a window without redoing work", () => {
  /** A link whose answers the test scripts, recording every request. */
  function scripted(answer: (m: string, p: any) => unknown) {
    const seen: Call[] = [];
    const l = { isOpen: true, request: async (m: string, p: any) => { seen.push({ m, p }); return answer(m, p); } } as unknown as SecureLink;
    return { l, seen, provider: new PairedMacProvider(() => ({ whenOnline: async () => l }), { engine: null, model: null }) };
  }
  const bytes = (n: number) => new Blob([new Uint8Array(64).fill(n)], { type: "audio/ogg" });

  it("names the upload and the job after the audio, and asks for the result before sending it again", async () => {
    let slow = true;
    const s = scripted((m) => {
      if (m === "blob.put") return { received: 1 };
      if (m === "stt.transcribe") { if (slow) throw new Error("Your Mac took too long to answer."); return { text: "late" }; }
      if (m === "stt.result") return { state: "done", result: { text: "done meanwhile" } };
    });
    await expect(s.provider.transcribeDiarize(bytes(1), "w.ogg")).rejects.toThrow(/too long/);
    const first = s.seen.find((c) => c.m === "stt.transcribe")!.p;
    expect(first.jobId).toBe(first.blobId);
    expect(s.seen.find((c) => c.m === "blob.put")!.p.id).toBe(first.jobId);
    s.seen.length = 0;
    slow = false;
    expect(await s.provider.transcribeDiarize(bytes(1), "w.ogg")).toEqual({ text: "done meanwhile" });
    expect(s.seen.map((c) => c.m)).toEqual(["stt.result"]); // no upload, no second transcription
  });

  it("waits on a job still running instead of uploading it again; an older Mac just gets the upload", async () => {
    const s = scripted((m) => {
      if (m === "blob.put") return { received: 1 };
      if (m === "stt.transcribe") throw new Error("Lost the connection to your Mac.");
    });
    (s.l as any).isOpen = false;
    await expect(s.provider.transcribeDiarize(bytes(2), "w.ogg")).rejects.toThrow(/Lost/);
    const running = scripted((m) => (m === "stt.result" ? { state: "running" } : m === "stt.transcribe" ? { text: "joined" } : { received: 1 }));
    expect(await running.provider.transcribeDiarize(bytes(2), "w.ogg")).toEqual({ text: "joined" });
    expect(running.seen.map((c) => c.m)).toEqual(["stt.result", "stt.transcribe"]);

    const dropped = scripted((m) => { if (m === "blob.put") return { received: 1 }; throw new Error("Lost the connection to your Mac."); });
    (dropped.l as any).isOpen = false;
    await expect(dropped.provider.transcribeDiarize(bytes(3), "w.ogg")).rejects.toThrow();
    const old = scripted((m) => { if (m === "stt.result") throw new Error("Unknown request."); return m === "blob.put" ? { received: 1 } : { text: "old mac" }; });
    expect(await old.provider.transcribeDiarize(bytes(3), "w.ogg")).toEqual({ text: "old mac" });
    expect(old.seen.map((c) => c.m)).toEqual(["stt.result", "blob.put", "stt.transcribe"]);
  });

  it("sends the audio once more when the Mac lost it", async () => {
    let lost = true;
    const s = scripted((m) => {
      if (m === "blob.put") return { received: 1 };
      if (lost) { lost = false; throw new Error("That recording didn't finish uploading to your Mac. Send it again."); }
      return { text: "ok" };
    });
    expect(await s.provider.transcribeDiarize(bytes(4), "w.ogg")).toEqual({ text: "ok" });
    expect(s.seen.map((c) => c.m)).toEqual(["blob.put", "stt.transcribe", "blob.put", "stt.transcribe"]);
  });

  it("doesn't upload a window twice when it went up ahead of its turn", async () => {
    const s = scripted((m) => (m === "blob.put" ? { received: 1 } : { text: "fast" }));
    await preuploadAudio(s.l, bytes(5));
    expect(await s.provider.transcribeDiarize(bytes(5), "w.ogg")).toEqual({ text: "fast" });
    expect(s.seen.map((c) => c.m)).toEqual(["blob.put", "stt.transcribe"]);
  });
});

describe("ingest through the Mac", () => {
  let repo: typeof import("../../local/repo");
  let ingest: typeof import("../../local/ingest");
  beforeAll(async () => { repo = await import("../../local/repo"); ingest = await import("../../local/ingest"); });

  it("asks for voiceprints and keeps the spoken language per window (translation runs once after the meeting)", async () => {
    await repo.putSettings({ transcript_lang: "english" });
    const s = await repo.createSession("mic", "ambient", null);
    calls.length = 0;
    const vp = new Array(16).fill(0).map((_, i) => (i === 2 ? 1 : 0));
    answer = (m, p) => m === "blob.put" ? { received: 1 }
      : m === "stt.transcribe" ? { text: "", duration: 4, translated: false, segments: [{ speaker: "0", start: 0, end: 2, text: "kal milte hain", embedding: vp }] }
      : p.args[0].map(() => "see you tomorrow");
    const r = await ingest.ingestWindow(s.id, new Blob([new Uint8Array(8)], { type: "audio/ogg" }), 0, provider(), "window-0.ogg", Date.now());
    expect(calls.find((c) => c.m === "stt.transcribe")!.p.opts).toMatchObject({ voiceprints: true, language: "english" });
    expect(calls.some((c) => c.m === "ai.call" && c.p.fn === "translate")).toBe(false);
    expect(r.turns.map((t: any) => t.text)).toEqual(["kal milte hain"]);
    expect((await repo.turnsForClustering(s.id)).map((x: any) => x.vec?.length)).toEqual([16]);
  });
});
