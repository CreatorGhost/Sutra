import { describe, expect, it } from "vitest";
import { answerKey, partialJsonString, streamedAnswer } from "../partialJson";

/** Every prefix of `s`, as a stream would deliver it. */
const prefixes = (s: string) => Array.from({ length: s.length + 1 }, (_, i) => s.slice(0, i));

describe("partialJsonString", () => {
  it("grows with the answer and never shows JSON syntax, whatever the chunking", () => {
    const full = '{"answer": "We ship **Friday** — [12:34]", "supported": true, "citation_conversation_ids": [3]}';
    let prev = "";
    for (const p of prefixes(full)) {
      const v = partialJsonString(p, "answer") ?? "";
      expect(v.startsWith(prev) || prev.startsWith(v)).toBe(true); // only ever grows
      expect(v).not.toMatch(/["{}]|supported/);
      prev = v;
    }
    expect(prev).toBe("We ship **Friday** — [12:34]");
  });

  it("decodes escapes, and drops one cut off at the end", () => {
    expect(partialJsonString('{"answer":"a\\nb \\"q\\" \\u00e9 \\\\ end"}', "answer")).toBe('a\nb "q" é \\ end');
    expect(partialJsonString('{"answer":"line\\', "answer")).toBe("line");
    expect(partialJsonString('{"answer":"x\\u00', "answer")).toBe("x");
    // A surrogate pair split across chunks: never a lone half.
    expect(partialJsonString('{"answer":"ok \\ud83d', "answer")).toBe("ok ");
    expect(partialJsonString('{"answer":"ok \\ud83d\\ude00', "answer")).toBe("ok 😀");
  });

  it("finds the key after other members, nested values and arrays", () => {
    const s = '{"supported":true,"citations":[1,{"x":"}"}],"meta":{"a":"\\"answer\\""},"answer":"Yes';
    expect(partialJsonString(s, "answer")).toBe("Yes");
    expect(partialJsonString('{"supported":true,"citations":[1,2', "answer")).toBeNull();
    expect(partialJsonString('{"answer":null}', "answer")).toBeNull();
    expect(partialJsonString("no json here", "answer")).toBeNull();
  });

  it("keeps raw newlines models put inside strings, and reads through a ```json fence", () => {
    expect(partialJsonString('```json\n{"answer":"one\ntwo', "answer")).toBe("one\ntwo");
  });
});

describe("streamedAnswer", () => {
  it("a JSON reply shows only the answer; nothing until it starts", () => {
    expect(streamedAnswer('{"supported": true, "ans', "answer")).toBe("");
    expect(streamedAnswer('  {"answer": "one two', "answer")).toBe("one two");
    expect(streamedAnswer("```json\n", "answer")).toBe("");
    expect(streamedAnswer('```json\n{"answer":"hi', "answer")).toBe("hi");
  });

  it("prose (Antigravity's first reply step) is shown as is, code with braces included", () => {
    expect(streamedAnswer("We decided to **ship**", "answer")).toBe("We decided to **ship**");
    const prose = 'Send `{"id": 5}` as the body, then call it.';
    expect(streamedAnswer(prose, "answer")).toBe(prose);
    expect(streamedAnswer("```python\nprint(1)\n```", "answer")).toBe("```python\nprint(1)\n```");
  });

  it("prose followed by the JSON: the half-written object never shows; its answer does once it starts", () => {
    expect(streamedAnswer('Here it is:\n```json\n{"supported": true, "citation_conversation_ids": [1', "answer")).toBe("Here it is:");
    expect(streamedAnswer('Here it is:\n{"supported": true, "answer": "Fri', "answer")).toBe("Fri");
  });

  it("a plain-text reply (no schema) is shown as is", () => {
    expect(streamedAnswer('{"not": "parsed"}', null)).toBe('{"not": "parsed"}');
  });
});

describe("answerKey", () => {
  it("prefers answer, else the first string property", () => {
    expect(answerKey({ properties: { supported: { type: "boolean" }, answer: { type: "string" } } })).toBe("answer");
    expect(answerKey({ properties: { n: { type: "integer" }, text: { type: ["string", "null"] } } })).toBe("text");
    expect(answerKey({ properties: { n: { type: "integer" } } })).toBeNull();
    expect(answerKey(undefined)).toBeNull();
  });
});
