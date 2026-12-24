"""STT reliability: chunker failure semantics + edge cases, provider fallback chain, circuit
breaker, timeout scaling. Fakes only — no real provider, no key."""
from __future__ import annotations

import shutil
import subprocess
import wave

import pytest

import app.providers.audio_chunk as ac
from app.config import set_runtime_overrides, settings
from app.providers import stt
from app.providers.audio_chunk import (
    AllWindowsFailed,
    plan_slices,
    plan_windows,
    stitch,
    stt_timeout,
    transcribe_chunked,
)
from app.providers.stt import DeepgramStt, FallbackStt, OpenAiStt, SarvamStt, get_stt_provider
from app.providers.upstream import UpstreamError

from _rel import isolated  # noqa: F401  (fixture)

_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


async def _immediate(v):
    return v


def _seg(text, start=0.0, end=1.0, spk="A"):
    return {"speaker": spk, "start": start, "end": end, "text": text}


def _out(text, segs=None, dur=1.0):
    return {"text": text, "duration": dur, "segments": segs if segs is not None else [_seg(text)]}


def _force_windows(monkeypatch, dur, wins):
    """Make transcribe_chunked take the multi-window path with the given (start, len, own_a, own_b)."""
    monkeypatch.setattr(ac, "_HAVE_FFMPEG", True)
    monkeypatch.setattr(ac, "_MIN_BYTES_PER_S", 0)
    monkeypatch.setattr(ac.asyncio, "to_thread",
                        lambda fn, *a, **k: _immediate((dur, [(*w, b"wav%d" % i) for i, w in enumerate(wins)])))


# ── window planning ──────────────────────────────────────────────────────────────────────
def test_plan_windows_never_leaves_a_sliver_tail():
    wins = plan_windows(56.2, [], 28.0, 9.8)  # used to end with a 0.2 s window
    assert min(length for _, length in wins) >= 2.0
    assert abs(sum(length for _, length in wins) - 56.2) < 1e-3
    assert all(length <= 28.1 for _, length in wins)


def test_plan_slices_overlap_only_at_hard_cuts_and_fits_cap():
    sl = plan_slices(100.0, [], 28.0, 9.8, overlap=1.0)
    assert sl[0][0] == 0.0
    for (s, ln, a, b) in sl:
        assert ln <= 28.0 + 1e-6
        assert s <= a  # starts at (or before, when overlapped) the region it owns
    for (_, _, _, b), (s2, _, a2, _) in zip(sl, sl[1:]):
        assert a2 == b and abs((b - s2) - 1.0) < 1e-6  # 1 s overlap after every hard cut
    assert sl[-1][3] == 100.0
    # Silence-aligned cut → no overlap needed.
    sl2 = plan_slices(60.0, [25.0, 50.0], 28.0, 9.8, overlap=1.0)
    assert sl2[1][0] == sl2[1][2] == 25.0


def test_stitch_dedupes_overlap_region_and_boundary_words():
    owned = {0: (0.0, 27.0), 1: (27.0, 50.0)}
    results = [
        (0, 0.0, _out("we should ship the release", [_seg("we should ship the release", 20.0, 27.0)]), None),
        # window 1 starts 1 s early (26.0): its first turn repeats the words at the cut
        (1, 26.0, _out("the release tomorrow morning", [_seg("the release tomorrow morning", 0.0, 6.0),
                                                       _seg("dup", 0.0, 0.8)]), None),
    ]
    out = stitch(results, 50.0, owned)
    texts = [s["text"] for s in out["segments"]]
    assert texts == ["we should ship the release", "tomorrow morning"]  # overlap words + dup dropped
    assert out["text"] == "we should ship the release tomorrow morning"


def test_stitch_keeps_untimed_segments():
    owned = {0: (0.0, 27.0), 1: (27.0, 50.0)}
    results = [(0, 0.0, _out("a", [_seg("a", 0.0, 0.0)]), None), (1, 26.0, _out("b", [_seg("b", 0.0, 0.0)]), None)]
    assert [s["text"] for s in stitch(results, 50.0, owned)["segments"]] == ["a", "b"]


