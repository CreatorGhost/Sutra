// Main-process speech service: model downloads, the speech utility process and the transcription queue.
//
// Layout under <userData>/models — on Windows, new downloads go under %LOCALAPPDATA%\Sutra\models instead
// and the old place is still read (see paths.ts). All paths built with path.join — Windows-safe:
//   sherpa/<model id>/          extracted model + manifest.json (the files detectModelFiles found)
//   sherpa/speakers/            VAD + speaker segmentation + speaker embedding (the speaker pack)
//   <ggml file>.bin             whisper.cpp models (same place as before, so existing downloads count)
// Downloads go through Electron's net.fetch (system proxy / certificates) into a staging folder that is
// renamed into place only once complete, so a half-finished model never looks installed.
import { app, net, utilityProcess, type UtilityProcess } from "electron";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { toRomanHinglish } from "../../src/shared/hinglish";
import { detectModelFiles, type ModelFiles, type SherpaFamily } from "../../src/shared/speechAlign";
import {
  SPEAKER_PACK_ID, SPEECH_MODELS, downloadPlan, digestSource, findSpeechModel, speechPlan,
  type LocalTranscription, type SpeechModel, type SpeechProgress, type SpeechStatus, type SpeechTranscribeOpts,
} from "../../src/shared/speechModels";
import { renameRetry, rmRetry } from "../fsRetry";
import { detectHardware } from "../hardware";
import { commonDir, modelRoots, nativeFiles, runtimeMissingMessage } from "./paths";
import type { AsrConfig, TranscribeJob, TranscribeResult, WorkerRequest, WorkerResponse } from "./protocol";
import { WARM_TIMEOUT_MS, jobTimeoutMs, wavSeconds } from "./timeouts";
import { findWhisperCli, transcribeWhisperCpp } from "./whisperCpp";

const roots = () => modelRoots({ platform: process.platform, env: process.env, userData: app.getPath("userData") });
/** Where a new download goes. */
const modelsDir = () => roots().install;
/** The installed copy of a sherpa model (in any location), else where a download would put it. */
const sherpaDir = (id: string) =>
  roots().all.map((d) => join(d, "sherpa", id)).find((d) => existsSync(join(d, "manifest.json"))) ?? join(modelsDir(), "sherpa", id);
const stagingDir = (id: string) => join(modelsDir(), "sherpa", `.${id}.partial`);
const audioTmp = () => roots().tmpAudio;
const ggmlPath = (m: SpeechModel) =>
  roots().all.map((d) => join(d, m.assets[0].file)).find((p) => existsSync(p)) ?? join(modelsDir(), m.assets[0].file);
/** Every place a copy of the model may be (to replace or delete it everywhere). */
const allCopies = (m: SpeechModel) => roots().all.map((d) => (m.engine === "whisper-cpp" ? join(d, m.assets[0].file) : join(d, "sherpa", m.id)));
/** Windows: the speech processes run in the folder above every models location (and userData, so it
 *  exists before the first download), so a model path with non-ASCII characters (the user's name) can be
 *  handed to sherpa-onnx relative and ASCII (paths.ts). Elsewhere null: they start exactly as before. */
const workerCwd = () => (process.platform === "win32" ? commonDir([...roots().all, app.getPath("userData")]) : null);
/** Model files as the speech process should open them (see workerCwd). */
const forWorker = (files: ModelFiles): ModelFiles => nativeFiles(files, workerCwd(), process.platform);
const threads = () => Math.max(2, Math.min(6, cpus().length - 2));

// ---- runtime ----------------------------------------------------------------------------------------

/** Whether sherpa-onnx ships a native build for this OS/arch — checked by resolving the platform
 *  package (no dlopen in the main process; the worker loads it). */
function runtimeStatus(): { ok: boolean; error: string | null } {
  const plat = process.platform === "win32" ? "win" : process.platform;
  try {
    require.resolve(`sherpa-onnx-${plat}-${process.arch}/package.json`);
    return { ok: true, error: null };
  } catch {
    return { ok: false, error: runtimeMissingMessage(process.platform, process.arch) };
  }
}

