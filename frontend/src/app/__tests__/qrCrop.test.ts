import { describe, expect, it } from "vitest";
import { cropFor } from "../settings/QrScanner";

describe("pairing scanner zoom", () => {
  it("reads the middle of the picture, keeping its shape and detail", () => {
    expect(cropFor(1920, 1080, 1)).toEqual({ x: 0, y: 0, w: 1920, h: 1080, outW: 1000, outH: 563 });
    expect(cropFor(1920, 1080, 2)).toEqual({ x: 480, y: 270, w: 960, h: 540, outW: 960, outH: 540 });
    const c = cropFor(1080, 1920, 4);
    expect([c.x + c.w / 2, c.y + c.h / 2]).toEqual([540, 960]);
  });
});
