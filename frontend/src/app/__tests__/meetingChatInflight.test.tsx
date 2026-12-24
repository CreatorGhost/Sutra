import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

let resolveAnswer: (v: unknown) => void = () => {};
vi.mock("../../local/sutra", () => ({
  api: {
    meetingChat: vi.fn(async () => []),
    chatMeeting: vi.fn(() => new Promise((r) => { resolveAnswer = r; })),
  },
}));
import { useMeetingChat } from "../meeting/MeetingChat";

/** Render a meeting's chat once (as a fresh mount would) and hand back its state. */
function mount(cid: number) {
  let state!: ReturnType<typeof useMeetingChat>;
  function Probe() { state = useMeetingChat(cid); return null; }
  renderToStaticMarkup(<Probe />);
  return state;
}

describe("a meeting's question still being answered survives leaving the meeting", () => {
  it("a fresh mount of the same meeting shows Thinking…; another meeting doesn't; it clears when the answer lands", async () => {
    const first = mount(7);
    const asking = first.ask("What did we decide?");
    expect(mount(7).pending).toBe("What did we decide?"); // came back to the meeting mid-answer
    expect(mount(8).pending).toBeNull(); // another meeting isn't busy
    await first.ask("asked twice"); // a second question while one is running is ignored
    resolveAnswer({ question: { id: 1 }, answer: { id: 2, error: false } });
    await asking;
    expect(mount(7).pending).toBeNull();
  });
});
