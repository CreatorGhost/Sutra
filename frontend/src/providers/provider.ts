// TS mirror of backend/app/providers/base.py — the seam between cloud (default) and on-device (later).
// `embedding` is a per-turn ECAPA voiceprint (192-d) the proxy computes from the SAME in-flight audio
// when voiceprints are requested (hybrid speaker-ID); audio is never persisted, only the vector returns.
// `channel`/`is_me` are set only by multichannel (online-meeting) capture: channel 0 / is_me=true is the
// device owner ("Me"), channel 1 is the remotes (see docs/MEETING-CAPTURE-SPEC.md). Absent on single-channel
// (ambient) capture, where attribution falls through to the diarizer `speaker` unchanged. F4 uses these.
export interface DiarizedSegment { speaker: string; start: number; end: number; text: string; embedding?: number[] | null; channel?: number; is_me?: boolean; }
export interface Transcription { text: string; duration: number; segments: DiarizedSegment[]; }

/** Per-language transcription options (from the user's transcript_lang choice → LANGS). `prompt`
 *  primes the ASR for the chosen script/language; `""` means "no prompt" (Verbatim, no normalization).
 *  `translate` selects English mode, which runs a real text→text translation pass (Provider.translate)
 *  after transcription. `voiceprints` asks the proxy for per-turn ECAPA embeddings (hybrid-only speaker-ID). */
export interface TranscribeOpts { prompt?: string; translate?: boolean; voiceprints?: boolean; multichannel?: boolean; language?: string }

/** Cleanup options. `mode` picks English-translate vs keep-script. The optional project-context fields are
 *  user-authored grounding: `glossary` is a canonical-spelling line (spelling correction ONLY) and `brief`/
 *  `roleConstraint` are delimited, untrusted-transcript-guarded background. All optional — absent = today. */
export interface RefineOpts { mode?: string; glossary?: string; brief?: string; roleConstraint?: string; priority?: JobPriority }

export interface Provider {
  /** Diarized STT. The ONLY method that ever receives audio. Audio is in-flight only, never persisted. */
  transcribeDiarize(audio: Blob, filename: string, opts?: TranscribeOpts): Promise<Transcription>;
  /** Structured extraction against a strict JSON schema. Text only. */
  extract(jsonSchema: object, system: string, user: string, opts?: ExtractOpts): Promise<any>;
  /** Text→text translation to English (English mode). 1:1 by index; returns English translations,
   *  proper nouns/names kept verbatim. Text only. */
  translate(texts: string[]): Promise<string[]>;
  /** Conservative transcript cleanup. 1:1 by index; fixes clear ASR mishearings, removes pure noise,
   *  and normalizes inconsistently-heard terms to one correct form — never adds/rephrases/changes meaning.
   *  English mode (opts.mode==='english') translates leftover Hindi; otherwise keeps the original script.
   *  `glossary`/`brief` are optional, user-authored project context: the glossary is a canonical-spelling
   *  line (enables spelling correction ONLY, never a meaning rewrite); the brief is delimited background.
   *  Text only. */
  refine(texts: string[], opts?: RefineOpts): Promise<string[]>;
  /** Text embeddings. Text only. */
  embed(texts: string[]): Promise<number[][]>;
  /** Cross-encoder / LLM relevance scores in [0,1]. Text only. */
  rerank(query: string, docs: string[]): Promise<number[]>;
  /** Grounded chat answer against a strict JSON schema. Text only. With a `scope` (Ask about a project)
   *  an agent engine may also read the project's code folders, read-only. */
  chat(jsonSchema: object, system: string, user: string, scope?: AskScope | null): Promise<any>;
  readonly id: string;
  /** Which engine transcribes, when it differs from `id` ("cloud" | "local"). Voiceprints and the
   *  English translate pass only exist on the cloud path. */
  readonly sttId?: string;
  /** False when this engine can't embed text (local agents): search falls back to keywords only. */
  readonly canEmbed?: boolean;
}

/** What an Ask is about: the project (by name, for a paired Mac to find), its code folders on THIS
 *  device (none on a phone, or when code access is off) and the meeting's cross-device uid. */
export interface AskScope {
  projectId?: number | null;
  projectName?: string | null;
  folders?: string[];
  meetingUid?: string | null;
  /** Agent engines: an Ask is interactive unless said otherwise. */
  priority?: JobPriority;
  /** Someone is watching the answer arrive: the answer text so far (never raw JSON) as the engine writes
   *  it — "" when it starts over (a retry, or the next engine after one failed). Engines that can't stream
   *  (the cloud, a paired Mac, Codex) never call it; the answer just arrives whole. Never sent anywhere. */
  onDelta?: (textSoFar: string) => void;
}

/** Extra inputs for one extraction: screenshots of a meeting (desktop agent engines that can see), and
 *  whether someone is waiting on it ("interactive": notes asked for now) — agent engines run those
 *  ahead of background jobs. Missing = background. */
export interface ExtractOpts {
  images?: { session: number; frames: { name: string; label: string }[] };
  priority?: JobPriority;
}

/** Whether someone is waiting on an AI job. Agent engines run "interactive" jobs (an Ask, notes asked for
 *  now) ahead of "background" ones (clean-up, translation, automatic minutes, recovery). */
export type JobPriority = "interactive" | "background";

/** The same provider, with every extract / chat / refine call marked `priority` (unless the call says
 *  otherwise). Works through wrappers (ComposedProvider, a paired Mac) because the flag travels in the
 *  calls' own options; engines that don't queue ignore it. */
export function withPriority<P extends Provider>(provider: P, priority: JobPriority): P {
  return new Proxy(provider, {
    get(target, key) {
      if (key === "extract") return (s: object, sys: string, u: string, o?: ExtractOpts) => target.extract(s, sys, u, { ...o, priority: o?.priority ?? priority });
      if (key === "chat") return (s: object, sys: string, u: string, scope?: AskScope | null) => target.chat(s, sys, u, { ...scope, priority: scope?.priority ?? priority });
      if (key === "refine") return (t: string[], o?: RefineOpts) => target.refine(t, { ...o, priority: o?.priority ?? priority });
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
