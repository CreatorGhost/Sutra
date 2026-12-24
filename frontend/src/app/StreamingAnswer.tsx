// An answer still being written: Markdown that grows as the engine writes it, re-rendered at most every
// 60 ms, with a quiet caret at its end (steady under reduced motion). The page follows it down only while
// the reader is already at the bottom — scrolling up to read earlier answers is never undone. When the
// final answer lands, the surface swaps this for its usual Markdown.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Markdown } from "./Markdown";
import "./streaming.css";

/** `value`, updated at most every `ms` (the latest one always lands). */
export function useThrottled<T>(value: T, ms: number): T {
  const [shown, setShown] = useState(value);
  const last = useRef(0);
  useEffect(() => {
    const wait = last.current + ms - Date.now();
    if (wait <= 0) { last.current = Date.now(); setShown(value); return; }
    const t = setTimeout(() => { last.current = Date.now(); setShown(value); }, wait);
    return () => clearTimeout(t);
  }, [value, ms]);
  return shown;
}

/** The element that scrolls `el` (nearest ancestor with its own vertical scrolling), else the page. */
function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY;
    if (y === "auto" || y === "scroll" || y === "overlay") return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

const NEAR_BOTTOM = 48;

/** Keep the bottom in view as `dep` grows — only while the reader is (or was, when this appeared) at the
 *  bottom. Scrolling up stops it; scrolling back down resumes it. */
function useFollowBottom(ref: RefObject<HTMLElement | null>, dep: unknown) {
  const follow = useRef(false);
  const box = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sc = scrollParent(el);
    box.current = sc;
    // At the bottom before this answer appeared?
    follow.current = sc.scrollHeight - el.offsetHeight - sc.scrollTop - sc.clientHeight < NEAR_BOTTOM;
    const target: HTMLElement | Window = sc === document.scrollingElement ? window : sc;
    const onScroll = () => { follow.current = sc.scrollHeight - sc.scrollTop - sc.clientHeight < NEAR_BOTTOM; };
    target.addEventListener("scroll", onScroll, { passive: true });
    return () => target.removeEventListener("scroll", onScroll);
  }, [ref]);
  useLayoutEffect(() => {
    const sc = box.current;
    if (sc && follow.current) sc.scrollTop = sc.scrollHeight;
  }, [dep]);
}

export function StreamingAnswer({ text, onPath, className }: { text: string; onPath?: (path: string) => void; className?: string }) {
  const shown = useThrottled(text, 60);
  const ref = useRef<HTMLDivElement | null>(null);
  useFollowBottom(ref, shown);
  return (
    <div ref={ref} className="streaming-answer" aria-busy="true">
      <Markdown text={shown} onPath={onPath} className={`md-streaming${className ? ` ${className}` : ""}`} />
    </div>
  );
}
