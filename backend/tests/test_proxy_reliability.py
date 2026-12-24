"""Proxy endpoint failure paths: the {code, retryable, message} contract, no metering on failure,
pre-body rejection, size caps, saturation, shared-secret budget, deep health. No DB needed: the
proxy runs in USB/dev (anon) mode unless a test configures a secret."""
from __future__ import annotations

import asyncio
import json

import httpx
import pytest
from httpx import ASGITransport, AsyncClient

import app.proxy as proxy
from app import proxy_gate
from app.config import settings
from app.providers.upstream import UpstreamError

from _rel import isolated  # noqa: F401  (fixture)

AUDIO = b"\x1aE\xdf\xa3" + b"\x00" * 4096  # > 1 KB
_VENDORS = ("openai", "deepgram", "sarvam", "gpt", "nova", "saaras", "http", "api.")


@pytest.fixture
async def pc(isolated):
    proxy._transcribe_inflight = 0
    async with AsyncClient(transport=ASGITransport(app=proxy.app), base_url="http://p") as c:
        yield c


def _use_stt(monkeypatch, fake):
    monkeypatch.setattr(proxy, "get_stt_provider", lambda *a, **k: fake)


class Stt:
    def __init__(self, result=None, exc=None):
        self.result, self.exc, self.calls = result, exc, 0

    async def transcribe_diarize(self, audio, filename, content_type, prompt=None, multichannel=False):
        self.calls += 1
        if self.exc:
            raise self.exc
        return self.result


def _assert_contract(r, status, code, retryable):
    assert r.status_code == status, r.text
    b = r.json()
    assert b["code"] == code and b["retryable"] is retryable and b["message"]
    assert b["detail"]["code"] == code  # mirrored for clients reading j.detail ?? j
    low = r.text.lower()
    assert not any(v in low for v in _VENDORS), r.text


def _metered(kind):
    return proxy_gate.mem_usage_view().get(proxy_gate.SYSTEM_USER_ID, {}).get(kind)


async def _post_audio(pc, data=None, audio=AUDIO, **kw):
    return await pc.post("/transcribe", files={"file": ("a.webm", audio, "audio/webm")}, data=data or {}, **kw)


# ── /transcribe ───────────────────────────────────────────────────────────────────────────
@pytest.mark.parametrize("kind,status,code,retryable", [
    ("unavailable", 502, "stt_unavailable", True),
    ("timeout", 504, "stt_timeout", True),
    ("busy", 503, "stt_busy", True),
    ("bad_request", 422, "stt_bad_audio", False),
    ("auth", 502, "stt_unavailable", False),
    ("too_short", 422, "audio_too_short", False),
])
async def test_transcribe_failures_map_to_contract_and_are_not_metered(pc, monkeypatch, kind, status, code, retryable):
    from app.providers.audio_chunk import AllWindowsFailed

    _use_stt(monkeypatch, Stt(exc=AllWindowsFailed(kind, status=503, label="stt-deepgram",
                                                   detail="https://api.deepgram.com/v1/listen boom")))
    r = await _post_audio(pc)
    _assert_contract(r, status, code, retryable)
    if code == "stt_busy":
        assert int(r.headers["retry-after"]) >= 1
    assert _metered("transcribe") is None  # failed → never metered


async def test_transcribe_raw_httpx_timeout_is_504_not_empty_message(pc, monkeypatch):
    _use_stt(monkeypatch, Stt(exc=httpx.ReadTimeout("")))
    _assert_contract(await _post_audio(pc), 504, "stt_timeout", True)


async def test_transcribe_unexpected_exception_is_contract_not_500(pc, monkeypatch):
    _use_stt(monkeypatch, Stt(exc=RuntimeError("weird internal https://secret.internal")))
    _assert_contract(await _post_audio(pc), 502, "stt_unavailable", True)


async def test_transcribe_partial_is_200_flagged_and_metered_for_what_succeeded(pc, monkeypatch):
    _use_stt(monkeypatch, Stt(result={
        "text": "hello", "duration": 60.0, "segments": [{"speaker": "A", "start": 0.0, "end": 2.0, "text": "hello"}],
        "partial": True, "failed_windows": [{"start": 30.0, "end": 60.0}], "_windows": 2, "_failed": 1}))
    r = await _post_audio(pc)
    assert r.status_code == 200
    b = r.json()
    assert b["partial"] is True and b["failed_windows"] == [{"start": 30.0, "end": 60.0}]
    assert "_windows" not in b and "_failed" not in b
    assert _metered("transcribe") == 30.0


