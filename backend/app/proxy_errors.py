"""One error classifier for every proxy endpoint.

Every failure the app can act on comes back as JSON::

    {"code": "...", "retryable": true|false, "message": "<plain sentence>",
     "detail": {same three keys}}            # mirror: the client already reads `j.detail ?? j`

plus ``Retry-After`` when we know how long to wait. Messages never name a model or vendor (hard
product rule); the upstream status and a truncated upstream body are logged server-side only.
The existing 401 ``{"detail": {"code": ...}}`` and 402 ``quota_exceeded`` bodies are untouched
(they are raised as HTTPException by proxy_gate and never pass through here).

Contract (status, code, retryable):
  /transcribe   504 stt_timeout (yes) · 503 stt_busy (yes, Retry-After) · 502 stt_unavailable
                (yes; no when the server's own credentials are rejected) · 422 stt_bad_audio (no)
                · 422 audio_too_short (no) · 413 upload_too_large (no)
  text channels 504 upstream_timeout (yes) · 503 upstream_unavailable (yes, Retry-After, when
                rate-limited) · 502 upstream_unavailable (yes; no on rejected credentials)
                · 422 bad_request (no) · 413 request_too_large (no)
  any           429 rate_limited (yes, Retry-After) — shared-secret callers over their budget
"""
from __future__ import annotations

import logging
from dataclasses import dataclass

from fastapi.responses import JSONResponse

from .providers.upstream import UpstreamError, error_from_exception

log = logging.getLogger("sutra.proxy.errors")


@dataclass
class ErrorInfo:
    status: int
    code: str
    retryable: bool
    message: str
    retry_after: float | None = None

    def body(self) -> dict:
        b = {"code": self.code, "retryable": self.retryable, "message": self.message}
        return {**b, "detail": dict(b)}

    def headers(self) -> dict[str, str] | None:
        if self.retry_after is None:
            return None
        return {"Retry-After": str(max(1, int(round(self.retry_after))))}


class ProxyError(Exception):
    """Raised by endpoints for locally detected conditions (size caps, busy, validation)."""

    def __init__(self, info: ErrorInfo) -> None:
        super().__init__(info.code)
        self.info = info


def response(info: ErrorInfo) -> JSONResponse:
    return JSONResponse(status_code=info.status, content=info.body(), headers=info.headers())


# ── local conditions ─────────────────────────────────────────────────────────────────────
def upload_too_large(max_mb: int) -> ProxyError:
    return ProxyError(ErrorInfo(413, "upload_too_large", False,
                                f"This recording is too large to upload (limit {max_mb} MB)."))


def request_too_large(what: str) -> ProxyError:
    return ProxyError(ErrorInfo(413, "request_too_large", False, f"The request is too large ({what})."))


def audio_too_short() -> ProxyError:
    return ProxyError(ErrorInfo(422, "audio_too_short", False, "The recording is too short to transcribe."))


def upload_timeout() -> ProxyError:
    return ProxyError(ErrorInfo(408, "upload_timeout", True, "The upload took too long. Please try again."))


def bad_request(message: str) -> ProxyError:
    return ProxyError(ErrorInfo(422, "bad_request", False, message))


def stt_busy(retry_after: float = 5.0) -> ProxyError:
    return ProxyError(ErrorInfo(503, "stt_busy", True,
                                "Transcription is busy right now. Please try again in a moment.", retry_after))


def rate_limited(retry_after: float) -> ProxyError:
    return ProxyError(ErrorInfo(429, "rate_limited", True,
                                "Too many requests. Please wait a moment and try again.", retry_after))


# ── upstream failures ────────────────────────────────────────────────────────────────────
_DEFAULT_BUSY_WAIT_S = 5.0


def classify(exc: BaseException, channel: str) -> ErrorInfo:
    """Map any exception from an upstream call to the client contract. ``channel`` is "stt" for
    /transcribe, anything else for the text endpoints."""
    if isinstance(exc, ProxyError):
        return exc.info
    ue = exc if isinstance(exc, UpstreamError) else error_from_exception(exc, channel)
    stt = channel == "stt"
    log.warning("%s request failed: kind=%s upstream_status=%s label=%s detail=%s",
                channel, ue.kind, ue.status, ue.label, (ue.detail or "")[:300])
    k = ue.kind
    if k == "too_short":
        return audio_too_short().info if stt else bad_request("The request was rejected as invalid.").info
    if k == "bad_request":
        if stt:
            return ErrorInfo(422, "stt_bad_audio", False,
                             "This audio couldn't be processed. It may be corrupted or in an unsupported format.")
        return ErrorInfo(422, "bad_request", False, "The request was rejected as invalid.")
    if k == "timeout":
        if stt:
            return ErrorInfo(504, "stt_timeout", True, "Transcription took too long. Please try again.")
        return ErrorInfo(504, "upstream_timeout", True, "The request took too long. Please try again.")
    if k == "busy":
        wait = ue.retry_after if ue.retry_after is not None else _DEFAULT_BUSY_WAIT_S
        if stt:
            return ErrorInfo(503, "stt_busy", True,
                             "Transcription is busy right now. Please try again in a moment.", wait)
        return ErrorInfo(503, "upstream_unavailable", True,
                         "The service is busy right now. Please try again in a moment.", wait)
    if k == "auth":
        if stt:
            return ErrorInfo(502, "stt_unavailable", False,
                             "Transcription is unavailable on this server right now.")
        return ErrorInfo(502, "upstream_unavailable", False, "This feature is unavailable on this server right now.")
    # unavailable (5xx, connection, unparseable, everything else)
    if stt:
        return ErrorInfo(502, "stt_unavailable", True,
                         "Transcription is temporarily unavailable. Please try again shortly.", ue.retry_after)
    return ErrorInfo(502, "upstream_unavailable", True,
                     "The service is temporarily unavailable. Please try again shortly.", ue.retry_after)
