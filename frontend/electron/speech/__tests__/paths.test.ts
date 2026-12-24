import { describe, it, expect } from "vitest";
import { asciiWorkingDir, commonDir, isAscii, modelRoots, nativeFiles, nativePath, runtimeMissingMessage } from "../paths";

const USER = "C:\\Users\\Ädität";
const env = { LOCALAPPDATA: `${USER}\\AppData\\Local`, APPDATA: `${USER}\\AppData\\Roaming` };

describe("where speech models live", () => {
  it("Windows: new downloads under %LOCALAPPDATA%\\Sutra, models in the old Roaming place still used", () => {
    const r = modelRoots({ platform: "win32", env, userData: `${USER}\\AppData\\Roaming\\Sutra` });
    expect(r.install).toBe(`${USER}\\AppData\\Local\\Sutra\\models`);
    expect(r.all).toEqual([`${USER}\\AppData\\Local\\Sutra\\models`, `${USER}\\AppData\\Roaming\\Sutra\\models`]);
    expect(r.tmpAudio).toBe(`${USER}\\AppData\\Local\\Sutra\\tmp-audio`);
    // No LOCALAPPDATA (unusual): everything stays under userData.
    expect(modelRoots({ platform: "win32", env: {}, userData: "C:\\Data\\Sutra" })).toEqual({ install: "C:\\Data\\Sutra\\models", all: ["C:\\Data\\Sutra\\models"], tmpAudio: "C:\\Data\\Sutra\\tmp-audio" });
  });
  it("macOS and Linux are unchanged", () => {
    const mac = "/Users/me/Library/Application Support/Sutra";
    expect(modelRoots({ platform: "darwin", env: { LOCALAPPDATA: "ignored" }, userData: mac }))
      .toEqual({ install: `${mac}/models`, all: [`${mac}/models`], tmpAudio: `${mac}/tmp-audio` });
    expect(modelRoots({ platform: "linux", env: {}, userData: "/home/me/.config/Sutra" }).install).toBe("/home/me/.config/Sutra/models");
  });
});

describe("model paths for native code (ANSI code page on Windows)", () => {
  const cwd = commonDir([`${USER}\\AppData\\Local\\Sutra\\models`, `${USER}\\AppData\\Roaming\\Sutra\\models`]);
  it("finds the folder above every models location", () => {
    expect(cwd).toBe(`${USER}\\AppData`);
    expect(commonDir(["C:\\a\\b", "c:\\A\\c"])).toBe("C:\\a");
    expect(commonDir(["C:\\a", "D:\\a"])).toBeNull();
    expect(commonDir(["C:\\a", "C:\\b"])).toBe("C:\\");
  });
  it("hands a non-ASCII model path over relative and ASCII; leaves the rest alone", () => {
    const enc = `${USER}\\AppData\\Local\\Sutra\\models\\sherpa\\whisper-turbo\\encoder.int8.onnx`;
    const vad = `${USER}\\AppData\\Roaming\\Sutra\\models\\sherpa\\speakers\\silero_vad.onnx`;
    expect(nativePath(enc, cwd, "win32")).toBe("Local\\Sutra\\models\\sherpa\\whisper-turbo\\encoder.int8.onnx");
    expect(nativeFiles({ encoder: enc, vad, tokens: "C:\\plain\\tokens.txt" }, cwd, "win32"))
      .toEqual({ encoder: "Local\\Sutra\\models\\sherpa\\whisper-turbo\\encoder.int8.onnx", vad: "Roaming\\Sutra\\models\\sherpa\\speakers\\silero_vad.onnx", tokens: "C:\\plain\\tokens.txt" });
    // Elsewhere: untouched, even with non-ASCII characters (macOS/Linux open UTF-8 paths fine).
    expect(nativePath("/Users/Ädität/models/x.onnx", "/Users", "darwin")).toBe("/Users/Ädität/models/x.onnx");
    // A path that can't be made ASCII stays absolute rather than pointing somewhere wrong.
    expect(nativePath("D:\\Ädität\\x.onnx", cwd, "win32")).toBe("D:\\Ädität\\x.onnx");
    expect(isAscii("Local\\Sutra")).toBe(true);
    expect(isAscii("हिंदी")).toBe(false);
  });
  it("picks a working directory for whisper-cli only when it's needed and works", () => {
    const model = `${USER}\\AppData\\Local\\Sutra\\models\\ggml-large-v3-turbo.bin`;
    const wav = `${USER}\\AppData\\Local\\Sutra\\tmp-audio\\1234.wav`;
    expect(asciiWorkingDir([model, wav], "win32")).toBe(`${USER}\\AppData\\Local\\Sutra`);
    expect(asciiWorkingDir(["C:\\Users\\me\\m.bin", "C:\\Users\\me\\a.wav"], "win32")).toBeNull();
    expect(asciiWorkingDir(["/Users/Ädität/m.bin"], "darwin")).toBeNull();
  });
});

describe("speech on a computer without a sherpa-onnx build", () => {
  it("says what to do on Windows on ARM", () => {
    expect(runtimeMissingMessage("win32", "arm64")).toMatch(/Windows on ARM.*x64 version/);
    expect(runtimeMissingMessage("linux", "riscv64")).toMatch(/linux riscv64/);
  });
});
