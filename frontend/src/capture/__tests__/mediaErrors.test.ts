import { describe, expect, it } from "vitest";
import { describeMediaError, errorText, isMissingDevice } from "../mediaErrors";

const domErr = (name: string, message = "") => Object.assign(new Error(message), { name });

describe("describeMediaError — never empty, never [object …]", () => {
  it("maps DOMException names to plain language, even with an empty message", () => {
    expect(describeMediaError(domErr("NotFoundError"))).toMatch(/No microphone was found/);
    expect(describeMediaError(domErr("NotReadableError"))).toMatch(/busy or not working/);
    expect(describeMediaError(domErr("NotAllowedError", "Permission denied"))).toMatch(/isn't allowed to use the microphone/);
  });
  it("keeps a real message for unknown errors, and falls back when there is none", () => {
    expect(describeMediaError(new Error("Device exploded"))).toBe("Device exploded");
    expect(describeMediaError({ toString: () => "[object Object]" })).toBe("Recording couldn't start. Try again.");
    expect(describeMediaError(domErr("WeirdError"))).toBe("Recording couldn't start. Try again (WeirdError).");
    expect(describeMediaError(undefined)).toBeTruthy();
  });
});

describe("errorText — the controller's message", () => {
  it("keeps an Error's own message", () => {
    expect(errorText(domErr("NotAllowedError", "Permission denied"))).toBe("Permission denied");
  });
  it("describes errors whose message is empty or an object dump", () => {
    expect(errorText(domErr("NotFoundError"))).toMatch(/No microphone/);
    expect(errorText({})).not.toMatch(/object/);
    expect(errorText("")).toBeTruthy();
  });
});

describe("isMissingDevice", () => {
  it("is true only for the saved device being gone", () => {
    expect(isMissingDevice(domErr("OverconstrainedError"))).toBe(true);
    expect(isMissingDevice(domErr("NotFoundError"))).toBe(true);
    expect(isMissingDevice(domErr("NotAllowedError"))).toBe(false);
  });
});
