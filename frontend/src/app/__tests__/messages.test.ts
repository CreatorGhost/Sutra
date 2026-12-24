import { describe, expect, it } from "vitest";
import { FALLBACK_MESSAGE, fixFor, fixLabel, plainMessage, rawText, sentence } from "../messages";

describe("plainMessage", () => {
  it("is never empty, [object …], or a stack trace", () => {
    expect(plainMessage("")).toBe(FALLBACK_MESSAGE);
    expect(plainMessage(null)).toBe(FALLBACK_MESSAGE);
    expect(plainMessage(undefined)).toBe(FALLBACK_MESSAGE);
    expect(plainMessage({})).toBe(FALLBACK_MESSAGE);
    expect(plainMessage("[object Object]")).toBe(FALLBACK_MESSAGE);
    expect(plainMessage(new Error(""))).toBe(FALLBACK_MESSAGE);
    const e = new Error("Couldn't reach your relay.");
    e.stack = "Error: Couldn't reach your relay.\n    at dial (routes.ts:10:5)\n    at async x (y.ts:1:1)";
    expect(plainMessage(e)).toBe("Couldn't reach your relay.");
    expect(plainMessage("Transcription failed\n    at transcribe (file:///x.js:1:2)")).toBe("Transcription failed");
  });

  it("strips Electron's IPC wrapper and a leading Error:", () => {
    expect(rawText("Error invoking remote method 'stt:transcribe': Error: The model is still loading.")).toBe("The model is still loading.");
    expect(plainMessage(new Error("Error invoking remote method 'x': Error: The model is still loading."))).toBe("The model is still loading.");
  });

  it("maps proxy errors that arrive as text to plain words", () => {
    expect(plainMessage('proxy /transcribe 502: {"code":"stt_unavailable","retryable":true,"message":"vendor down"}')).toBe("Transcription isn't available right now.");
    expect(plainMessage('proxy /extract 413: {"detail":{"code":"request_too_large"}}')).toBe("This is too long to send to the AI in one go.");
    expect(plainMessage("proxy /chat 500: <html>Bad gateway</html>")).toBe("The AI service had a problem. Try again in a moment.");
    expect(plainMessage("proxy /extract timed out after 180s — check your connection")).toMatch(/timed out/);
    expect(plainMessage("TypeError: Failed to fetch")).not.toMatch(/TypeError/);
    expect(plainMessage('{"detail":{"code":"rate_limited"}}')).toMatch(/Too many requests/);
  });

  it("hides programmer errors, SQL and internal component or vendor names", () => {
    expect(plainMessage("TypeError: Cannot read properties of undefined (reading 'turns')")).toBe(FALLBACK_MESSAGE);
    expect(plainMessage("no such table: memories")).toMatch(/reading your notes/);
    const stt = plainMessage("sherpa-onnx recognizer crashed while decoding audio");
    expect(stt).not.toMatch(/sherpa|onnx/i);
    expect(stt).toMatch(/Transcription failed/);
    expect(plainMessage("Whisper large-v3 needs whisper.cpp, which isn't installed — pick another model in Settings → Transcription."))
      .toBe("This transcription model needs something that isn't installed. Pick another model in Settings → Intelligence.");
    expect(plainMessage("openai said no")).toBe(FALLBACK_MESSAGE);
  });

  it("keeps plain messages and the engines the user picked by name, minus long lists", () => {
    expect(plainMessage("Microphone interrupted at 14:05 — trying to resume.")).toBe("Microphone interrupted at 14:05 — trying to resume.");
    expect(plainMessage("recorder: The microphone stopped unexpectedly.")).toBe("The microphone stopped unexpectedly.");
    expect(plainMessage("No AI engine is connected. Connect an AI engine in Settings → Intelligence (Claude Code, Codex, Cursor, Gemini, Grok, Droid, Command Code, OpenCode or Antigravity), then retry."))
      .toBe("No AI engine is connected. Connect an AI engine in Settings → Intelligence, then retry.");
    expect(plainMessage("Written with Codex — Claude Code was out of quota")).toBe("Written with Codex — Claude Code was out of quota");
  });

  it("keeps very long messages readable", () => {
    const long = `${"This is a sentence that keeps going. ".repeat(20)}`;
    expect(plainMessage(long).length).toBeLessThanOrEqual(261);
  });

  it("passes the database-unavailable message through", () => {
    expect(plainMessage("SUTRA_DB_UNAVAILABLE: Sutra's database is locked by another copy of Sutra.")).toBe("Sutra's database is locked by another copy of Sutra.");
  });
});

describe("fixFor", () => {
  const mac = { desktop: true, platform: "darwin" };
  const win = { desktop: true, platform: "win32" };
  const phone = { desktop: false, paired: true };

  it("sends permission problems to the permission prompt (desktop only)", () => {
    const mic = "Sutra isn't allowed to use the microphone. Allow it in your system's privacy settings (Microphone) and try again.";
    expect(fixFor(mic, mac)).toBe("mic-permission");
    expect(fixFor(mic, win)).toBe("mic-permission");
    expect(fixFor(mic, { desktop: false })).toBeNull();
    const screen = "Sutra isn't allowed to hear the call. Turn Sutra on in System Settings → Privacy & Security → Screen & System Audio Recording.";
    expect(fixFor(screen, mac)).toBe("screen-permission");
    expect(fixFor(screen, win)).not.toBe("screen-permission");
  });

  it("sends engine and transcription problems to Settings", () => {
    expect(fixFor("No AI engine is connected. Connect an AI engine in Settings → Intelligence, then retry.", mac)).toBe("intelligence");
    expect(fixFor("Claude Code isn't signed in.", mac)).toBe("intelligence");
    expect(fixFor("Download a transcription model in Settings → Intelligence first.", mac)).toBe("speech");
    expect(fixFor("Your transcription model is still downloading — recording can start once it finishes.", win)).toBe("speech");
  });

  it("sends a paired phone's connection problems to the paired computer", () => {
    expect(fixFor("Couldn't reach your relay. Check this phone's internet connection; recordings are kept here until it works.", phone)).toBe("paired-computer");
    expect(fixFor("Transcription isn't ready on your computer yet. Recordings are kept here until it is.", phone)).toBe("paired-computer");
  });

  it("has nothing to offer for an expired session or plain news", () => {
    expect(fixFor("Your session expired — sign in again.", mac)).toBeNull();
    expect(fixFor("The microphone is back — recording continues.", mac)).toBeNull();
  });

  it("labels each fix", () => {
    expect(fixLabel("mic-permission")).toBe("Allow microphone");
    expect(fixLabel("paired-computer", "Aditya's MacBook")).toBe("Check Aditya's MacBook");
    expect(fixLabel("paired-computer")).toBe("Check the connection");
  });
});

describe("sentence", () => {
  it("ends with a full stop once", () => {
    expect(sentence("Done")).toBe("Done.");
    expect(sentence("Done.")).toBe("Done.");
    expect(sentence("Really?")).toBe("Really?");
    expect(sentence("")).toBe("");
  });
});