// ---- utility processes ------------------------------------------------------------------------------

let nextId = 1;
type Request = WorkerRequest extends infer R ? (R extends WorkerRequest ? Omit<R, "id"> : never) : never;

/**
 * One speech utility process, started on first use. Every job has a watchdog: past it the process is
 * presumed hung, killed and its jobs rejected (the renderer retries; the next call starts a fresh
 * process). kill() drops the reference synchronously, so a job sent right after never reaches a dying
 * process.
 */
class SpeechProcess {
  private proc: UtilityProcess | null = null;
  /** Settles when the current (or last) process has exited. */
  private exited: Promise<void> = Promise.resolve();
  private readonly jobs = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** Recognizer keys loaded in the current process (a job for any other pays the cold start). */
  readonly loaded = new Set<string>();

  constructor(private readonly name: string) {}

  get busy(): boolean { return this.jobs.size > 0; }
  get running(): boolean { return this.proc != null; }

  private ensure(): UtilityProcess {
    if (this.proc) return this.proc;
    // speechWorker.cjs is built next to main.cjs (electron.vite.config.ts).
    const cwd = workerCwd();
    const p = utilityProcess.fork(join(__dirname, "speechWorker.cjs"), [], { serviceName: this.name, stdio: "inherit", ...(cwd ? { cwd } : {}) });
    this.exited = new Promise<void>((resolve) => p.once("exit", () => resolve()));
    p.on("message", (m: WorkerResponse) => {
      if (this.proc !== p) return; // a killed process's late answer
      const job = this.jobs.get(m.id);
      if (!job) return;
      this.jobs.delete(m.id);
      clearTimeout(job.timer);
      if (m.ok) job.resolve(m.result);
      else job.reject(new Error(m.error));
    });
    p.on("exit", (code) => {
      if (this.proc !== p) return; // already replaced (we killed it)
      this.proc = null;
      // onnxruntime aborts the process on a corrupt model; surface that instead of hanging the caller.
      this.fail(code === 0 ? "The speech engine stopped." : `The speech engine stopped unexpectedly (code ${code}). If this keeps happening, delete and re-download the model in Settings.`);
    });
    this.proc = p;
    this.loaded.clear();
    return p;
  }

  call<T>(req: Request, timeoutMs: number): Promise<T> {
    const p = this.ensure();
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.jobs.has(id)) return;
        console.warn(`[sutra] ${this.name}: a ${req.type} job ran past ${Math.round(timeoutMs / 1000)} s — restarting the speech engine`);
        this.kill("Transcription took too long, so the speech engine was restarted. It will be tried again.");
      }, timeoutMs);
      this.jobs.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      p.postMessage({ ...req, id });
    });
  }

  /** Stop the process now; its jobs fail with `reason`. Settles once it has exited — its model files are
   *  closed by then (Windows can't delete a file a process still has open) — or after 5 s at most. */
  kill(reason: string): Promise<void> {
    const p = this.proc;
    this.proc = null;
    this.fail(reason);
    try { p?.kill(); } catch { /* already gone */ }
    return Promise.race([this.exited, new Promise<void>((resolve) => { setTimeout(resolve, 5000).unref?.(); })]);
  }

  private fail(reason: string): void {
    for (const j of this.jobs.values()) { clearTimeout(j.timer); j.reject(new Error(reason)); }
    this.jobs.clear();
    this.loaded.clear();
  }
}

/** Transcription (and warming). Model installs get their own short-lived process — see installOne. */
const speech = new SpeechProcess("Sutra Speech");
let installer: SpeechProcess | null = null;
/** Speech jobs queued or running (whisper.cpp ones included) — the idle timer never fires under them. */
let active = 0;
let idleTimer: NodeJS.Timeout | null = null;
/** Models use 1–5 GB of RAM; give it back when nobody has transcribed for a while. */
const IDLE_MS = 5 * 60 * 1000;

function touch(delta: number): void {
  active += delta;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  if (active > 0) return;
  idleTimer = setTimeout(() => { if (active === 0 && !speech.busy) speech.kill("The speech engine was idle."); }, IDLE_MS);
  idleTimer.unref?.();
}

