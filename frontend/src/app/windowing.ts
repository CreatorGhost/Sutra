// Long lists without a dependency: render the first rows, and more as the end of what's rendered scrolls
// into view (plus `content-visibility: auto` on the rows in CSS, so off-screen rows cost little). Pure
// helpers are tested in __tests__/windowing.test.ts.
import { useCallback, useEffect, useRef, useState } from "react";

/** PURE: the next number of rows to render. */
export function grow(limit: number, total: number, step: number): number {
  return Math.min(total, Math.max(0, limit) + Math.max(1, step));
}

/** PURE: the smallest limit (a whole number of steps, at least `limit`) that renders row `index`. */
export function limitFor(index: number, limit: number, step: number): number {
  if (index < limit) return limit;
  const s = Math.max(1, step);
  return Math.ceil((index + 1) / s) * s;
}

/** PURE: what's actually shown of `total` rows with this limit. */
export const shownCount = (limit: number, total: number) => Math.max(0, Math.min(limit, total));

/** The nearest ancestor that scrolls (the IntersectionObserver root), else null (the viewport). */
function scrollParent(el: Element | null): Element | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll") return p;
  }
  return null;
}

export interface Incremental {
  /** Render rows [0, limit). */
  limit: number;
  /** Put on an empty element after the last rendered row. */
  sentinel: (el: Element | null) => void;
  /** Make sure row `index` is rendered (e.g. before scrolling to it). */
  ensure: (index: number) => void;
  more: boolean;
}

/** Render `total` rows a step at a time; the limit resets when `resetKey` changes. */
export function useIncremental(total: number, { initial = 60, step = 60, resetKey }: { initial?: number; step?: number; resetKey?: unknown } = {}): Incremental {
  const noObserver = typeof IntersectionObserver === "undefined";
  const [limit, setLimit] = useState(initial);
  const key = useRef(resetKey);
  if (key.current !== resetKey) { key.current = resetKey; if (limit !== initial) setLimit(initial); }
  const totalRef = useRef(total);
  totalRef.current = total;
  const [node, setNode] = useState<Element | null>(null);
  const sentinel = useCallback((el: Element | null) => setNode(el), []);

  useEffect(() => {
    if (!node || noObserver) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setLimit((l) => (l < totalRef.current ? grow(l, totalRef.current, step) : l));
    }, { root: scrollParent(node), rootMargin: "0px 0px 800px 0px" });
    io.observe(node);
    return () => io.disconnect();
  }, [node, step, noObserver, limit]);

  const ensure = useCallback((index: number) => setLimit((l) => limitFor(index, l, step)), [step]);
  const effective = noObserver ? total : limit;
  return { limit: effective, sentinel, ensure, more: effective < total };
}