# ── chunker failure semantics ─────────────────────────────────────────────────────────────
async def test_all_windows_failed_raises_typed_error(monkeypatch):
    _force_windows(monkeypatch, 60.0, [(0.0, 30.0, 0.0, 30.0), (30.0, 30.0, 30.0, 60.0)])

    async def boom(audio, fn, ct, prompt):
        raise UpstreamError("timeout", label="t")

    with pytest.raises(AllWindowsFailed) as ei:
        await transcribe_chunked(boom, b"x", "f", "audio/webm", None, max_seconds=30, concurrency=2)
    assert ei.value.kind == "timeout"


async def test_partial_failure_retries_then_reports_failed_windows(monkeypatch):
    _force_windows(monkeypatch, 60.0, [(0.0, 30.0, 0.0, 30.0), (30.0, 30.0, 30.0, 60.0)])
    calls = {"w0": 0, "w1": 0}

    async def one(audio, fn, ct, prompt):
        key = "w0" if audio == b"wav0" else "w1"
        calls[key] += 1
        if key == "w1":
            raise UpstreamError("busy", label="t")
        return _out("hello", [_seg("hello", 0.0, 2.0)])

    out = await transcribe_chunked(one, b"x", "f", "audio/webm", None, max_seconds=30, concurrency=2)
    assert calls == {"w0": 1, "w1": 2}  # failed window retried exactly once
    assert out["partial"] is True and out["failed_windows"] == [{"start": 30.0, "end": 60.0}]
    assert not any(k.startswith("_") for k in out)
    assert out["text"] == "hello"


async def test_partial_failure_recovered_by_window_retry(monkeypatch):
    _force_windows(monkeypatch, 60.0, [(0.0, 30.0, 0.0, 30.0), (30.0, 30.0, 30.0, 60.0)])
    seen = []

    async def one(audio, fn, ct, prompt):
        seen.append(audio)
        if audio == b"wav1" and seen.count(b"wav1") == 1:
            raise UpstreamError("unavailable", label="t")
        return _out("ok", [_seg("ok", 0.0, 2.0)])

    out = await transcribe_chunked(one, b"x", "f", "audio/webm", None, max_seconds=30, concurrency=2)
    assert "partial" not in out and out["text"] == "ok ok"


async def test_timed_out_window_not_resent(monkeypatch):
    _force_windows(monkeypatch, 60.0, [(0.0, 30.0, 0.0, 30.0), (30.0, 30.0, 30.0, 60.0)])
    n = {"w1": 0}

    async def one(audio, fn, ct, prompt):
        if audio == b"wav1":
            n["w1"] += 1
            raise UpstreamError("timeout", label="t")
        return _out("ok")

    out = await transcribe_chunked(one, b"x", "f", "audio/webm", None, max_seconds=30, concurrency=2)
    assert n["w1"] == 1 and out["partial"] is True


async def test_window_seconds_drive_the_timeout(monkeypatch):
    _force_windows(monkeypatch, 60.0, [(0.0, 30.0, 0.0, 30.0), (30.0, 30.0, 30.0, 60.0)])
    timeouts = []

    async def one(audio, fn, ct, prompt):
        timeouts.append(stt_timeout(len(audio)))
        return _out("ok")

    await transcribe_chunked(one, b"x", "f", "audio/webm", None, max_seconds=30, concurrency=2)
    assert timeouts == [45.0, 45.0]


def test_stt_timeout_scales_with_audio():
    tok = ac.window_seconds.set(90.0)
    try:
        assert stt_timeout(0) == 60.0
    finally:
        ac.window_seconds.reset(tok)
    tok = ac.window_seconds.set(180.0)
    try:
        assert stt_timeout(0) == 90.0
    finally:
        ac.window_seconds.reset(tok)
    assert stt_timeout(10_000_000) == 240.0  # unknown length → estimated from size, capped
    assert 45.0 <= stt_timeout(100) <= 60.0


