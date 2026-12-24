// Everything through the paired Mac. Audio windows go up in chunks and the Mac transcribes them with
// its own local speech engine (so this behaves like LocalSpeechProvider in ingest: voiceprints, and a
// translate pass when the model kept the spoken language). Every text job runs on the AI engine
// chosen on the Mac — or the one picked on the phone (paired_ai_engine / paired_ai_model).
//
// A window's upload and its transcription job are named after its audio (a hash), so a retry of the
// same window replaces its own half-upload on the Mac instead of taking another slot, and a Mac that is
// still working on (or just finished) that job answers from it instead of transcribing twice. After a
// lost link the phone first asks for the result (stt.result) before uploading again. Older Macs ignore
// the job id and don't know stt.result; then it's simply upload-and-transcribe as before.
import type { AskScope, Provider, RefineOpts, TranscribeOpts, Transcription } from "./provider";
import type { AgentId } from "../shared/agentProtocol";
import { b64u, randomBytes } from "../shared/pairing/crypto";
import type { SecureLink } from "../shared/pairing/link";
import { BLOB_CHUNK_BYTES, MAX_BLOB_BYTES, type AiFn, type SttJobState } from "../shared/pairing/protocol";

/** Where the link comes from (the connection supervisor; a fake in tests). */
export interface LinkSource { whenOnline(timeoutMs?: number): Promise<SecureLink> }

const WAIT_FOR_MAC_MS = 20_000;
const CHUNK_TIMEOUT_MS = 30_000;
// Generous: the Mac may be loading its speech model, waiting its turn, or its AI engine may be thinking
// for a while. A little over the Mac's own 10-minute limit, so the Mac gives up first and says why.
const STT_TIMEOUT_MS = 10.5 * 60_000;
const AI_TIMEOUT_MS = 300_000;
const RESULT_TIMEOUT_MS = 15_000;

/** A short, stable name for these bytes (base64url of the first 16 bytes of their SHA-256). */
export async function contentId(bytes: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return b64u(h.subarray(0, 16));
}

/** Send bytes to the Mac in relay-sized chunks (blob.put); returns the id later requests refer to. */
export async function uploadBlob(link: SecureLink, bytes: Uint8Array, id?: string): Promise<string> {
  const blobId = id ?? b64u(randomBytes(12));
  for (let seq = 0, off = 0; ; seq++) {
    const end = Math.min(off + BLOB_CHUNK_BYTES, bytes.length);
    const last = end >= bytes.length;
    await link.request("blob.put", { id: blobId, seq, last, data: b64u(bytes.subarray(off, end)) }, CHUNK_TIMEOUT_MS);
    off = end;
    if (last) return blobId;
  }
}

/** Audio already on the Mac (or on its way) over a given link, by job id. */
const uploads = new Map<string, { link: SecureLink; done: Promise<void> }>();
/** Jobs sent and not answered (the link dropped, or the phone gave up waiting): ask before re-sending. */
const unanswered = new Set<string>();
const MAX_TRACKED = 16;

function track(id: string, link: SecureLink, done: Promise<void>): void {
  uploads.set(id, { link, done });
  done.catch(() => { if (uploads.get(id)?.done === done) uploads.delete(id); });
  while (uploads.size > MAX_TRACKED) uploads.delete(uploads.keys().next().value!);
}

/** Upload a window's audio now so its transcription can start the moment its turn comes. */
export async function preuploadAudio(link: SecureLink, audio: Blob): Promise<void> {
  const bytes = new Uint8Array(await audio.arrayBuffer());
  if (bytes.length > MAX_BLOB_BYTES) return;
  const id = await contentId(bytes);
  if (uploads.get(id)?.link === link) return;
  const done = uploadBlob(link, bytes, id).then(() => {});
  track(id, link, done);
  await done;
}

const notUploaded = (e: unknown) => /didn't finish uploading/i.test(String((e as Error)?.message ?? e));

export class PairedMacProvider implements Provider {
  readonly id = "mac";
  readonly sttId = "local";
  readonly canEmbed = false;

