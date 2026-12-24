// Transcript refinement service. Non-destructive: raw turns.text stays the source of truth; cleaned
// text lands in turns.text_clean and conversations.refined decides which is used. Cloud or agent engine — the
// on-device provider's refine() is a no-op, so we bail before touching anything. Idempotent: re-running
// just re-cleans the same rows. A failed batch leaves its raw text untouched and stops the pass.
import * as repo from "./repo";
import { extractConversation } from "./extraction";
import { assembleProjectContext } from "./projectContext";
import { clampBrief, BRIEF_CAP } from "./repo";
import type { Provider, RefineOpts } from "../providers/provider";
import { isFullTextEngine } from "../providers";
import { prioritized } from "./priority";
import { batchByChars } from "./translation";

/** One clean-up call carries about this many characters (~6-8k tokens with the prompt), and at most
 *  REFINE_BATCH_LINES lines: enough context for a conservative pass, a handful of calls per meeting. */
export const REFINE_BATCH_CHARS = 24_000;
export const REFINE_BATCH_LINES = 250;
const DEVANAGARI = /[ऀ-ॿ]/;

/** PURE: keep a cleaned line only if it's safe — non-empty, no Devanagari in English mode, and not wildly
 *  longer/shorter than the raw line (a rewrite, not a cleanup). Returns the line to store, or null. */
export function acceptCleanLine(raw: string, cleaned: unknown, english: boolean): string | null {
  if (typeof cleaned !== "string" || !cleaned.trim()) return null;
  if (english && DEVANAGARI.test(cleaned)) return null;
  const wRaw = (raw.match(/\S+/g) || []).length;
  const wNew = (cleaned.match(/\S+/g) || []).length;
  if (wRaw > 0 && (wNew > wRaw * 2.5 + 4 || wNew < wRaw * 0.4 - 4)) return null;
  return cleaned;
}

/** Clean a conversation's transcript in place (raw preserved), flag it refined, then rebuild
 *  memory/graph/embeddings from the now-cleaned text. Batches by characters; English mode is ONE refine
 *  call per batch (refine translates leftover Hindi itself), with translate only for lines that still came
 *  back in Devanagari. The first engine error (signed out, timed out, out of quota) stops the pass: what
 *  was cleaned so far is kept. "Refined" is only set when at least one line actually changed.
 *  `minutesFollow` is passed to the extraction (see extractConversation). */
export async function cleanConversation(
  convId: number,
  provider: Provider,
  opts: { minutesFollow?: boolean } = {},
): Promise<{ ok: boolean; refinedTurns?: number; reason?: string; error?: string; partial?: boolean; extracted?: any }> {
  if (!isFullTextEngine(provider)) return { ok: false, reason: "cloud-only" };
  const engine = prioritized(provider, "background");
  try {
    const lang = String((await repo.getSettings()).transcript_lang ?? "english");
    const english = lang === "english";

    // Meetings recorded before the mic-bleed check: drop the copies now, before cleaning and re-writing notes.
    const sid = await repo.conversationSession(convId).catch(() => null);
    if (sid != null) await repo.dropMicBleed(sid).catch(() => 0);
    const rows = (await repo.rawConversationTurns(convId)) as any[];
    if (!rows.length) return { ok: false, reason: "empty" };

    // Project grounding for cleanup: inject the canonical-spelling glossary + delimited brief (with the
    // untrusted-transcript role constraint) when this conversation is mapped to a project with local
    // context ON. Empty/absent/disabled => undefined fields, so refine() behaves exactly as today.
    const ctxOpts: Pick<RefineOpts, "glossary" | "brief" | "roleConstraint"> = {};
    try {
      const project: any = await repo.projectForConversation(convId);
      if (project && project.context_enabled !== false) {
        const ctx = assembleProjectContext(project);
        if (ctx.cleanupGlossary) ctxOpts.glossary = ctx.cleanupGlossary;
        const brief = clampBrief(project.brief ?? "", BRIEF_CAP).trim();
        if (brief) ctxOpts.brief = brief;
        if (ctx.cleanupGlossary || brief) ctxOpts.roleConstraint = ctx.roleConstraint;
      }
    } catch (e) { console.warn("project context lookup skipped", convId, e); }

    let refinedTurns = 0;
    let error: string | undefined;
    for (const group of batchByChars(rows.map((t) => String(t.text ?? "")), REFINE_BATCH_CHARS, REFINE_BATCH_LINES)) {
      const batch = group.map((i) => rows[i]);
      const texts = batch.map((t) => String(t.text ?? ""));
      let out: string[];
      try {
        out = await engine.refine(texts, { mode: english ? "english" : "other", ...ctxOpts });
        if (!Array.isArray(out) || out.length !== texts.length) continue; // not 1:1 -> skip whole batch (raw kept)
        if (english) {
          // Lines refine left in Devanagari: one translate call for just those.
          const left = out.map((c, k) => (typeof c === "string" && DEVANAGARI.test(c) ? k : -1)).filter((k) => k >= 0);
          if (left.length) {
            const en = await engine.translate(left.map((k) => texts[k]));
            if (Array.isArray(en) && en.length === left.length) left.forEach((k, j) => { out[k] = en[j]; });
          }
        }
      } catch (e: any) {
        // An engine-level failure won't fix itself on the next batch: stop, keep what's been cleaned.
        error = String(e?.message ?? e);
        console.warn("clean-up stopped", convId, e);
        break;
      }
      // STRICT 1:1 gate passed — apply per-line, keeping raw for any suspect or unchanged line.
      const changed = batch.map((t, j) => ({ id: t.id, clean: acceptCleanLine(texts[j], out[j], english) }))
        .filter((x, j): x is { id: number; clean: string } => x.clean != null && x.clean !== texts[j]);
      await repo.setTurnsClean(changed);
      refinedTurns += changed.length;
    }

    if (!refinedTurns) return { ok: false, reason: error ? "error" : "unchanged", refinedTurns: 0, ...(error ? { error } : {}) };
    await repo.setConversationRefined(convId, true);
    const extracted = await extractConversation(convId, provider, undefined, { minutesFollow: opts.minutesFollow }); // rebuild memory/graph/embeddings from cleaned text
    return { ok: true, refinedTurns, extracted, ...(error ? { partial: true, error } : {}) };
  } catch (e) {
    // Top-level failure: raw text is intact and refined is untouched (or set with cleaned lines in place).
    console.warn("cleanConversation failed", convId, e);
    return { ok: false, reason: "error", error: String((e as any)?.message ?? e) };
  }
}

/** Toggle a conversation between raw and cleaned text without re-running the model refine pass, then
 *  re-derive memory/graph from whichever text is now active. */
export async function setRefined(
  convId: number,
  on: boolean,
  provider: Provider,
): Promise<{ ok: boolean }> {
  await repo.setConversationRefined(convId, on);
  await extractConversation(convId, provider); // re-derive from the chosen text (no model refine call)
  return { ok: true };
}
