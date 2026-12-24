import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { grow, limitFor, shownCount, useIncremental } from "../windowing";

describe("incremental list helpers", () => {
  it("grows a step at a time and stops at the end", () => {
    expect(grow(60, 1000, 60)).toBe(120);
    expect(grow(960, 1000, 60)).toBe(1000);
    expect(grow(1000, 1000, 60)).toBe(1000);
    expect(grow(0, 5, 0)).toBe(1); // a step of at least one row
  });

  it("finds the limit that renders a given row", () => {
    expect(limitFor(10, 60, 60)).toBe(60);
    expect(limitFor(60, 60, 60)).toBe(120);
    expect(limitFor(250, 60, 60)).toBe(300);
  });

  it("never shows more rows than exist", () => {
    expect(shownCount(200, 30)).toBe(30);
    expect(shownCount(200, 900)).toBe(200);
  });

  it("renders only the first page of a long list (measured: rows rendered)", () => {
    let rendered = 0;
    function Row({ i }: { i: number }) { rendered++; return <li>{i}</li>; }
    function List({ n }: { n: number }) {
      const win = useIncremental(n, { initial: 50, step: 50 });
      return <ul>{Array.from({ length: Math.min(n, win.limit) }, (_, i) => <Row key={i} i={i} />)}</ul>;
    }
    // Without the helper all 2000 would render; with it, the first 50 (more arrive as the list scrolls).
    // On the server there's no IntersectionObserver, so the helper falls back to everything — say so by
    // stubbing one in.
    const g = globalThis as any;
    const had = g.IntersectionObserver;
    g.IntersectionObserver = class { observe() {} disconnect() {} };
    try {
      renderToStaticMarkup(<List n={2000} />);
      expect(rendered).toBe(50);
    } finally { g.IntersectionObserver = had; }
    rendered = 0;
    renderToStaticMarkup(<List n={2000} />);
    expect(rendered).toBe(2000); // no observer (old engines, tests): nothing is held back
  });
});
