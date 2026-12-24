import { describe, it, expect } from "vitest";
import { SPEAKER_PACK, digestSource, findSpeechModel } from "../speechModels";

describe("speech model downloads are pinned", () => {
  it("the speaker pack and the default model carry a SHA-256", () => {
    for (const a of [...SPEAKER_PACK.assets, ...findSpeechModel("qwen3-asr-0.6b")!.assets]) expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});


describe("digestSource: where a download's current SHA-256 is published", () => {
  it("GitHub release assets and Hugging Face files; nothing else", () => {
    expect(digestSource("https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_x.onnx"))
      .toEqual({ kind: "github", api: "https://api.github.com/repos/k2-fsa/sherpa-onnx/releases/tags/speaker-recongition-models", name: "3dspeaker_x.onnx" });
    expect(digestSource("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin"))
      .toEqual({ kind: "hf", api: "https://huggingface.co/api/models/ggerganov/whisper.cpp/paths-info/main", path: "ggml-small.bin" });
    expect(digestSource("https://github.com.evil.com/a/b/releases/download/t/f")).toBeNull();
    expect(digestSource("https://example.com/model.onnx")).toBeNull();
  });
});