async def test_small_upload_skips_probe(monkeypatch):
    monkeypatch.setattr(ac, "_HAVE_FFMPEG", True)

    def no_thread(*a, **k):
        raise AssertionError("probe must be skipped for small uploads")

    monkeypatch.setattr(ac.asyncio, "to_thread", no_thread)

    async def one(audio, fn, ct, prompt):
        return _out("fast")

    out = await transcribe_chunked(one, b"x" * 50_000, "f", "audio/webm", None, max_seconds=600, concurrency=1)
    assert out["text"] == "fast"


def test_run_has_a_timeout(monkeypatch):
    def slow(*a, **k):
        assert "timeout" in k
        raise subprocess.TimeoutExpired(a[0], k["timeout"])

    monkeypatch.setattr(ac.subprocess, "run", slow)
    rc, out, _ = ac._run(["ffmpeg"], timeout=1)
    assert rc == -1 and out == b""


# ── real ffmpeg (skipped when unavailable) ──────────────────────────────────────────────
def _tone(path, seconds, channels=1):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
                    "-ac", str(channels), "-ar", "16000", path], check=True)
    with open(path, "rb") as f:
        return f.read()


@pytest.mark.skipif(not _FFMPEG, reason="ffmpeg not installed")
async def test_probe_without_duration_header_decodes_to_find_length(monkeypatch, tmp_path):
    audio = _tone(str(tmp_path / "t.wav"), 70)
    monkeypatch.setattr(ac, "_probe_duration_file", lambda path: 0.0)  # browser WebM: "N/A"
    lengths = []

    async def one(a, fn, ct, prompt):
        lengths.append(ac.window_seconds.get())
        return _out("x", [_seg("x", 0.0, 1.0)])

    out = await transcribe_chunked(one, audio, "t", "audio/wav", None, max_seconds=28, concurrency=2)
    assert len(lengths) == 3 and all(l <= 28.0 for l in lengths)  # windowed, not one oversized pass
    assert abs(out["duration"] - 70.0) < 0.5


@pytest.mark.skipif(not _FFMPEG, reason="ffmpeg not installed")
async def test_too_short_audio_is_rejected_before_upstream(monkeypatch, tmp_path):
    audio = _tone(str(tmp_path / "s.wav"), 0.1)
    monkeypatch.setattr(ac, "_MIN_BYTES_PER_S", 0)

    async def one(*a):
        raise AssertionError("must not be called")

    with pytest.raises(UpstreamError) as ei:
        await transcribe_chunked(one, audio, "s", "audio/wav", None, max_seconds=28, concurrency=1)
    assert ei.value.kind == "too_short"


@pytest.mark.skipif(not _FFMPEG, reason="ffmpeg not installed")
def test_slice_keeps_stereo_when_multichannel(tmp_path):
    p = str(tmp_path / "st.wav")
    _tone(p, 3, channels=2)
    for ch in (1, 2):
        out = tmp_path / f"o{ch}.wav"
        out.write_bytes(ac._slice_wav(p, 0.0, 1.0, channels=ch))
        with wave.open(str(out)) as w:
            assert w.getnchannels() == ch


# ── fallback chain + circuit breaker ─────────────────────────────────────────────────────
class FakeStt:
    def __init__(self, *script):
        self.script = list(script)
        self.calls = 0

    async def transcribe_diarize(self, audio, filename, content_type, prompt=None, multichannel=False):
        self.calls += 1
        item = self.script.pop(0) if len(self.script) > 1 else self.script[0]
        if isinstance(item, Exception):
            raise item
        return item


async def test_fallback_on_transient_error(isolated):
    p, s = FakeStt(UpstreamError("timeout")), FakeStt(_out("from secondary"))
    out = await FallbackStt([("deepgram", p), ("openai", s)]).transcribe_diarize(b"a", "f", "audio/webm")
    assert out["text"] == "from secondary" and p.calls == 1 and s.calls == 1