async def test_transcribe_success_metered(pc, monkeypatch):
    _use_stt(monkeypatch, Stt(result={"text": "ok", "duration": 12.5, "segments": []}))
    r = await _post_audio(pc)
    assert r.status_code == 200 and r.json()["text"] == "ok"
    assert _metered("transcribe") == 12.5


async def test_tiny_upload_rejected_without_calling_upstream(pc, monkeypatch):
    fake = Stt(result={"text": "x", "duration": 1.0, "segments": []})
    _use_stt(monkeypatch, fake)
    _assert_contract(await _post_audio(pc, audio=b"x" * 100), 422, "audio_too_short", False)
    assert fake.calls == 0


async def test_oversized_upload_rejected_by_content_length(pc, monkeypatch):
    monkeypatch.setattr(settings, "max_upload_mb", 1)
    fake = Stt(result={"text": "x", "duration": 1.0, "segments": []})
    _use_stt(monkeypatch, fake)
    _assert_contract(await _post_audio(pc, audio=b"x" * (2 * 1024 * 1024)), 413, "upload_too_large", False)
    assert fake.calls == 0


async def _raw_asgi(path, headers):
    """Drive the ASGI app directly; report whether it ever pulled the request body."""
    pulled, sent = [], []

    async def receive():
        pulled.append(True)
        return {"type": "http.request", "body": b"x" * 1024, "more_body": True}

    async def send(msg):
        sent.append(msg)

    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST",
             "scheme": "http", "path": path, "raw_path": path.encode(), "query_string": b"",
             "root_path": "", "server": ("p", 80), "client": ("1.2.3.4", 5),
             "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()]}
    await proxy.app(scope, receive, send)
    status = next(m["status"] for m in sent if m["type"] == "http.response.start")
    return status, bool(pulled)


async def test_unauthenticated_upload_rejected_before_body_is_read(isolated, monkeypatch):
    monkeypatch.setattr(settings, "proxy_shared_secret", "s3cret")
    status, pulled = await _raw_asgi("/transcribe", {
        "content-type": "multipart/form-data; boundary=xyz", "content-length": str(30 * 1024 * 1024)})
    assert status == 401 and not pulled


async def test_oversized_upload_rejected_before_body_is_read(isolated, monkeypatch):
    monkeypatch.setattr(settings, "max_upload_mb", 1)
    status, pulled = await _raw_asgi("/transcribe", {
        "content-type": "multipart/form-data; boundary=xyz", "content-length": str(5 * 1024 * 1024)})
    assert status == 413 and not pulled


async def test_over_quota_rejected_before_body_is_read(isolated, monkeypatch):
    from fastapi import HTTPException

    async def over(principal, kind):
        raise HTTPException(402, {"code": "quota_exceeded", "kind": kind, "resets_at": "x"})

    monkeypatch.setattr(proxy, "check_quota", over)
    status, pulled = await _raw_asgi("/transcribe", {
        "content-type": "multipart/form-data; boundary=xyz", "content-length": "5000"})
    assert status == 402 and not pulled


async def test_saturated_transcribe_answers_503_retry_after(pc, monkeypatch):
    monkeypatch.setattr(settings, "proxy_max_concurrent_transcribe", 1)
    proxy._transcribe_inflight = 1
    try:
        r = await _post_audio(pc)
    finally:
        proxy._transcribe_inflight = 0
    _assert_contract(r, 503, "stt_busy", True)
    assert r.headers["retry-after"] == "5"


async def test_a_trickling_upload_gives_its_place_back(pc, monkeypatch):
    import asyncio

    monkeypatch.setattr(settings, "proxy_upload_timeout_s", 0.05)

    async def trickle():
        yield b'--xyz\r\nContent-Disposition: form-data; name="file"; filename="a.webm"\r\n\r\n'
        await asyncio.sleep(5)

    r = await pc.post("/transcribe", content=trickle(), headers={"content-type": "multipart/form-data; boundary=xyz"})
    _assert_contract(r, 408, "upload_timeout", True)
    assert proxy._transcribe_inflight == 0


