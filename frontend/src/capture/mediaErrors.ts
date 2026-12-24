// Readable messages for microphone / screen-capture failures. getUserMedia rejects with DOMExceptions
// whose `message` is often empty (or "[object …]" once stringified), which used to leave the user with
// no error at all. PURE — no DOM needed; tested in __tests__/mediaErrors.test.ts.

/** Shown when nothing at all could be captured any more (mic and call audio both gone). */
export const NOTHING_TO_RECORD_MESSAGE = "Sutra can't hear anything any more — the microphone and the call audio both stopped.";

const BY_NAME: Record<string, string> = {
  NotAllowedError: "Sutra isn't allowed to use the microphone. Allow it in your system's privacy settings (Microphone) and try again.",
  PermissionDeniedError: "Sutra isn't allowed to use the microphone. Allow it in your system's privacy settings (Microphone) and try again.",
  SecurityError: "Sutra isn't allowed to use the microphone here.",
  NotFoundError: "No microphone was found. Plug one in and try again.",
  DevicesNotFoundError: "No microphone was found. Plug one in and try again.",
  OverconstrainedError: "The chosen microphone isn't available.",
  NotReadableError: "The microphone is busy or not working — another app may be using it. Close it and try again.",
  TrackStartError: "The microphone is busy or not working — another app may be using it. Close it and try again.",
  AbortError: "Starting the microphone was interrupted. Try again.",
  InvalidStateError: "The audio device stopped unexpectedly. Try again.",
};

/** A usable message from a raw message string (empty and "[object …]" don't count). */
function usable(m: unknown): string | null {
  const s = typeof m === "string" ? m.trim() : "";
  return s && !/^\[object [^\]]*\]$/.test(s) ? s : null;
}

/** Name of a DOMException-like error, if any. */
export function mediaErrorName(err: unknown): string | null {
  const n = (err as { name?: unknown } | null)?.name;
  return typeof n === "string" && n !== "Error" ? n : null;
}

/** True for "the device you asked for isn't there" — worth retrying with the default device. */
export function isMissingDevice(err: unknown): boolean {
  const n = mediaErrorName(err);
  return n === "OverconstrainedError" || n === "NotFoundError" || n === "DevicesNotFoundError" || n === "ConstraintNotSatisfiedError";
}

/** A message a person can act on, for any error a capture call can throw. Never empty. */
export function describeMediaError(err: unknown, fallback = "Recording couldn't start. Try again."): string {
  const name = mediaErrorName(err);
  if (name && BY_NAME[name]) return BY_NAME[name];
  const msg = usable((err as { message?: unknown } | null)?.message) ?? (typeof err === "string" ? usable(err) : null);
  if (msg) return msg;
  return name ? `${fallback.replace(/\.$/, "")} (${name}).` : fallback;
}

/** Error → message for the controller's onError: keep a real message, never return "" or "[object …]". */
export function errorText(err: unknown, fallback = "Something went wrong while recording."): string {
  if (err instanceof Error) return usable(err.message) ?? describeMediaError(err, fallback);
  return usable(typeof err === "string" ? err : String(err ?? "")) ?? describeMediaError(err, fallback);
}
