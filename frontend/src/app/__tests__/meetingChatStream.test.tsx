import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

let resolveAnswer: (v: unknown) => void = () => {};
let onDelta: (text: string) => void = () => {};
vi.mock("../../local/sutra", () => ({
  api: {
    meetingChat: vi.fn(async () => []),
    chatMeeting: vi.fn((_cid: number, _q: string, cb: (t: string) => void) => { onDelta = cb; return new Promise((r) => { resolveAnswer = r; }); }),
  },
}));
import { useMeetingChat, useStreamedAnswer } from "../meeting/MeetingChat";

/** Render once, as a fresh mount would, and hand back what the hooks say. */
function mount(cid: number) {
  let state!: ReturnType<typeof useMeetingChat>;
  let text!: string | null;
  function Probe() { state = useMeetingChat(cid); text = useStreamedAnswer(cid); return null; }
  renderToStaticMarkup(<Probe />);
  return { pending: state.pending, text, ask: state.ask };
}

describe("a meeting's answer being written survives leaving the meeting", () => {
  it("a fresh mount shows the text so far and keeps up with it; a restart clears it; it's gone once saved", async () => {
    const first = mount(7);
    const asking = first.ask("What did we decide?");
    expect(mount(7)).toMatchObject({ pending: "What did we decide?", text: "" }); // Thinking…
    onDelta("We decided to");
    onDelta("We decided to ship **Friday**");
    const back = mount(7); // came back to the meeting mid-answer
    expect(back).toMatchObject({ pending: "What did we decide?", text: "We decided to ship **Friday**" });
    expect(mount(8).text).toBeNull(); // another meeting has nothing being written
    onDelta(""); // the engine started over (a retry or the next engine)
    expect(mount(7).text).toBe("");
    onDelta("Ship Friday");
    resolveAnswer({ question: { id: 1 }, answer: { id: 2, error: false } });
    await asking;
    expect(mount(7)).toMatchObject({ pending: null, text: null });
    onDelta("late"); // a piece arriving after the run can't bring it back
    expect(mount(7).text).toBeNull();
  });
});