  constructor(private readonly source: () => LinkSource, private readonly choice: { engine: AgentId | null; model: string | null }) {}

  private link(): Promise<SecureLink> { return this.source().whenOnline(WAIT_FOR_MAC_MS); }

  async transcribeDiarize(audio: Blob, filename: string, opts?: TranscribeOpts): Promise<Transcription & { translated?: boolean }> {
    const bytes = new Uint8Array(await audio.arrayBuffer());
    if (bytes.length > MAX_BLOB_BYTES) throw new Error("This recording is too large to send to your Mac.");
    const link = await this.link();
    const jobId = await contentId(bytes);
    const params = { blobId: jobId, mime: audio.type, filename, opts: opts ? { ...opts } : undefined, jobId };

    // Sent before and never answered: the Mac may have it running or finished — ask before re-sending.
    if (unanswered.has(jobId)) {
      const st = await link.request("stt.result", { jobId }, RESULT_TIMEOUT_MS).catch(() => null) as SttJobState | null;
      if (st?.state === "done") { unanswered.delete(jobId); return st.result as Transcription & { translated?: boolean }; }
      if (st?.state === "running") return this.awaitJob(link, params);
    }

    const pre = uploads.get(jobId);
    if (pre?.link === link) await pre.done.catch(() => { uploads.delete(jobId); });
    if (uploads.get(jobId)?.link !== link) {
      const done = uploadBlob(link, bytes, jobId).then(() => {});
      track(jobId, link, done);
      await done;
    }
    try {
      return await this.awaitJob(link, params);
    } catch (e) {
      // The Mac lost the audio (it restarted, or the upload slot was reused): send it once more.
      if (!notUploaded(e) || !link.isOpen) throw e;
      uploads.delete(jobId);
      await uploadBlob(link, bytes, jobId);
      return this.awaitJob(link, params);
    }
  }

  private async awaitJob(link: SecureLink, params: { blobId: string; mime: string; filename: string; opts?: Record<string, unknown>; jobId: string }) {
    unanswered.add(params.jobId);
    try {
      const r = await link.request("stt.transcribe", params, STT_TIMEOUT_MS);
      unanswered.delete(params.jobId);
      uploads.delete(params.jobId);
      return r as Transcription & { translated?: boolean };
    } catch (e) {
      // The Mac answered (with an error): nothing is running for this job any more.
      if (link.isOpen && !/took too long/i.test(String((e as Error)?.message ?? e))) unanswered.delete(params.jobId);
      throw e;
    }
  }

  private async ai(fn: AiFn, args: unknown[]): Promise<any> {
    const link = await this.link();
    return link.request("ai.call", { fn, args, engine: this.choice.engine, model: this.choice.model }, AI_TIMEOUT_MS);
  }

  extract(jsonSchema: object, system: string, user: string) { return this.ai("extract", [jsonSchema, system, user]); }
  /** A project question names the project and meeting; the Mac finds that project's folders itself
   *  (the phone has no folder paths, and wouldn't be trusted with them). */
  chat(jsonSchema: object, system: string, user: string, scope?: AskScope | null) {
    const hint = scope && (scope.projectName || scope.meetingUid) ? { projectName: scope.projectName ?? null, meetingUid: scope.meetingUid ?? null } : null;
    return this.ai("chat", hint ? [jsonSchema, system, user, hint] : [jsonSchema, system, user]);
  }
  translate(texts: string[]): Promise<string[]> { return texts.length ? this.ai("translate", [texts]) : Promise.resolve([]); }
  refine(texts: string[], opts?: RefineOpts): Promise<string[]> { return texts.length ? this.ai("refine", [texts, opts ?? {}]) : Promise.resolve([]); }
  rerank(query: string, docs: string[]): Promise<number[]> { return this.ai("rerank", [query, docs]); }
  /** The Mac's AI engines can't embed, so search runs on keywords (canEmbed = false). */
  async embed(): Promise<number[][]> { throw new Error("Embeddings aren't available through your Mac."); }
}
