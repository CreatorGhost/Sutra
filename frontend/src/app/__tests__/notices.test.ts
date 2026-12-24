import { afterEach, describe, expect, it, vi } from "vitest";
import { bannerItems, currentAppNotices, dismissAppNotice, pushAppNotice } from "../notices";

const mac = { desktop: true, platform: "darwin" };

afterEach(() => { for (const n of currentAppNotices()) dismissAppNotice(n.id); vi.useRealTimers(); });

describe("banner state", () => {
  it("shows nothing when all is well", () => {
    expect(bannerItems({ error: null, notice: null }, [], mac)).toEqual([]);
  });

  it("puts the error first, in plain words, with the fix it needs", () => {
    const rows = bannerItems({
      error: "Sutra isn't allowed to use the microphone. Allow it in your system's privacy settings (Microphone) and try again.",
      notice: "Recovered a recording that was interrupted",
    }, [], mac);
    expect(rows.map((r) => r.kind)).toEqual(["error", "notice"]);
    expect(rows[0]).toMatchObject({ id: "rec-error", source: "recorder", fix: "mic-permission" });
    expect(rows[1]).toMatchObject({ id: "rec-notice", fix: null });
  });

  it("never shows raw or empty text, and drops a notice that repeats the error", () => {
    const rows = bannerItems({ error: "TypeError: x is not a function", notice: "Something went wrong. Try again." }, [], mac);
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toBe("Something went wrong. Try again.");
  });

  it("merges app notices: errors with the errors, notices after the recorder's", () => {
    const run = vi.fn();
    const rows = bannerItems({ error: null, notice: "The microphone is back — recording continues." }, [
      { id: "recovered", kind: "notice", text: "Recovered a recording that was interrupted", action: { label: "Open", run } },
      { id: "notes-failed-3", kind: "error", text: 'proxy /extract 503: {"code":"upstream_unavailable"}' },
    ], mac);
    expect(rows.map((r) => r.id)).toEqual(["notes-failed-3", "rec-notice", "recovered"]);
    expect(rows[0].text).toBe("The AI service isn't available right now.");
    expect(rows[2].action?.label).toBe("Open");
  });

  it("lets an app notice override its fix", () => {
    const rows = bannerItems({ error: null, notice: null }, [{ id: "x", kind: "notice", text: "Download a transcription model first.", fix: null }], mac);
    expect(rows[0].fix).toBeNull();
  });
});

describe("notice store", () => {
  it("replaces by id and dismisses", () => {
    pushAppNotice({ id: "a", kind: "notice", text: "one" });
    pushAppNotice({ id: "a", kind: "notice", text: "two" });
    expect(currentAppNotices().map((n) => n.text)).toEqual(["two"]);
    dismissAppNotice("a");
    expect(currentAppNotices()).toEqual([]);
  });

  it("hides a notice by itself when asked to", () => {
    vi.useFakeTimers();
    pushAppNotice({ id: "t", kind: "notice", text: "brief", autoHideMs: 1000 });
    expect(currentAppNotices()).toHaveLength(1);
    vi.advanceTimersByTime(1001);
    expect(currentAppNotices()).toHaveLength(0);
  });
});
