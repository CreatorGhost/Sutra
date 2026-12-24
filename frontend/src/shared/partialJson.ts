// The human answer inside a JSON reply that is still being written. A chat answer arrives as JSON
// ({"answer": "...", ...}); while it streams, the chat shows only the answer text as it grows — never the
// raw JSON. Pure, so it can be unit-tested and used by both the main process and the renderer.

/** What one top-level object says about `key` so far. "found": its string value (complete or not);
 *  "absent": the object closed without it (or it isn't a string); "pending": the text ends before the
 *  key showed up; "invalid": this isn't a JSON object. `end` = just past a closed object. */
type Scan =
  | { kind: "found"; value: string; complete: boolean }
  | { kind: "absent"; end: number }
  | { kind: "pending" }
  | { kind: "invalid" };

const WS = /\s/;
const skipWs = (s: string, i: number) => { while (i < s.length && WS.test(s[i])) i++; return i; };
const ESC: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** Decode the JSON string starting at s[i] (a `"`), as far as the text goes. An escape cut off at the
 *  end (`\`, `\u12`) is left out; so is a lone high surrogate waiting for its pair. Raw newlines inside
 *  the string (models write them) are kept. */
function readString(s: string, i: number): { value: string; end: number; complete: boolean } {
  let out = "";
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (c === '"') return { value: out, end: j + 1, complete: true };
    if (c !== "\\") { out += c; continue; }
    const e = s[j + 1];
    if (e === undefined) break;
    if (e === "u") {
      const hex = s.slice(j + 2, j + 6);
      if (hex.length < 4) break;
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) { j += 1; continue; } // malformed: skip the escape
      out += String.fromCharCode(parseInt(hex, 16));
      j += 5;
      continue;
    }
    out += ESC[e] ?? e;
    j += 1;
  }
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return { value: out, end: s.length, complete: false };
}

/** Index just past the JSON value starting at s[i], or -1 when the text ends inside it. */
function skipValue(s: string, i: number): number {
  const c = s[i];
  if (c === '"') { const r = readString(s, i); return r.complete ? r.end : -1; }
  if (c === "{" || c === "[") {
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < s.length; j++) {
      const d = s[j];
      if (inStr) { if (esc) esc = false; else if (d === "\\") esc = true; else if (d === '"') inStr = false; continue; }
      if (d === '"') inStr = true;
      else if (d === "{" || d === "[") depth++;
      else if ((d === "}" || d === "]") && --depth === 0) return j + 1;
    }
    return -1;
  }
  let j = i;
  while (j < s.length && !/[,}\]\s]/.test(s[j])) j++;
  return j < s.length ? j : -1;
}

/** Look for top-level `key` in the object that starts at s[start] (a `{`). */
export function scanObject(s: string, key: string, start: number): Scan {
  if (s[start] !== "{") return { kind: "invalid" };
  let i = start + 1;
  for (;;) {
    i = skipWs(s, i);
    if (i >= s.length) return { kind: "pending" };
    if (s[i] === "}") return { kind: "absent", end: i + 1 };
    if (s[i] === ",") { i++; continue; }
    if (s[i] !== '"') return { kind: "invalid" };
    const k = readString(s, i);
    if (!k.complete) return { kind: "pending" };
    i = skipWs(s, k.end);
    if (i >= s.length) return { kind: "pending" };
    if (s[i] !== ":") return { kind: "invalid" };
    i = skipWs(s, i + 1);
    if (i >= s.length) return { kind: "pending" };
    if (k.value === key) {
      if (s[i] !== '"') return { kind: "absent", end: i };
      const v = readString(s, i);
      return { kind: "found", value: v.value, complete: v.complete };
    }
    const end = skipValue(s, i);
    if (end < 0) return { kind: "pending" };
    i = end;
  }
}

/** The string value of top-level `key` in the JSON object that begins at or after `from`, as far as it
 *  has been written; null when it hasn't started (or the object has no such string). */
export function partialJsonString(text: string, key: string, from = 0): string | null {
  const start = String(text ?? "").indexOf("{", from);
  if (start < 0) return null;
  const r = scanObject(text, key, start);
  return r.kind === "found" ? r.value : null;
}

/** The JSON-schema key whose text a streamed chat answer shows: `answer` when it's a string property,
 *  else the first string property; null when there's none (then only the final answer is shown). */
export function answerKey(schema: unknown): string | null {
  const props = (schema as any)?.properties;
  if (!props || typeof props !== "object") return null;
  const isStr = (p: any) => p?.type === "string" || (Array.isArray(p?.type) && p.type.includes("string"));
  if (isStr(props.answer)) return "answer";
  return Object.keys(props).find((k) => isStr(props[k])) ?? null;
}

/** What the chat shows of a reply still being written. `key` null = a plain-text reply (shown as is).
 *  A JSON reply (it starts with `{` or a ```json fence) shows only its `key` string as it grows. Prose
 *  (Antigravity writes its answer in prose before the JSON) is shown as is, minus any unfinished JSON
 *  object at its end — so neither a half-written JSON object nor its keys ever reach the screen. */
export function streamedAnswer(raw: string, key: string | null): string {
  const t = String(raw ?? "").replace(/^\s+/, "");
  if (!t || key == null) return t;
  if (/^(\{|```(?:json)?\s*(\{|$))/i.test(t)) {
    const start = t.indexOf("{");
    if (start < 0) return "";
    const r = scanObject(t, key, start);
    return r.kind === "found" ? r.value : "";
  }
  let cut = t.length;
  const opener = /\{(?=\s*("|$))/g;
  for (let m = opener.exec(t); m; m = opener.exec(t)) {
    const r = scanObject(t, key, m.index);
    if (r.kind === "found") return r.value;
    if (r.kind === "pending") { cut = m.index; break; }
    if (r.kind === "absent") opener.lastIndex = Math.max(opener.lastIndex, r.end);
  }
  // Before a JSON object that's cut off, its opening fence goes too; a ```json fence at the very end is
  // about to hold the JSON.
  const prose = t.slice(0, cut);
  return (cut < t.length ? prose.replace(/```[\w-]*\s*$/, "") : prose.replace(/```json\s*$/i, "")).trimEnd();
}
