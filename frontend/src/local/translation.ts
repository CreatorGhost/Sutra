// English mode's transcript translation, for engines where a call per recording window is too dear (an
// agent CLI, or a paired Mac running one): ingest stores the lines as spoken, the notes are written from
// them (the notes prompt reads Hinglish and writes English), and THEN this pass translates the session's
// lines in a few large batches. Best-effort and idempotent: a line is translated once (turns.text_orig
// keeps the spoken line and marks it done), a line the engine didn't translate keeps its text and is
// tried again on a later pass, and the first engine error ends the pass (nothing is lost, only delayed).
import type { Provider } from "../providers/provider";
import { LANGS, isFullTextEngine, type Lang } from "../providers";
import * as repo from "./repo";
import { detectLang } from "./util";
import { emitDataChanged } from "./events";
import { prioritized } from "./priority";

/** One translate call carries about this many characters (~3-4k tokens of Hinglish): a 1-hour meeting is
 *  a handful of calls instead of one per window. */
export const TRANSLATE_BATCH_CHARS = 12_000;
export const TRANSLATE_BATCH_LINES = 150;

/** PURE: split items into consecutive groups of at most `maxChars` characters and `maxItems` items (an
 *  item longer than maxChars goes alone). Returns index groups. */
export function batchByChars(texts: string[], maxChars: number, maxItems = Infinity): number[][] {
  const out: number[][] = [];
  let cur: number[] = [], size = 0;
  texts.forEach((t, i) => {
    const n = String(t ?? "").length + 1;
    if (cur.length && (size + n > maxChars || cur.length >= maxItems)) { out.push(cur); cur = []; size = 0; }
    cur.push(i);
    size += n;
  });
  if (cur.length) out.push(cur);
  return out;
}

/** Translate a session's remaining spoken-language lines to English (English mode only). Returns how many
 *  lines changed; fires the app's data-changed event when any did. Never throws. */
export async function translateSession(sessionId: number, provider: Provider): Promise<{ translated: number; error?: string }> {
  try {
    const lang = (((await repo.getSettings()).transcript_lang as Lang) || "english");
    if (!(LANGS[lang] ?? LANGS.english).translate || !isFullTextEngine(provider)) return { translated: 0 };
    // Every line not yet through a translation: romanized Hinglish often reads as "en" to detectLang, so
    // the engine decides, as it did per window.
    const rows = (await repo.untranslatedTurns(sessionId)).filter((r) => String(r.text ?? "").trim());
    if (!rows.length) return { translated: 0 };
    const engine = prioritized(provider, "background");
    let translated = 0, error: string | undefined;
    for (const group of batchByChars(rows.map((r) => r.text), TRANSLATE_BATCH_CHARS, TRANSLATE_BATCH_LINES)) {
      const texts = group.map((i) => rows[i].text);
      let en: string[];
      try { en = await engine.translate(texts); }
      catch (e: any) { error = String(e?.message ?? e); break; } // engine down / signed out / out of quota: stop here
      if (!Array.isArray(en) || en.length !== texts.length) continue; // not 1:1: keep these lines as spoken
      // A changed line is translated. An unchanged one is done if it's English already; otherwise the engine
      // fell back to the original (it does for a line it missed), so it's left for a later pass.
      const out = group.map((i, k) => ({ id: rows[i].id, text: String(en[k] ?? ""), orig: texts[k] }))
        .map((x) => (x.text.trim() ? x : { ...x, text: x.orig }));
      const changed = out.filter((x) => x.text !== x.orig);
      const english = out.filter((x) => x.text === x.orig && detectLang(x.orig) === "en");
      await repo.setTurnsTranslated([...changed, ...english].map((x) => ({ id: x.id, text: x.text, lang: detectLang(x.text) })));
      translated += changed.length;
    }
    if (translated) emitDataChanged();
    return error ? { translated, error } : { translated };
  } catch (e: any) {
    console.warn("transcript translation skipped", sessionId, e);
    return { translated: 0, error: String(e?.message ?? e) };
  }
}
