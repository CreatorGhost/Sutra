// Messages between the main process (speech/service.ts) and the speech utility process (speech/worker.ts).
import type { ModelFiles, SherpaFamily, Span } from "../../src/shared/speechAlign";

export interface AsrConfig {
  /** Cache key: a recognizer is rebuilt only when this changes. */
  key: string;
  family: Exclude<SherpaFamily, "speakers">;
  files: ModelFiles;
  whisperLanguage: string;
  whisperTask: "transcribe" | "translate";
}

export interface TranscribeJob {
  wav: ArrayBuffer;
  /** null → the text came from elsewhere (whisper.cpp); only separate speakers for `segments`. */
  asr: AsrConfig | null;
  /** Pre-transcribed segments when `asr` is null. */
  segments?: (Span & { text: string })[];
  /** The speaker pack's files that exist: `vad` always; `segmentation`/`embedding` only when usable. */
  speakers: ModelFiles;
  /** Diarize + voiceprints (off for the owner's own mic channel, or when those models are unusable). */
  separate: boolean;
  threads: number;
}

export interface WorkerSegment { start: number; end: number; text: string; speaker: number | null; embedding: number[] | null }
export interface TranscribeResult {
  duration: number;
  segments: WorkerSegment[];
  /** Set when speaker separation / voiceprints were skipped because they failed (the text is still there). */
  degraded?: string;
}

/** Load models ahead of the first window (Record was just pressed). */
export interface WarmJob { asr: AsrConfig | null; speakers: ModelFiles | null; separate: boolean; threads: number }

export type WorkerRequest =
  | { id: number; type: "transcribe"; job: TranscribeJob }
  | { id: number; type: "warm"; job: WarmJob }
  | { id: number; type: "extract"; archive: string; dest: string }
  | { id: number; type: "list"; root: string }
  /** Load the native runtime and report its version (the packaged-app smoke check, electron/smoke.ts). */
  | { id: number; type: "probe" };

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };
