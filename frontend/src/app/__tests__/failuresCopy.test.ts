// Plain-language copy for failures: Retry-all summaries, which engine answered, a phone whose computer is
// offline at record start, and call audio that couldn't be captured, per platform.
import { describe, expect, it, vi } from "vitest";
vi.mock("../../local/sutra", () => ({ api: {}, SETTINGS_CHANGED_EVENT: "sutra:settings" }));
import { retryAllSummary, failReason } from "../FailedNotes";
import { engineLineText } from "../engineUse";
import { micOnlyMessage, offlineNotice } from "../recorder";
import { systemAudioDeniedMessage } from "../../capture/CaptureProvider";

describe("retry all failed notes", () => {
  it("summarises what happened", () => {
    expect(retryAllSummary({ attempted: 0, recovered: 0, failed: 0, lastError: null })).toBe("Nothing to retry.");
    expect(retryAllSummary({ attempted: 3, recovered: 3, failed: 0, lastError: null })).toBe("Notes written for 3 meetings.");
    expect(retryAllSummary({ attempted: 3, recovered: 2, failed: 1, lastError: "Claude Code was out of quota" }))
      .toBe("Notes written for 2 of 3 meetings; 1 still failed — Claude Code was out of quota.");
    expect(retryAllSummary({ attempted: 1, recovered: 0, failed: 1, lastError: "proxy /extract 502: {}" }))
      .toBe("1 meeting still couldn't be written — The AI service had a problem. Try again in a moment.");
  });
  it("gives a reason for a failed meeting, never raw", () => {
    expect(failReason({ fail_reason: "TypeError: undefined is not a function" })).toBe("Something went wrong. Try again.");
    expect(failReason({ fail_reason: null })).toBe("The AI engine didn't answer.");
  });
});

describe("which engine answered", () => {
  it("names it, or tells the fallback story", () => {
    expect(engineLineText({ engine: "codex", requested: "codex", failed: [], notice: null })).toBe("Answered with Codex");
    expect(engineLineText({ engine: "claude", requested: "claude", failed: [], notice: null }, "Written")).toBe("Written with Claude Code");
    expect(engineLineText({ engine: "codex", requested: "claude", failed: [{ id: "claude", why: "quota" }], notice: "Written with Codex — Claude Code was out of quota" }))
      .toBe("Written with Codex — Claude Code was out of quota");
  });
});

describe("recording copy", () => {
  it("says a phone keeps the recording when its computer is offline", () => {
    expect(offlineNotice(null, "Studio PC")).toBe("Studio PC isn't reachable right now. Recordings are kept on this phone and sent when Studio PC is back.");
    expect(offlineNotice("Your computer is asleep, off, or not connected. Recordings are kept here and sent when Sutra is running on it again.", "your computer"))
      .toBe("Your computer is asleep, off, or not connected. Recordings are kept here and sent when Sutra is running on it again.");
    expect(offlineNotice("This phone is offline.", "your computer")).toBe("This phone is offline. Recordings are kept on this phone and sent when your computer is back.");
  });
  it("explains mic-only recording per platform", () => {
    expect(micOnlyMessage("darwin")).toMatch(/System Settings/);
    expect(micOnlyMessage("win32")).not.toMatch(/System Settings|macOS/);
    expect(micOnlyMessage("win32")).toMatch(/locked screen|remote desktop/);
    expect(systemAudioDeniedMessage("darwin")).toMatch(/Screen & System Audio Recording/);
    expect(systemAudioDeniedMessage("win32")).toMatch(/no display/);
    expect(systemAudioDeniedMessage("win32")).toMatch(/continues with your microphone/);
    expect(systemAudioDeniedMessage("linux")).not.toMatch(/System Settings/);
  });
});