async def test_fallback_on_bad_key(isolated):
    p, s = FakeStt(UpstreamError("auth", status=401)), FakeStt(_out("ok"))
    assert (await FallbackStt([("deepgram", p), ("openai", s)]).transcribe_diarize(b"a", "f", "x"))["text"] == "ok"


async def test_no_fallback_for_bad_audio(isolated):
    p, s = FakeStt(UpstreamError("bad_request", status=400)), FakeStt(_out("never"))
    with pytest.raises(UpstreamError) as ei:
        await FallbackStt([("deepgram", p), ("openai", s)]).transcribe_diarize(b"a", "f", "x")
    assert ei.value.kind == "bad_request" and s.calls == 0


async def test_empty_result_for_non_silent_audio_falls_back(isolated, monkeypatch):
    monkeypatch.setattr(stt, "is_silent", lambda a, ct: False)
    p, s = FakeStt(_out("", [])), FakeStt(_out("words"))
    assert (await FallbackStt([("deepgram", p), ("openai", s)]).transcribe_diarize(b"a", "f", "x"))["text"] == "words"


async def test_empty_result_for_silent_audio_is_returned(isolated, monkeypatch):
    monkeypatch.setattr(stt, "is_silent", lambda a, ct: True)
    p, s = FakeStt(_out("", [])), FakeStt(_out("never"))
    out = await FallbackStt([("deepgram", p), ("openai", s)]).transcribe_diarize(b"a", "f", "x")
    assert out["text"] == "" and s.calls == 0


async def test_only_the_last_provider_retries_timeouts_in_place(isolated):
    from app.providers.upstream import stt_retry_timeouts

    seen = []

    class Spy(FakeStt):
        async def transcribe_diarize(self, *a, **k):
            seen.append(stt_retry_timeouts.get())
            return await super().transcribe_diarize(*a, **k)

    await FallbackStt([("deepgram", Spy(UpstreamError("timeout"))), ("openai", Spy(_out("x")))]
                      ).transcribe_diarize(b"a", "f", "x")
    assert seen == [False, True]


