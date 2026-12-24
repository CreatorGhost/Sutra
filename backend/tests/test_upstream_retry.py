"""Shared retry helper + pooled clients + the OpenAI text/STT adapter on top of them."""
from __future__ import annotations

import httpx
import pytest

from app.providers import upstream
from app.providers.openai_provider import OpenAIProvider
from app.providers.upstream import UpstreamError, request_with_retry

from _rel import Recorder, isolated, json_resp, route  # noqa: F401  (fixture import)

BASE = "https://upstream.test"


async def _call(rec, **kw):
    route(rec)
    return await request_with_retry(upstream.get_client(BASE), "POST", "/x", label="t", timeout=5, **kw)


async def test_retries_503_then_succeeds(isolated):
    rec = Recorder(json_resp(503), json_resp(200, {"ok": 1}))
    r = await _call(rec)
    assert r.status_code == 200 and rec.calls == 2
    assert len(isolated) == 1  # one jittered backoff sleep


@pytest.mark.parametrize("status", [429, 502, 503, 504])
async def test_retryable_statuses(isolated, status):
    rec = Recorder(json_resp(status), json_resp(status), json_resp(200))
    assert (await _call(rec)).status_code == 200 and rec.calls == 3


async def test_honours_retry_after(isolated):
    rec = Recorder(json_resp(429, headers={"Retry-After": "2"}), json_resp(200))
    await _call(rec)
    assert isolated == [2.0]


async def test_long_retry_after_is_not_waited_out(isolated):
    rec = Recorder(json_resp(429, headers={"Retry-After": "120"}))
    with pytest.raises(UpstreamError) as ei:
        await _call(rec)
    assert ei.value.kind == "busy" and ei.value.retry_after == 120 and rec.calls == 1


@pytest.mark.parametrize("status", [400, 401, 402, 403])
async def test_never_retries_client_errors(isolated, status):
    rec = Recorder(json_resp(status))
    r = await _call(rec)
    assert r.status_code == status and rec.calls == 1 and isolated == []


async def test_timeouts_retried_then_typed(isolated):
    rec = Recorder(*[httpx.ReadTimeout("slow")] * 3)
    with pytest.raises(UpstreamError) as ei:
        await _call(rec, attempts=3)
    assert ei.value.kind == "timeout" and rec.calls == 3


async def test_timeouts_not_retried_when_disabled(isolated):
    rec = Recorder(httpx.ReadTimeout("slow"))
    with pytest.raises(UpstreamError) as ei:
        await _call(rec, retry_timeouts=False)
    assert ei.value.kind == "timeout" and rec.calls == 1


async def test_connect_errors_retried_then_unavailable(isolated):
    rec = Recorder(httpx.ConnectError("refused"), httpx.ConnectError("refused"))
    with pytest.raises(UpstreamError) as ei:
        await _call(rec, attempts=2)
    assert ei.value.kind == "unavailable" and rec.calls == 2


async def test_deadline_stops_further_attempts(isolated):
    rec = Recorder(json_resp(503), json_resp(200))
    with upstream.deadline(0.5):  # less than the 1s minimum headroom for another attempt
        with pytest.raises(UpstreamError):
            await _call(rec)
    assert rec.calls <= 1


async def test_pooled_client_is_reused(isolated):
    assert upstream.get_client(BASE) is upstream.get_client(BASE)
    assert upstream.get_client(BASE) is not upstream.get_client("https://other.test")


# ── OpenAI adapter ───────────────────────────────────────────────────────────────────────
def _completion(content):
    return json_resp(200, {"choices": [{"message": {"content": content}, "finish_reason": "stop"}]})


async def test_extract_retries_once_on_empty_completion(isolated):
    rec = Recorder(_completion(""), _completion('{"a": 1}'))
    route(rec)
    assert await OpenAIProvider().extract({"name": "s"}, "sys", "usr") == {"a": 1}
    assert rec.calls == 2


async def test_extract_twice_empty_is_unavailable(isolated):
    rec = Recorder(_completion(None), _completion(""))
    route(rec)
    with pytest.raises(UpstreamError) as ei:
        await OpenAIProvider().extract({"name": "s"}, "sys", "usr")
    assert ei.value.kind == "unavailable"


async def test_extract_400_is_bad_request_not_retried(isolated):
    rec = Recorder(json_resp(400, {"error": {"message": "context length"}}))
    route(rec)
    with pytest.raises(UpstreamError) as ei:
        await OpenAIProvider().extract({"name": "s"}, "sys", "usr")
    assert ei.value.kind == "bad_request" and rec.calls == 1


async def test_byo_key_sent_per_request_not_baked_into_pool(isolated):
    rec = Recorder(json_resp(200, {"data": [{"index": 0, "embedding": [0.1]}]}),
                   json_resp(200, {"data": [{"index": 0, "embedding": [0.2]}]}))
    route(rec)
    byo = OpenAIProvider()
    byo._headers = {"Authorization": "Bearer user-key"}
    await byo.embed(["a"])
    await OpenAIProvider().embed(["b"])
    assert rec.requests[0].headers["authorization"] == "Bearer user-key"
    assert rec.requests[1].headers["authorization"] != "Bearer user-key"


async def test_transcribe_400_drop_param_path_still_works(isolated):
    rec = Recorder(json_resp(400, {"error": {"message": "chunking_strategy not supported"}}),
                   json_resp(200, {"text": "hi", "duration": 1.0, "segments": []}))
    route(rec)
    out = await OpenAIProvider().transcribe_diarize(b"a" * 10, "a.wav", "audio/wav", timeout=10)
    assert out["text"] == "hi" and rec.calls == 2
