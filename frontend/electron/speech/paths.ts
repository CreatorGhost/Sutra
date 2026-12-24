// Where on-device speech models live, and how native code is handed their paths. PURE (no Electron),
// so it's unit-tested for Windows on any OS.
//
// Windows, location: models are several GB. userData is under Roaming (%APPDATA%\Sutra), which roaming
// profiles copy to a server at every sign-out — so NEW downloads (and the transient audio whisper.cpp
// reads) go under %LOCALAPPDATA%\Sutra instead. Models already downloaded to the old place keep being
// used where they are. macOS and Linux: <userData>/models, as before.
//
// Windows, non-ASCII paths: sherpa-onnx, onnxruntime, whisper.cpp and Windows' tar.exe open files
// through narrow (char*) APIs, which read a path in the ANSI code page — a user folder named "Ädität" or
// in Devanagari can't be opened that way. Below the user folder every name Sutra uses is ASCII, so the
// tools are run with their working directory above the non-ASCII part and given relative paths.
import { posix, win32 } from "node:path";

export interface ModelRoots {
  /** Where new downloads go. */
  install: string;
  /** Every place an installed model may be, newest location first. */
  all: string[];
  /** Short-lived audio for whisper.cpp (one window, deleted after the call). */
  tmpAudio: string;
}

export function modelRoots(o: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; userData: string }): ModelRoots {
  const p = o.platform === "win32" ? win32 : posix;
  const legacy = p.join(o.userData, "models");
  const local = o.platform === "win32" ? o.env["LOCALAPPDATA"]?.trim() : undefined;
  if (!local) return { install: legacy, all: [legacy], tmpAudio: p.join(o.userData, "tmp-audio") };
  const install = win32.join(local, "Sutra", "models");
  const all = install.toLowerCase() === legacy.toLowerCase() ? [install] : [install, legacy];
  return { install, all, tmpAudio: win32.join(local, "Sutra", "tmp-audio") };
}

/** What the status shows when sherpa-onnx has no native build for this computer. */
export function runtimeMissingMessage(platform: NodeJS.Platform, arch: string): string {
  if (platform === "win32" && arch === "arm64") {
    return "Speech isn't available on Windows on ARM yet. Install the x64 version of Sutra instead — Windows 11 runs it on ARM PCs.";
  }
  return `Speech isn't available on this computer yet (the speech engine has no build for ${platform} ${arch}).`;
}

export const isAscii = (s: string) => /^[\x00-\x7f]*$/.test(s);

/** Windows: the deepest folder holding every one of `paths` (compared case-insensitively), or null when
 *  they share none (different drives). */
export function commonDir(paths: string[]): string | null {
  if (!paths.length) return null;
  const split = paths.map((x) => win32.resolve(x).split("\\").filter(Boolean));
  const first = split[0];
  let n = 0;
  while (n < first.length && split.every((s) => n < s.length && s[n].toLowerCase() === first[n].toLowerCase())) n++;
  if (n === 0) return null;
  const parts = first.slice(0, n);
  // "C:" alone is the drive's current folder, not its root.
  return parts.length === 1 ? `${parts[0]}\\` : parts.join("\\");
}

/** A path native code can open: unchanged off Windows or when it's plain ASCII; otherwise relative to
 *  `cwd` (the tool's working directory) when that relative path is ASCII. */
export function nativePath(path: string, cwd: string | null, platform: NodeJS.Platform): string {
  if (platform !== "win32" || !cwd || isAscii(path)) return path;
  const rel = win32.relative(cwd, path);
  return rel && !win32.isAbsolute(rel) && isAscii(rel) ? rel : path;
}

/** nativePath for every file of a model. */
export function nativeFiles<T extends Record<string, string>>(files: T, cwd: string | null, platform: NodeJS.Platform): T {
  if (platform !== "win32" || !cwd) return files;
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, nativePath(v, cwd, platform)])) as T;
}

/** Windows, a set of paths with non-ASCII characters: the working directory to run a tool in so that
 *  every one of them can be passed relative and ASCII — or null when they're fine as they are (or can't
 *  be made so). */
export function asciiWorkingDir(paths: string[], platform: NodeJS.Platform): string | null {
  if (platform !== "win32" || paths.every(isAscii)) return null;
  const cwd = commonDir(paths.map((x) => win32.dirname(x)));
  if (!cwd) return null;
  return paths.every((x) => isAscii(win32.relative(cwd, x))) ? cwd : null;
}