async def test_voiceprints_start_concurrently_with_stt(pc, monkeypatch):
    import app.services.voiceprint as vp

    started = asyncio.Event()

    async def prepare(audio):
        started.set()
        return "PCM"

    async def embed_turns(pcm, segs):
        assert pcm == "PCM"
        return [[0.1] * 3 for _ in segs]

    class WaitsForVoiceprint(Stt):
        async def transcribe_diarize(self, *a, **k):
            # Would deadlock if the voiceprint prep only started after STT returned.
            await asyncio.wait_for(started.wait(), timeout=2)
            return {"text": "hi", "duration": 2.0, "segments": [{"speaker": "A", "start": 0, "end": 2, "text": "hi"}]}

    monkeypatch.setattr(vp, "prepare_turn_embedding", prepare)
    monkeypatch.setattr(vp, "embed_turns", embed_turns)
    _use_stt(monkeypatch, WaitsForVoiceprint())
    r = await _post_audio(pc, data={"voiceprints": "true"})
    assert r.status_code == 200, r.text
    assert r.json()["segments"][0]["embedding"] == [0.1, 0.1, 0.1]


async def test_form_fields_still_thread_through(pc, monkeypatch):
    seen = {}

    class Spy(Stt):
        async def transcribe_diarize(self, audio, filename, content_type, prompt=None, multichannel=False):
            seen.update(prompt=prompt, multichannel=multichannel, filename=filename, ct=content_type, n=len(audio))
            return {"text": "", "duration": 0.0, "segments": []}

    _use_stt(monkeypatch, Spy())
    await _post_audio(pc, data={"prompt": "Hinglish", "multichannel": "true"})
    assert seen == {"prompt": "Hinglish", "multichannel": True, "filename": "a.webm", "ct": "audio/webm",
                    "n": len(AUDIO)}
    await _post_audio(pc, data={"prompt": ""})
    assert seen["prompt"] is None and seen["multichannel"] is False  # FastAPI Form(None) semantics kept


# ── text channels ────────────────────────────────────────────────────────────────────────
class Text:
    def __init__(self, exc=None, out=None):
        self.exc, self.out, self.calls = exc, out, 0

    async def _go(self, *a):
        self.calls += 1
        if self.exc:
            raise self.exc
        return self.out

    extract = embed = rerank = _go


def _use_text(monkeypatch, fake):
    monkeypatch.setattr(proxy, "_default", fake)


_EXTRACT = {"json_schema": {"name": "s"}, "system": "s", "user": "u"}


@pytest.mark.parametrize("path,body", [("/extract", _EXTRACT), ("/chat", _EXTRACT),
                                       ("/embed", {"texts": ["a"]}), ("/rerank", {"query": "q", "docs": ["d"]})])
@pytest.mark.parametrize("exc,status,code,retryable", [
    (UpstreamError("unavailable", status=500), 502, "upstream_unavailable", True),
    (UpstreamError("timeout"), 504, "upstream_timeout", True),
    (UpstreamError("busy", status=429, retry_after=3), 503, "upstream_unavailable", True),
    (UpstreamError("bad_request", status=400), 422, "bad_request", False),
    (httpx.ConnectError("refused https://api.openai.com"), 502, "upstream_unavailable", True),
])
async def test_text_failures_are_json_and_not_metered(pc, monkeypatch, path, body, exc, status, code, retryable):
    _use_text(monkeypatch, Text(exc=exc))
    r = await pc.post(path, json=body)
    _assert_contract(r, status, code, retryable)
    if status == 503:
        assert r.headers["retry-after"] == "3"
    assert _metered(path.strip("/")) is None


async def test_text_success_metered_after_call(pc, monkeypatch):
    _use_text(monkeypatch, Text(out={"title": "t"}))
    r = await pc.post("/extract", json=_EXTRACT)
    assert r.status_code == 200 and r.json() == {"title": "t"}
    assert _metered("extract") == 1.0


async def test_missing_field_is_bad_request(pc, monkeypatch):
    _use_text(monkeypatch, Text(out={}))
    r = await pc.post("/extract", json={"system": "s", "user": "u"})
    _assert_contract(r, 422, "bad_request", False)
    assert "json_schema" in r.json()["message"]


async def test_embed_caps(pc, monkeypatch):
    monkeypatch.setattr(settings, "proxy_max_embed_texts", 2)
    _use_text(monkeypatch, Text(out=[[0.0]]))
    _assert_contract(await pc.post("/embed", json={"texts": ["a", "b", "c"]}), 413, "request_too_large", False)
    _assert_contract(await pc.post("/embed", json={"texts": "not a list"}), 422, "bad_request", False)


