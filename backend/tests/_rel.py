"""Shared fakes for the reliability tests: no real STT/LLM provider is ever called, no API key is
read — every pooled upstream client is routed through an httpx.MockTransport."""
from __future__ import annotations

import httpx
import pytest

from app import proxy_gate
from app.config import set_runtime_overrides, settings
from app.providers import stt, upstream


class Recorder:
    """MockTransport handler: pops scripted responses/exceptions in order, records requests."""

    def __init__(self, *script):
        self.script = list(script)
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request):
        self.requests.append(request)
        if not self.script:
            raise AssertionError(f"unexpected upstream call: {request.method} {request.url}")
        item = self.script.pop(0)
        if isinstance(item, Exception):
            raise item
        if callable(item):
            return item(request)
        return item

    @property
    def calls(self) -> int:
        return len(self.requests)


def json_resp(status: int, body=None, headers=None) -> httpx.Response:
    return httpx.Response(status, json=body if body is not None else {}, headers=headers)


@pytest.fixture
def isolated(monkeypatch):
    """Block real network, zero backoff sleeps, clean breaker/gate/runtime state, fake keys only."""
    blocker = Recorder()  # empty script → any unexpected call fails the test
    upstream.set_transport(httpx.MockTransport(blocker))
    sleeps: list[float] = []

    async def fake_sleep(s):
        sleeps.append(s)

    monkeypatch.setattr(upstream, "_sleep", fake_sleep)
    stt.reset_breakers()
    proxy_gate.reset_state()
    upstream.reset_state()
    set_runtime_overrides({})
    for k, v in {"openai_api_key": "", "deepgram_api_key": "", "sarvam_api_key": "",
                 "proxy_shared_secret": "", "sutra_jwt_secret": ""}.items():
        monkeypatch.setattr(settings, k, v)
    yield sleeps
    upstream.set_transport(None)
    upstream.reset_state()
    stt.reset_breakers()
    proxy_gate.reset_state()
    set_runtime_overrides({})


def route(recorder: Recorder) -> None:
    upstream.set_transport(httpx.MockTransport(recorder))