// ---- status -----------------------------------------------------------------------------------------

let downloading: (SpeechProgress & { abort: AbortController }) | null = null;

async function installedIds(): Promise<string[]> {
  const ids: string[] = [];
  for (const m of [...SPEECH_MODELS, findSpeechModel(SPEAKER_PACK_ID)!]) {
    if (m.engine === "whisper-cpp" ? existsSync(ggmlPath(m)) : existsSync(join(sherpaDir(m.id), "manifest.json"))) ids.push(m.id);
  }
  return ids;
}

async function dirSizeMB(dir: string): Promise<number> {
  let bytes = 0;
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) bytes += (await stat(p).catch(() => ({ size: 0 }))).size;
    }
  };
  await walk(dir);
  return Math.round(bytes / (1024 * 1024));
}

export async function speechStatus(): Promise<SpeechStatus> {
  const sizes = Promise.all(roots().all.map(dirSizeMB)).then((mb) => mb.reduce((a, b) => a + b, 0));
  const [hardware, installed, whisperCli, diskMB] = await Promise.all([detectHardware(), installedIds(), findWhisperCli(), sizes]);
  const d = downloading;
  return {
    runtime: runtimeStatus(), hardware, installed, whisperCli, diskMB,
    downloading: d && { id: d.id, item: d.item, phase: d.phase, received: d.received, total: d.total },
  };
}

// ---- downloads --------------------------------------------------------------------------------------

type Progress = (p: SpeechProgress) => void;

/** The SHA-256 to check a download against: the one its host publishes for the file as it is now (so an
 *  upstream re-upload, like 2026-11-19's, doesn't break installs), else the pinned one when that can't be read
 *  (offline, rate-limited, an old asset without a digest). */
async function expectedDigest(url: string, pinned: string | undefined, signal: AbortSignal): Promise<string | undefined> {
  const src = digestSource(url);
  if (!src) return pinned;
  try {
    let live: string | undefined;
    if (src.kind === "github") {
      const r = await net.fetch(src.api, { signal, headers: { Accept: "application/vnd.github+json" } });
      const rel = r.ok ? await r.json() as { assets?: { name: string; digest?: string | null }[] } : null;
      const d = rel?.assets?.find((x) => x.name === src.name)?.digest;
      live = d?.startsWith("sha256:") ? d.slice(7) : undefined;
    } else {
      const r = await net.fetch(src.api, { signal, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paths: [src.path] }) });
      const info = r.ok ? await r.json() as { path: string; lfs?: { oid?: string } }[] : null;
      live = info?.find((x) => x.path === src.path)?.lfs?.oid;
    }
    if (live && /^[0-9a-f]{64}$/.test(live)) {
      if (pinned && live !== pinned) console.warn(`[sutra] ${basename(url)} changed upstream; verifying against its published SHA-256`);
      return live;
    }
  } catch (e) { if (signal.aborted) throw e; /* fall back to the pin */ }
  return pinned;
}