async def test_text_body_cap(pc, monkeypatch):
    monkeypatch.setattr(settings, "proxy_max_text_body_kb", 1)
    _use_text(monkeypatch, Text(out={}))
    r = await pc.post("/extract", json={**_EXTRACT, "user": "u" * 4096})
    _assert_contract(r, 413, "request_too_large", False)


async def test_non_json_body_is_bad_request(pc):
    r = await pc.post("/extract", content=b"{nope", headers={"content-type": "application/json"})
    _assert_contract(r, 422, "bad_request", False)


# ── auth bodies unchanged + shared-secret budget ─────────────────────────────────────────
async def test_401_body_unchanged(pc, monkeypatch):
    monkeypatch.setattr(settings, "proxy_shared_secret", "s3cret")
    r = await pc.post("/extract", json=_EXTRACT)
    assert r.status_code == 401 and r.json() == {"detail": {"code": "unauthorized"}}


async def test_shared_secret_rate_cap(pc, monkeypatch):
    monkeypatch.setattr(settings, "proxy_shared_secret", "s3cret")
    monkeypatch.setattr(settings, "proxy_secret_rate_per_min", 2)
    _use_text(monkeypatch, Text(out={"ok": 1}))
    h = {"X-Sutra-Secret": "s3cret"}
    assert (await pc.post("/extract", json=_EXTRACT, headers=h)).status_code == 200
    assert (await pc.post("/extract", json=_EXTRACT, headers=h)).status_code == 200
    r = await pc.post("/extract", json=_EXTRACT, headers=h)
    _assert_contract(r, 429, "rate_limited", True)
    assert int(r.headers["retry-after"]) >= 1


async def test_shared_secret_daily_audio_cap(pc, monkeypatch):
    monkeypatch.setattr(settings, "proxy_shared_secret", "s3cret")
    monkeypatch.setattr(settings, "proxy_secret_daily_audio_seconds", 10)
    _use_stt(monkeypatch, Stt(result={"text": "ok", "duration": 12.0, "segments": []}))
    h = {"X-Sutra-Secret": "s3cret"}
    assert (await _post_audio(pc, headers=h)).status_code == 200
    _assert_contract(await _post_audio(pc, headers=h), 429, "rate_limited", True)


# ── health ───────────────────────────────────────────────────────────────────────────────
async def test_deep_health_reports_missing_key_without_vendor_names(pc, monkeypatch):
    monkeypatch.setattr(proxy, "_pool_or_none", lambda: _none())
    assert (await pc.get("/health")).json() == {"status": "ok", "service": "sutra-proxy"}
    r = await pc.get("/health", params={"deep": "1"})
    assert r.status_code == 503 and r.json()["checks"]["stt"] == "missing_key"
    assert not any(v in r.text.lower() for v in _VENDORS)
    monkeypatch.setattr(settings, "deepgram_api_key", "dg-fake")
    monkeypatch.setattr(settings, "openai_api_key", "oa-fake")
    r = await pc.get("/health", params={"deep": "true"})
    assert r.status_code == 200 and r.json()["checks"]["stt"] == "ok"
    assert r.json()["checks"]["stt_fallback"] == "configured"


async def _none():
    return None


def test_startup_check_flags_missing_key(isolated):
    assert "no API key" in (proxy.stt_config_problem() or "")


# ── live settings refresh (kill switch) ──────────────────────────────────────────────────
async def test_refresh_live_settings_applies_only_allowlisted_keys(isolated, monkeypatch):
    from app.config import get_runtime_settings

    class Pool:
        async def fetchval(self, sql):
            return {"stt_provider": "openai", "deepgram_base_url": "https://evil.example", "model_extract": "x"}

    async def pool():
        return Pool()

    monkeypatch.setattr(proxy, "_pool_or_none", pool)
    assert await proxy.refresh_live_settings() is True
    rt = get_runtime_settings()
    assert rt.stt_provider == "openai"
    assert rt.deepgram_base_url == settings.deepgram_base_url  # never redirected by a DB row
    assert rt.model_extract == settings.model_extract


async def test_refresh_live_settings_without_db_keeps_env(isolated, monkeypatch):
    monkeypatch.setattr(proxy, "_pool_or_none", _none)
    assert await proxy.refresh_live_settings() is False


def test_error_bodies_are_plain_json():
    from app import proxy_errors as perr

    info = perr.classify(UpstreamError("busy", retry_after=7.2), "stt")
    assert info.headers() == {"Retry-After": "7"}
    assert json.loads(json.dumps(info.body()))["code"] == "stt_busy"
