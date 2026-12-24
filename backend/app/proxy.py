"""Sutra intelligence proxy — CONTENT-stateless. Holds OUR OpenAI key server-side so the app works
out-of-the-box with zero key friction. No user content is ever stored. Audio hits ONLY /transcribe,
in-flight, and is never written to disk. The 4 text endpoints never receive audio.

Auth (docs/MONETIZATION-PLAN.md §5): per-user `Authorization: Bearer <JWT>` verified locally with
the control plane's SUTRA_JWT_SECRET; the legacy X-Sutra-Secret keeps working while
PROXY_ACCEPT_SHARED_SECRET is on; with nothing configured, USB/dev behavior is unchanged.
Every valuable call is metered to usage_events (durable, batched) — only AFTER it succeeded — and
gated by plan caps (402).

Failures come back as {"code", "retryable", "message"} JSON (see proxy_errors.py for the contract).

Run:  uvicorn app.proxy:app --host 0.0.0.0 --port 8787
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from contextlib import asynccontextmanager

import httpx
from fastapi import Depends, FastAPI, Header, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.datastructures import UploadFile

from . import proxy_errors as perr
from .config import get_runtime_settings, set_runtime_overrides, settings
from .providers import upstream
from .providers.audio_chunk import MIN_AUDIO_BYTES
from .providers.openai_provider import OpenAIProvider
from .providers.stt import breaker_open, fallback_name, get_stt_provider, provider_has_key
from .providers.upstream import UpstreamError
from .proxy_gate import (
    Principal,
    _pool_or_none,
    check_quota,
    check_secret_caps,
    flush_metering,
    get_snapshot,
    mem_usage_view,
    meter,
    record_secret_audio,
    require_user,
    start_flusher,
    stop_flusher,
)
from .ratelimit import _client_ip

log = logging.getLogger("sutra.proxy")

# Budget for one text-channel request (all retries); kept under the client's 180 s timeout.
_TEXT_DEADLINE_S = 170.0


# ── live runtime settings (the STT kill switch) ─────────────────────────────────────────
# Keys the proxy picks up from the runtime-settings DB row (settings.data) without a restart.
# Deliberately narrow: base URLs / keys are env-only so a DB row can never redirect audio.
_LIVE_KEYS = frozenset({
    "stt_provider", "stt_fallback_provider", "stt_breaker_threshold", "stt_breaker_cooldown_s",
    "deepgram_model", "deepgram_language", "deepgram_diarize",
    "sarvam_model", "sarvam_mode", "sarvam_language",
})


async def refresh_live_settings() -> bool:
    """Re-read the runtime-settings row and apply the allow-listed STT keys. Returns False (and
    keeps the current values) when the DB is absent/slow — env stays the fallback."""
    pool = await _pool_or_none()
    if pool is None:
        return False
    try:
        row = await asyncio.wait_for(pool.fetchval("SELECT data FROM settings WHERE id=1"),
                                     timeout=max(0.1, settings.proxy_db_timeout_s))
    except Exception as e:
        log.info("runtime settings refresh skipped: %s", type(e).__name__)
        return False
    data = row if isinstance(row, dict) else (json.loads(row) if isinstance(row, str) else {})
    live = {k: v for k, v in (data or {}).items() if k in _LIVE_KEYS}
    before = get_runtime_settings().stt_provider
    set_runtime_overrides(live)
    after = get_runtime_settings().stt_provider
    if before != after:
        log.warning("runtime STT provider changed: %s -> %s", before, after)
    return True


_refresher: asyncio.Task | None = None


async def _refresh_loop() -> None:
    while True:
        try:
            await refresh_live_settings()
        except Exception:  # the loop must never die
            log.exception("runtime settings refresh failed")
        await asyncio.sleep(max(5.0, settings.proxy_settings_refresh_s))


def stt_config_problem() -> str | None:
    """None when transcription can work; otherwise a short server-side reason."""
    name = (get_runtime_settings().stt_provider or "openai").lower()
    if provider_has_key(name):
        return None
    fb = fallback_name(name)
    if fb:
        return f"primary STT provider '{name}' has no API key — every request will use fallback '{fb}'"
    return f"STT provider '{name}' has no API key and no fallback is configured — /transcribe will fail"


@asynccontextmanager
async def lifespan(app: FastAPI):
    global _refresher
    problem = stt_config_problem()
    if problem:
        log.critical("STARTUP CHECK: %s", problem)  # loud; /health?deep=1 reports it too
    # Durable metering: batch-insert usage_events every few seconds (no-ops without a DB).
    start_flusher()
    if settings.proxy_settings_refresh_s > 0:
        _refresher = asyncio.create_task(_refresh_loop())
    try:
        yield
    finally:
        if _refresher is not None:
            _refresher.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await _refresher
            _refresher = None
        await stop_flusher()  # final drain — a clean shutdown loses no usage rows
        await upstream.aclose_clients()  # pooled keep-alive connections to the AI upstreams


app = FastAPI(title="Sutra Proxy", version="1.0.0", lifespan=lifespan)
# CORS: restrict to PROXY_ALLOWED_ORIGINS if set, else stay permissive "*" (USB/dev unchanged).
# X-Sutra-Secret + Authorization must be allowed explicitly so auth survives the browser preflight.
_origins = settings.proxy_allowed_origins_list or ["*"]
app.add_middleware(CORSMiddleware, allow_origins=_origins, allow_methods=["*"],
                   allow_headers=["*", "X-Sutra-Secret", "Authorization"], allow_credentials=False,
                   expose_headers=["Retry-After"])


# Backstops: anything an endpoint didn't classify still becomes the JSON contract, never a bare 500.
@app.exception_handler(perr.ProxyError)
async def _proxy_error(request: Request, exc: perr.ProxyError):
    return perr.response(exc.info)


@app.exception_handler(UpstreamError)
async def _upstream_error(request: Request, exc: UpstreamError):
    return perr.response(perr.classify(exc, "stt" if request.url.path == "/transcribe" else "text"))


@app.exception_handler(httpx.HTTPError)
async def _httpx_error(request: Request, exc: httpx.HTTPError):
    return perr.response(perr.classify(exc, "stt" if request.url.path == "/transcribe" else "text"))


_default = OpenAIProvider()


def _provider(byo_key: str | None) -> OpenAIProvider:
    # BYO-key is an OPTIONAL power-user/enterprise path (off by default, not in the demo flow):
    # if the client sends its own key we use it for that request only; otherwise our server key.
    if byo_key:
        p = OpenAIProvider()
        p._headers = {"Authorization": f"Bearer {byo_key}"}
        return p
    return _default


async def _db_reachable() -> bool:
    try:
        return (await asyncio.wait_for(_pool_or_none(), timeout=max(0.1, settings.proxy_db_timeout_s))) is not None
    except Exception:
        return False


@app.get("/health")
async def health(deep: bool = False):
    # No model or vendor names here — hard product rule against exposing which AI models are used.
    if not deep:
        return {"status": "ok", "service": "sutra-proxy"}
    rt = get_runtime_settings()
    name = (rt.stt_provider or "openai").lower()
    fb = fallback_name(name)
    stt_ok = provider_has_key(name)
    checks = {
        "stt": "ok" if stt_ok else ("missing_key_using_fallback" if fb else "missing_key"),
        "stt_fallback": "configured" if fb else "none",
        "stt_circuit": "open" if breaker_open(name) else "closed",
        "text": "ok" if provider_has_key("openai") or rt.ai_provider.lower() == "mock" else "missing_key",
        "db": "ok" if (await _db_reachable()) else "unavailable",
    }
    healthy = (stt_ok or fb) and checks["text"] == "ok"
    return JSONResponse(status_code=200 if healthy else 503,
                        content={"status": "ok" if healthy else "degraded", "service": "sutra-proxy",
                                 "checks": checks})


# ── request plumbing ─────────────────────────────────────────────────────────────────────
def _content_length(request: Request) -> int | None:
    v = request.headers.get("content-length")
    try:
        return int(v) if v is not None else None
    except ValueError:
        return None


def _limited(request: Request, cap: int, too_large: perr.ProxyError) -> Request:
    """A Request whose body stream aborts once more than ``cap`` bytes arrived (chunked uploads
    with no Content-Length can't sneak past the size cap)."""
    if not cap:
        return request
    seen = 0

    async def receive():
        nonlocal seen
        msg = await request.receive()
        if msg.get("type") == "http.request":
            seen += len(msg.get("body", b""))
            if seen > cap:
                raise too_large
        return msg

    return Request(request.scope, receive)


def _secret_gate(principal: Principal, request: Request, kind: str) -> None:
    wait = check_secret_caps(principal, _client_ip(request), kind)
    if wait is not None:
        raise perr.rate_limited(wait)


def _truthy(v) -> bool:
    return str(v or "").strip().lower() in ("1", "true", "yes", "on")


_transcribe_inflight = 0


@app.post("/transcribe")
async def transcribe(request: Request, principal: Principal = Depends(require_user),
                     x_openai_key: str | None = Header(None)):
    # Form fields: file (audio), prompt (the CLIENT's per-language transcription prompt; the proxy
    # forwards it), voiceprints (also return a per-TURN ECAPA embedding computed from the SAME
    # in-flight audio), multichannel (online-meeting stereo: ch0=mic→"Me", ch1=remotes).
    #
    # Everything that can reject the request runs BEFORE the body is read, so an unauthenticated
    # (dependency above), oversized or over-quota client doesn't upload 30 MB first.
    global _transcribe_inflight
    cap = settings.max_upload_bytes
    cl = _content_length(request)
    if cap and cl is not None and cl > cap:
        raise perr.upload_too_large(settings.max_upload_mb)
    await check_quota(principal, "transcribe")  # 402 (cached snapshot; DB lookup bounded, fails open)
    _secret_gate(principal, request, "transcribe")
    if _transcribe_inflight >= max(1, settings.proxy_max_concurrent_transcribe):
        raise perr.stt_busy(5.0)
    _transcribe_inflight += 1
    try:
        return await _transcribe(request, principal, x_openai_key, cap)
    finally:
        _transcribe_inflight -= 1


async def _transcribe(request: Request, principal: Principal, x_openai_key: str | None, cap: int):
    try:
        # Bounded: a client that trickles its upload must not keep a transcription place from others.
        form = await asyncio.wait_for(
            _limited(request, cap, perr.upload_too_large(settings.max_upload_mb)).form(max_files=1, max_fields=16),
            timeout=settings.proxy_upload_timeout_s)
    except perr.ProxyError:
        raise
    except (TimeoutError, asyncio.TimeoutError):
        raise perr.upload_timeout()
    except Exception as e:
        log.info("transcribe: unreadable form body: %s", type(e).__name__)
        raise perr.bad_request("The upload couldn't be read.")
    upload = form.get("file")
    if not isinstance(upload, UploadFile):
        await form.close()
        raise perr.bad_request("missing field: file")
    # FastAPI's Form(None) treated an empty string as "not sent"; keep that exact behaviour.
    prompt = form.get("prompt") or None
    voiceprints, multichannel = _truthy(form.get("voiceprints")), _truthy(form.get("multichannel"))
    filename, ctype = upload.filename or "audio", upload.content_type or "audio/webm"
    audio = await upload.read()  # in-flight ONLY — never persisted
    await form.close()
    if cap and len(audio) > cap:
        del audio
        raise perr.upload_too_large(settings.max_upload_mb)
    if len(audio) < MIN_AUDIO_BYTES:
        raise perr.audio_too_short()

    vp_task: asyncio.Task | None = None
    if voiceprints:
        # Decode + model warm-up don't depend on the transcript: overlap them with the STT call.
        from .services.voiceprint import prepare_turn_embedding

        vp_task = asyncio.create_task(prepare_turn_embedding(audio))
        vp_task.add_done_callback(lambda t: t.cancelled() or t.exception())  # never "unretrieved"
    try:
        # STT is pluggable (stt_provider: openai | deepgram | sarvam | mock) with a fallback chain;
        # the text channels stay on OpenAI. BYO key only applies to the openai STT path.
        stt = get_stt_provider(x_openai_key, with_fallback=True)
        with upstream.deadline(settings.stt_request_deadline_s):
            result = await asyncio.wait_for(
                stt.transcribe_diarize(audio, filename, ctype, prompt=prompt, multichannel=multichannel),
                timeout=settings.stt_request_deadline_s + 5.0)
    except Exception as e:
        if vp_task is not None:
            vp_task.cancel()
        info = perr.classify(e, "stt")
        return perr.response(info)  # nothing metered: the user got no transcript
    finally:
        del audio

    result = {k: v for k, v in result.items() if not str(k).startswith("_")}  # internal keys never leak
    segs = result.get("segments") or []
    # Meter audio SECONDS actually transcribed: provider duration (fallback: last segment end),
    # minus any windows that failed in a partial result.
    secs = float(result.get("duration") or 0.0)
    if not secs:
        secs = max((float(s.get("end") or 0.0) for s in segs), default=0.0)
    for w in result.get("failed_windows") or []:
        secs -= max(0.0, float(w.get("end", 0)) - float(w.get("start", 0)))
    secs = max(0.0, secs)
    meter(principal, "transcribe", amount=secs)
    record_secret_audio(principal, _client_ip(request), secs)

    if vp_task is not None:
        try:
            from .services.voiceprint import embed_turns

            pcm = await vp_task
            for seg, emb in zip(segs, await embed_turns(pcm, segs)):
                seg["embedding"] = emb  # 192-d list or null (short turns)
            meter(principal, "voiceprint")
        except Exception as e:
            log.warning("voiceprint embedding skipped: %s", e)  # never fail transcription over this
    return result


# ── text channels ────────────────────────────────────────────────────────────────────────
async def _read_json(request: Request) -> dict:
    cap = max(1, settings.proxy_max_text_body_kb) * 1024
    cl = _content_length(request)
    too_large = perr.request_too_large(f"limit {settings.proxy_max_text_body_kb} KB")
    if cl is not None and cl > cap:
        raise too_large
    raw = await _limited(request, cap, too_large).body()
    try:
        body = json.loads(raw or b"null")
    except (ValueError, UnicodeDecodeError):
        raise perr.bad_request("The request body must be JSON.")
    if not isinstance(body, dict):
        raise perr.bad_request("The request body must be a JSON object.")
    return body


def _require_fields(body: dict, *keys: str) -> None:
    for k in keys:
        if body.get(k) is None:
            raise perr.bad_request(f"missing field: {k}")


async def _gate(request: Request, principal: Principal, kind: str) -> None:
    """Quota (402) + shared-secret budget (429) — run BEFORE the body is read."""
    await check_quota(principal, kind)
    _secret_gate(principal, request, kind)


async def _text_call(principal: Principal, kind: str, call):
    """Upstream call (bounded, retried inside the provider) → meter only on success."""
    try:
        with upstream.deadline(_TEXT_DEADLINE_S):
            out = await call()
    except Exception as e:
        return perr.response(perr.classify(e, "text"))
    meter(principal, kind)  # after success: failed calls and client retries don't burn quota
    return out


async def _extract_like(request: Request, principal: Principal, x_openai_key: str | None, kind: str):
    await _gate(request, principal, kind)
    body = await _read_json(request)
    _require_fields(body, "json_schema", "system", "user")
    if not isinstance(body["json_schema"], dict) or not isinstance(body["system"], str) \
            or not isinstance(body["user"], str):
        raise perr.bad_request("json_schema must be an object; system and user must be strings")
    return await _text_call(principal, kind, lambda: _provider(x_openai_key).extract(
        body["json_schema"], body["system"], body["user"]))


@app.post("/extract")
async def extract(request: Request, principal: Principal = Depends(require_user),
                  x_openai_key: str | None = Header(None)):
    return await _extract_like(request, principal, x_openai_key, "extract")


@app.post("/chat")
async def chat(request: Request, principal: Principal = Depends(require_user),
               x_openai_key: str | None = Header(None)):
    return await _extract_like(request, principal, x_openai_key, "chat")


def _str_list(v, field: str, cap: int) -> list:
    if v is None:
        return []
    if not isinstance(v, list) or not all(x is None or isinstance(x, str) for x in v):
        raise perr.bad_request(f"{field} must be a list of strings")
    if len(v) > cap:
        raise perr.request_too_large(f"at most {cap} {field} per call")
    return v


@app.post("/embed")
async def embed(request: Request, principal: Principal = Depends(require_user),
                x_openai_key: str | None = Header(None)):
    await _gate(request, principal, "embed")
    body = await _read_json(request)
    texts = _str_list(body.get("texts", []), "texts", settings.proxy_max_embed_texts)

    async def call():
        return {"embeddings": await _provider(x_openai_key).embed(texts)}

    return await _text_call(principal, "embed", call)


@app.post("/rerank")
async def rerank(request: Request, principal: Principal = Depends(require_user),
                 x_openai_key: str | None = Header(None)):
    await _gate(request, principal, "rerank")
    body = await _read_json(request)
    docs = _str_list(body.get("docs", []), "docs", settings.proxy_max_rerank_docs)
    query = body.get("query", "")
    if not isinstance(query, str):
        raise perr.bad_request("query must be a string")

    async def call():
        return {"scores": await _provider(x_openai_key).rerank(query, [d or "" for d in docs])}

    return await _text_call(principal, "rerank", call)


@app.get("/usage")
async def usage(principal: Principal = Depends(require_user)) -> dict:
    """Per-user month-to-date usage + plan caps (Settings → Account reads this). Falls back to the
    in-memory demo counters for legacy shared-secret / USB-dev callers."""
    if principal.gated and principal.user_id:
        await flush_metering()  # show the freshest numbers, not up to 5s stale
        snap = await get_snapshot(principal.user_id, fresh=True)
        if snap is None:
            return {"available": False}  # control-plane DB not reachable from this proxy
        return {"available": True, **snap}
    return mem_usage_view()