async def test_circuit_breaker_opens_and_half_opens(isolated, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(stt.time, "monotonic", lambda: clock[0])
    p, s = FakeStt(UpstreamError("unavailable", status=503)), FakeStt(_out("fb"))
    chain = FallbackStt([("deepgram", p), ("openai", s)])
    for _ in range(3):
        await chain.transcribe_diarize(b"a", "f", "x")
    assert p.calls == 3
    await chain.transcribe_diarize(b"a", "f", "x")  # breaker open: primary skipped, no timeout paid
    assert p.calls == 3 and s.calls == 4
    clock[0] += settings.stt_breaker_cooldown_s + 1  # cooldown over → one trial call
    p.script = [_out("primary back")]
    assert (await chain.transcribe_diarize(b"a", "f", "x"))["text"] == "primary back"
    assert stt.breaker_open("deepgram") == 0


async def test_all_providers_short_circuited_fails_fast(isolated, monkeypatch):
    p = FakeStt(UpstreamError("unavailable"))
    chain = FallbackStt([("deepgram", p)])
    for _ in range(3):
        with pytest.raises(UpstreamError):
            await chain.transcribe_diarize(b"a", "f", "x")
    with pytest.raises(UpstreamError) as ei:
        await chain.transcribe_diarize(b"a", "f", "x")
    assert p.calls == 3 and ei.value.retry_after and ei.value.retry_after > 0


def _chain_names(prov):
    return [n for n, _ in prov.chain]


def test_fallback_selection(isolated, monkeypatch):
    monkeypatch.setattr(settings, "deepgram_api_key", "dg-fake")
    monkeypatch.setattr(settings, "openai_api_key", "oa-fake")
    set_runtime_overrides({"stt_provider": "deepgram"})
    assert _chain_names(get_stt_provider(with_fallback=True)) == ["deepgram", "openai"]
    set_runtime_overrides({"stt_provider": "openai"})
    assert _chain_names(get_stt_provider(with_fallback=True)) == ["openai", "deepgram"]
    set_runtime_overrides({"stt_provider": "deepgram", "stt_fallback_provider": "none"})
    assert _chain_names(get_stt_provider(with_fallback=True)) == ["deepgram"]
    set_runtime_overrides({"stt_provider": "sarvam", "stt_fallback_provider": "openai"})
    # sarvam has no key → skipped outright; explicit secondary used
    assert _chain_names(get_stt_provider(with_fallback=True)) == ["openai"]
    # without with_fallback the factory still returns the bare provider (unchanged contract)
    set_runtime_overrides({"stt_provider": "deepgram"})
    assert isinstance(get_stt_provider(), DeepgramStt)


def test_no_second_key_means_no_fallback(isolated, monkeypatch):
    monkeypatch.setattr(settings, "deepgram_api_key", "dg-fake")
    set_runtime_overrides({"stt_provider": "deepgram"})
    assert _chain_names(get_stt_provider(with_fallback=True)) == ["deepgram"]


def test_byo_key_counts_for_openai_fallback(isolated, monkeypatch):
    monkeypatch.setattr(settings, "deepgram_api_key", "dg-fake")
    set_runtime_overrides({"stt_provider": "deepgram"})
    prov = get_stt_provider("byo-key", with_fallback=True)
    assert _chain_names(prov) == ["deepgram", "openai"] and isinstance(prov.chain[1][1], OpenAiStt)


async def test_one_users_own_key_never_trips_the_breaker_for_others(isolated):
    from app.providers.stt import FallbackStt, breaker_open

    class Busy:
        async def transcribe_diarize(self, *a, **k):
            raise UpstreamError("busy", label="stt-openai")

    class Fine:
        async def transcribe_diarize(self, *a, **k):
            return {"text": "hi", "duration": 1.0, "segments": []}

    for _ in range(10):  # their account is out of quota
        with pytest.raises(UpstreamError):
            await FallbackStt([("openai", Busy())], byo=True).transcribe_diarize(b"a", "f.wav", "audio/wav")
    assert not breaker_open("openai")
    out = await FallbackStt([("openai", Fine())], byo=True).transcribe_diarize(b"a", "f.wav", "audio/wav")
    assert out["text"] == "hi"


# ── adapters on the shared retry helper ──────────────────────────────────────────────────
async def test_deepgram_adapter_retries_and_types_errors(isolated, monkeypatch):
    from _rel import Recorder, json_resp, route

    monkeypatch.setattr(settings, "deepgram_api_key", "dg-fake")
    ok = {"metadata": {"duration": 1.0}, "results": {"channels": [{"alternatives": [{"transcript": "hi"}]}]}}
    rec = Recorder(json_resp(503), json_resp(200, ok))
    route(rec)
    out = await DeepgramStt().transcribe_diarize(b"a" * 100, "f.webm", "audio/webm")
    assert out["text"] == "hi" and rec.calls == 2
    route(Recorder(json_resp(401)))
    with pytest.raises(UpstreamError) as ei:
        await DeepgramStt().transcribe_diarize(b"a" * 100, "f.webm", "audio/webm")
    assert ei.value.kind == "auth"


async def test_sarvam_adapter_timeout_is_typed(isolated, monkeypatch):
    import httpx
    from _rel import Recorder, route

    monkeypatch.setattr(settings, "sarvam_api_key", "sv-fake")
    route(Recorder(*[httpx.ReadTimeout("slow")] * 3))
    with pytest.raises(UpstreamError) as ei:
        await SarvamStt()._transcribe_one(b"a" * 100, "f.wav", "audio/wav")
    assert ei.value.kind == "timeout"
