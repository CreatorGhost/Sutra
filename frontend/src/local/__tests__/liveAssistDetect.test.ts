// The local "asked to you?" detector: English, Hinglish (romanized) and Devanagari questions and requests,
// the user's name, and the statements that must NOT trigger an AI call.
import { describe, it, expect } from "vitest";
import { CANDIDATE_THRESHOLD, isFromOthers, mentionsName, nameForms, pickCandidate, scoreQuestion } from "../liveAssistDetect";

const hit = (text: string, name: string | null = "Aditya Singh") => scoreQuestion(text, name).score >= CANDIDATE_THRESHOLD;

describe("scoreQuestion — triggers", () => {
  it.each([
    "Can you send the deck by Friday?",
    "What's the timeline for the launch?",
    "Could you share the numbers after this call",
    "Please send the invoice today.",
    "Let us know by Monday.",
    "Do you have the latest build?",
    "And how much will the migration cost?",
  ])("English: %s", (t) => expect(hit(t)).toBe(true));

  it.each([
    "deadline kab tak hai?",
    "aap kya soch rahe ho is pe?",
    "report bhej do please",
    "yeh kaise hoga, batao",
    "kitna time lagega?",
    "tum kar doge kya kal tak",
    "aap ye check kar sakte ho",
  ])("Hinglish: %s", (t) => expect(hit(t)).toBe(true));

  it.each([
    "क्या आप रिपोर्ट भेज सकते हैं?",
    "यह कब तक हो जाएगा?",
    "मुझे बताओ कितना खर्च होगा",
    "फ़ाइल भेज दो",
  ])("Devanagari: %s", (t) => expect(hit(t)).toBe(true));

  it("general technical questions are flagged (answered from general knowledge, not notes)", () => {
    for (const t of ["Can you define a decorator?", "What's the difference between a process and a thread?", "how does useEffect cleanup work?"])
      expect(scoreQuestion(t).score, t).toBeGreaterThanOrEqual(CANDIDATE_THRESHOLD);
  });

  it("the user's name is a strong signal, even without a question", () => {
    const s = scoreQuestion("Aditya, the client wants the revised quote.", "Aditya Singh");
    expect(s.nameMentioned).toBe(true);
    expect(s.score).toBeGreaterThanOrEqual(CANDIDATE_THRESHOLD);
    expect(scoreQuestion("aditya ji, aapka kya plan hai?", "Aditya Singh").nameMentioned).toBe(true);
  });
});

describe("scoreQuestion — must NOT trigger", () => {
  it.each([
    "I think we should ship on Friday.",
    "We discussed how to price it last week.",
    "What a great quarter it has been.",
    "You know, the market is tough right now.",
    "The build passed and the release is tagged.",
    "main kal report bhej dunga",
    "हम कल मिलेंगे।",
    "मैं कल रिपोर्ट भेज दूंगा।",
    "Okay.",
    "",
  ])("%s", (t) => expect(hit(t)).toBe(false));

  it("a name that is only part of another word doesn't count", () => {
    expect(mentionsName("The Adityanath project is late.", "Aditya")).toBe(false);
    expect(nameForms("Me")).toEqual([]);
    expect(nameForms("Al")).toEqual([]);
  });
});

describe("who said it", () => {
  it("only lines from others count: the call (r…), or a speaker who isn't the owner", () => {
    expect(isFromOthers({ session_speaker_label: "me" })).toBe(false);
    expect(isFromOthers({ session_speaker_label: "r0" })).toBe(true);
    expect(isFromOthers({ session_speaker_label: "c2", person_id: 9 }, 9)).toBe(false);
    expect(isFromOthers({ session_speaker_label: "c2", person_id: 4 }, 9)).toBe(true);
    expect(isFromOthers({ session_speaker_label: "A", is_me: 1 })).toBe(false);
  });

  it("pickCandidate: the newest line from someone else above the threshold; the user's own question is ignored", () => {
    const turns = [
      { id: 1, session_speaker_label: "r0", text: "Can you send the deck?" },
      { id: 2, session_speaker_label: "me", text: "Can you hear me?" },
      { id: 3, session_speaker_label: "r1", text: "The numbers look fine." },
    ];
    expect(pickCandidate(turns)?.turn.id).toBe(1);
    expect(pickCandidate([turns[1], turns[2]])).toBeNull();
  });

  it("a name said in the speaker's line just before carries over", () => {
    const turns = [
      { id: 1, session_speaker_label: "r0", text: "So Aditya," },
      { id: 2, session_speaker_label: "r0", text: "the vendor wants an answer on pricing." },
    ];
    const c = pickCandidate(turns, { userName: "Aditya" });
    expect(c?.turn.id).toBe(2);
    expect(c?.score.nameMentioned).toBe(true);
  });
});