async function fetchTo(url: string, dest: string, signal: AbortSignal, onBytes: (n: number, total: number | null) => void, pinned?: string): Promise<void> {
  const sha256 = await expectedDigest(url, pinned, signal);
  const res = await net.fetch(url, { signal });
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}).`);
  const total = Number(res.headers.get("content-length")) || null;
  const hash = sha256 ? createHash("sha256") : null;
  let got = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) { got += chunk.byteLength; hash?.update(chunk); onBytes(chunk.byteLength, total); ctrl.enqueue(chunk); },
  });
  await pipeline(Readable.fromWeb(res.body.pipeThrough(counter) as any), createWriteStream(dest));
  if (total && got !== total) throw new Error("Download was incomplete — try again.");
  if (got < 1024) throw new Error("Download was empty — try again.");
  if (hash && hash.digest("hex") !== sha256) throw new Error("Download didn't match its checksum — try again.");
}

async function installOne(m: SpeechModel, requested: string, onProgress: Progress, signal: AbortSignal): Promise<void> {
  const state = downloading!;
  state.item = m.id;
  state.phase = "download";
  let last = 0;
  const tick = (force = false) => {
    if (force || Date.now() - last > 250) { last = Date.now(); onProgress({ id: requested, item: m.id, phase: state.phase, received: state.received, total: state.total }); }
  };

  // Totals start from the catalog's estimates; swap in the server's real size once it is known.
  const counter = (estimateMB: number) => {
    let adjusted = false;
    return (n: number, total: number | null) => {
      if (!adjusted && total) { state.total += total - estimateMB * 1024 * 1024; adjusted = true; }
      state.received += n;
      tick();
    };
  };

  if (m.engine === "whisper-cpp") {
    await mkdir(modelsDir(), { recursive: true });
    const target = join(modelsDir(), m.assets[0].file);
    const part = `${target}.part`;
    try {
      await fetchTo(m.assets[0].url, part, signal, counter(m.assets[0].sizeMB), m.assets[0].sha256);
      await renameRetry(part, target);
      for (const old of allCopies(m)) if (old !== target) await rmRetry(old).catch(() => {}); // a copy in the old place
    } finally { await rmRetry(part).catch(() => {}); }
    return;
  }

  const stage = stagingDir(m.id);
  await rmRetry(stage);
  await mkdir(stage, { recursive: true });
  try {
    for (const a of m.assets) {
      const file = join(stage, a.file);
      await fetchTo(a.url, file, signal, counter(a.sizeMB), a.sha256);
      if (a.kind === "tar.bz2") {
        state.phase = "extract";
        tick(true);
        // Each archive gets its own folder so a failed extraction can be wiped without touching the rest.
        await installProcess().call({ type: "extract", archive: file, dest: join(stage, basename(a.file, ".tar.bz2")) }, EXTRACT_TIMEOUT_MS);
        await rmRetry(file);
        state.phase = "download";
      }
      if (signal.aborted) throw new Error("Download cancelled.");
    }
    const files = await installProcess().call<string[]>({ type: "list", root: stage }, EXTRACT_TIMEOUT_MS);
    const manifest = detectModelFiles(m.family as SherpaFamily, files);
    await writeFile(join(stage, "manifest.json"), JSON.stringify({ id: m.id, family: m.family, files: manifest }, null, 2));
    // Replaces any earlier copy, wherever it is. Retried: on Windows an antivirus scan of the fresh files
    // (or a process that just let go of the old ones) holds them for a moment.
    for (const old of allCopies(m)) await rmRetry(old);
    await renameRetry(stage, join(modelsDir(), "sherpa", m.id));
  } catch (e) {
    await rmRetry(stage).catch(() => {});
    throw e;
  }
}

/** Unpacking runs in its own process, so a download never holds up (or is held up by) transcription. */
const EXTRACT_TIMEOUT_MS = 30 * 60 * 1000;
function installProcess(): SpeechProcess {
  installer ??= new SpeechProcess("Sutra Model Setup");
  return installer;
}

/** Download a model — plus the speaker pack, the first time — reporting combined progress. */
export async function downloadSpeechModel(id: string, onProgress: Progress): Promise<void> {
  const model = findSpeechModel(id);
  if (!model) throw new Error(`Unknown model ${id}`);
  if (downloading) throw new Error("Another model is downloading — wait for it or cancel it first.");
  const plan = downloadPlan(id, await installedIds());
  const abort = new AbortController();
  downloading = { id, received: 0, total: plan.reduce((s, m) => s + m.sizeMB * 1024 * 1024, 0), abort };
  try {
    for (const m of plan) await installOne(m, id, onProgress, abort.signal);
    onProgress({ id, received: downloading.total, total: downloading.total, done: true });
  } catch (e: any) {
    const msg = abort.signal.aborted ? "Download cancelled." : String(e?.message ?? e);
    onProgress({ id, received: 0, total: 0, error: msg });
    throw new Error(msg);
  } finally {
    downloading = null;
    installer?.kill("Model setup finished.");
    installer = null;
  }
}

/** Smoke check (electron/smoke.ts): start a speech process, load the native runtime in it, report its
 *  version, stop it. Throws when the runtime is missing or won't load. */
export async function probeSpeechRuntime(timeoutMs = 60_000): Promise<{ version: string }> {
  const rt = runtimeStatus();
  if (!rt.ok) throw new Error(rt.error!);
  const p = new SpeechProcess("Sutra Speech Check");
  try { return await p.call<{ version: string }>({ type: "probe" }, timeoutMs); }
  finally { await p.kill("Check finished."); }
}

export function cancelSpeechDownload(): void {
  if (!downloading) return;
  downloading.abort.abort();
  // An extraction in progress can't be interrupted from outside; stopping the installer process ends
  // it (its call rejects and the staging folder is removed). Transcription runs elsewhere: untouched.
  if (downloading.phase === "extract") installer?.kill("Download cancelled.");
}

export async function deleteSpeechModel(id: string): Promise<void> {
  const m = findSpeechModel(id);
  if (!m) return;
  if (m.engine === "whisper-cpp") { for (const copy of allCopies(m)) await rmRetry(copy); return; }
  // Free the files before deleting them (Windows refuses to delete files a process has open) — but
  // between jobs, never in the middle of one: the delete waits its turn in the transcription queue, and
  // for the speech process to have actually exited.
  await enqueue(async () => {
    await speech.kill("The speech model was removed.");
    for (const copy of allCopies(m)) await rmRetry(copy);
  });
}

// ---- transcription ----------------------------------------------------------------------------------

async function manifest(id: string): Promise<ModelFiles> {
  const dir = sherpaDir(id);
  const raw = await readFile(join(dir, "manifest.json"), "utf8").catch(() => null);
  if (!raw) throw new Error(id === SPEAKER_PACK_ID ? "Speaker separation isn't downloaded yet — open Settings → Transcription." : "This model isn't downloaded yet — download it in Settings.");
  const files: ModelFiles = {};
  for (const [k, rel] of Object.entries(JSON.parse(raw).files as ModelFiles)) {
    const p = join(dir, ...rel.split("/"));
    if (!existsSync(p)) throw new Error("A model file is missing — delete the model in Settings and download it again.");
    files[k] = p;
  }
  return forWorker(files);
}

/** The speaker pack, as far as it's usable. Voice detection (VAD) is required to cut speech into
 *  phrases; speaker separation + voiceprints are optional — without them a transcript has no speakers. */
async function speakerPack(): Promise<{ files: ModelFiles; separateOk: boolean; problem: string | null }> {
  const dir = sherpaDir(SPEAKER_PACK_ID);
  let listed: ModelFiles = {};
  try {
    listed = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")).files as ModelFiles;
  } catch {
    throw new Error("Voice detection isn't downloaded yet — finish setting up speaker separation in Settings → Transcription.");
  }
  const files: ModelFiles = {};
  for (const [k, rel] of Object.entries(listed ?? {})) {
    const p = join(dir, ...String(rel).split("/"));
    if (existsSync(p)) files[k] = p;
  }
  if (!files.vad) throw new Error("The voice-detection model is missing — delete speaker separation in Settings → Transcription and download it again.");
  const separateOk = !!files.segmentation && !!files.embedding;
  return { files: forWorker(files), separateOk, problem: separateOk ? null : "Speaker separation files are missing — transcribing without telling speakers apart. Re-download speaker separation in Settings → Transcription." };
}

/** Said once per launch per problem (the main-process log; the renderer gets it on the result). */
const reported = new Set<string>();
function reportOnce(problem: string | null | undefined): string | undefined {
  if (!problem) return undefined;
  if (!reported.has(problem)) { reported.add(problem); console.warn(`[sutra] speech: ${problem}`); return problem; }
  return undefined;
}

/** One transcription at a time — a model already uses every core it is given. */
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  touch(1);
  const job = queue.then(fn).finally(() => touch(-1));
  queue = job.catch(() => {});
  return job;
}

export type LocalTranscriptionResult = LocalTranscription & { notice?: string };

export function transcribeSpeech(wav: ArrayBuffer, opts: SpeechTranscribeOpts): Promise<LocalTranscriptionResult> {
  return enqueue(() => transcribeNow(wav, opts));
}

/** Pre-load the recognizer when Record is pressed, so the first window doesn't pay for it. Never throws. */
export function warmSpeech(opts: SpeechTranscribeOpts): Promise<boolean> {
  return enqueue(async () => {
    const model = findSpeechModel(opts.model);
    if (!model || model.engine !== "sherpa" || !runtimeStatus().ok) return false;
    const plan = speechPlan(model, opts.language);
    const asr = asrConfig(model, plan, await manifest(model.id));
    if (speech.running && speech.loaded.has(asr.key)) return true;
    const pack = await speakerPack();
    await speech.call({ type: "warm", job: { asr, speakers: pack.files, separate: pack.separateOk && opts.speakers !== false, threads: threads() } }, WARM_TIMEOUT_MS);
    speech.loaded.add(asr.key);
    return true;
  }).catch((e) => { console.warn("[sutra] speech warm-up skipped:", e?.message ?? e); return false; });
}

function asrConfig(model: SpeechModel, plan: ReturnType<typeof speechPlan>, files: ModelFiles): AsrConfig {
  return { key: `${model.id}|${plan.whisperLanguage}|${plan.whisperTask}`, family: model.family as AsrConfig["family"], files, whisperLanguage: plan.whisperLanguage, whisperTask: plan.whisperTask };
}

async function transcribeNow(wav: ArrayBuffer, opts: SpeechTranscribeOpts): Promise<LocalTranscriptionResult> {
  const model = findSpeechModel(opts.model);
  if (!model || model.id === SPEAKER_PACK_ID) throw new Error("Choose a transcription model in Settings.");
  const plan = speechPlan(model, opts.language);
  const wantSpeakers = opts.speakers !== false;
  const seconds = wavSeconds(wav);
  let result: TranscribeResult;
  let notice: string | undefined;

  if (model.engine === "sherpa") {
    const rt = runtimeStatus();
    if (!rt.ok) throw new Error(rt.error!);
    const asr = asrConfig(model, plan, await manifest(model.id));
    const pack = await speakerPack();
    if (wantSpeakers) notice = reportOnce(pack.problem);
    const job: TranscribeJob = { wav, separate: wantSpeakers && pack.separateOk, speakers: pack.files, threads: threads(), asr };
    const cold = !speech.running || !speech.loaded.has(asr.key);
    result = await speech.call<TranscribeResult>({ type: "transcribe", job }, jobTimeoutMs(seconds, cold));
    speech.loaded.add(asr.key);
  } else {
    if (!existsSync(ggmlPath(model))) throw new Error(`The ${model.label} model isn't downloaded yet — download it in Settings.`);
    const w = await transcribeWhisperCpp(wav, { modelPath: ggmlPath(model), language: opts.language ?? null, tmpDir: audioTmp() });
    // whisper.cpp has no diarization: when the speaker pack is present, separate speakers on the same
    // audio in the worker and attach them to whisper's segments. Any failure there keeps whisper's text.
    const pack = wantSpeakers && runtimeStatus().ok ? await speakerPack().catch(() => null) : null;
    const plain: TranscribeResult = { duration: w.duration, segments: w.segments.map((s) => ({ ...s, speaker: null, embedding: null })) };
    result = pack?.separateOk && w.segments.length
      ? await speech.call<TranscribeResult>({ type: "transcribe", job: { wav, asr: null, segments: w.segments, speakers: pack.files, separate: true, threads: threads() } }, jobTimeoutMs(seconds, !speech.running))
          .catch((e) => ({ ...plain, degraded: `Speaker separation failed (${String(e?.message ?? e)}).` }))
      : plain;
  }
  notice ??= reportOnce(result.degraded);

  const segments = result.segments
    .map((s) => ({ start: s.start, end: s.end, text: (plan.romanize ? toRomanHinglish(s.text) : s.text).trim(), speaker: String(s.speaker ?? 0), embedding: s.embedding }))
    .filter((s) => s.text);
  const out: LocalTranscriptionResult = { text: segments.map((s) => s.text).join(" "), duration: result.duration, segments, translated: plan.translated };
  if (notice) out.notice = notice;
  return out;
}
