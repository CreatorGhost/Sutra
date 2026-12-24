"""Shared plumbing for every upstream AI call (STT + text channels).

  * ``UpstreamError`` — one typed failure the proxy can classify into an actionable client error.
  * ``request_with_retry`` — 2-3 attempts with jittered exponential backoff on 429/5xx/timeouts/
    connection errors, honouring ``Retry-After``; never retries 400/401/402/403.
  * ``get_client`` — ONE pooled ``httpx.AsyncClient`` per upstream base URL (keep-alive: no fresh
    TCP+TLS handshake per call). Closed by the proxy lifespan via ``aclose_clients``.
  * ``slot`` — process-wide semaphores per provider (rate limits are per account, not per request).

Upstream status codes and (truncated) bodies are logged here, server-side only. Nothing in this
module ever builds a client-facing message.
"""
from __future__ import annotations

import asyncio
import contextlib
import contextvars
import logging
import random
import time

import httpx

log = logging.getLogger("sutra.upstream")

# kind → what went wrong, independent of which channel it happened on:
#   timeout      upstream didn't answer in time
#   unavailable  5xx / connection refused / reset / unparseable answer
#   busy         429 rate-limited
#   auth         401/402/403/404 — OUR key (or a BYO key) is bad, revoked or out of credit, or the
#                configured endpoint/model doesn't exist
#   bad_request  400/413/415/422 — the upstream rejected the input itself
TRANSIENT_KINDS = frozenset({"timeout", "unavailable", "busy"})
RETRY_STATUSES = frozenset({429, 500, 502, 503, 504})
_NEVER_RETRY = frozenset({400, 401, 402, 403})
_MAX_RETRY_AFTER_S = 10.0  # a longer Retry-After isn't waited out in-request; we surface "busy"


class UpstreamError(Exception):
    def __init__(self, kind: str, *, status: int | None = None, retry_after: float | None = None,
                 label: str = "", detail: str = "") -> None:
        super().__init__(f"{label or 'upstream'} {kind}" + (f" ({status})" if status else ""))
        self.kind = kind
        self.status = status
        self.retry_after = retry_after
        self.label = label
        self.detail = detail  # server-side diagnostics only — never sent to the client

    @property
    def transient(self) -> bool:
        return self.kind in TRANSIENT_KINDS


def kind_for_status(status: int) -> str:
    if status == 429:
        return "busy"
    if status in (401, 402, 403, 404):
        # Our key/plan/config is wrong (404 = bad base URL or model name): a server-side problem
        # the client can't fix by retrying, but another provider may still work.
        return "auth"
    if status in (400, 409, 413, 415, 422):
        return "bad_request"
    return "unavailable"


def parse_retry_after(value: str | None) -> float | None:
    if not value:
        return None
    try:
        return max(0.0, float(value.strip()))
    except ValueError:
        pass
    try:  # HTTP-date form
        from email.utils import parsedate_to_datetime

        import datetime as dt

        when = parsedate_to_datetime(value)
        return max(0.0, (when - dt.datetime.now(when.tzinfo or dt.timezone.utc)).total_seconds())
    except Exception:
        return None


def error_from_response(resp: httpx.Response, label: str) -> UpstreamError:
    body = ""
    try:
        body = resp.text[:300]
    except Exception:
        pass
    log.warning("%s upstream HTTP %s: %s", label, resp.status_code, body)
    return UpstreamError(kind_for_status(resp.status_code), status=resp.status_code,
                         retry_after=parse_retry_after(resp.headers.get("retry-after")),
                         label=label, detail=body)


def error_from_exception(e: BaseException, label: str) -> UpstreamError:
    if isinstance(e, UpstreamError):
        return e
    if isinstance(e, (httpx.TimeoutException, asyncio.TimeoutError, TimeoutError)):
        log.warning("%s upstream timeout: %s", label, type(e).__name__)
        return UpstreamError("timeout", label=label, detail=type(e).__name__)
    if isinstance(e, httpx.HTTPStatusError) and e.response is not None:
        return error_from_response(e.response, label)
    log.warning("%s upstream failure: %s", label, repr(e)[:200])
    return UpstreamError("unavailable", label=label, detail=repr(e)[:200])


# ── deadline (per request, propagated via contextvars into gathered window tasks) ─────────────
_deadline: contextvars.ContextVar[float | None] = contextvars.ContextVar("sutra_upstream_deadline", default=None)


def remaining() -> float | None:
    d = _deadline.get()
    return None if d is None else d - time.monotonic()


@contextlib.contextmanager
def deadline(seconds: float | None):
    """Bound everything inside (all attempts, windows, fallbacks) to ``seconds`` from now. Nested
    deadlines only ever tighten."""
    if not seconds or seconds <= 0:
        yield
        return
    new = time.monotonic() + seconds
    cur = _deadline.get()
    token = _deadline.set(new if cur is None else min(cur, new))
    try:
        yield
    finally:
        _deadline.reset(token)


# Whether an STT adapter should retry a TIMED-OUT call in place. The fallback chain turns this off
# for every provider except the last one, so a stalled primary hands over to the secondary instead
# of burning the request budget re-uploading to the provider that just stalled.
stt_retry_timeouts: contextvars.ContextVar[bool] = contextvars.ContextVar("sutra_stt_retry_timeouts", default=True)


def bounded_timeout(t: float) -> float:
    """Per-attempt timeout clipped to the remaining request budget (minimum 1s)."""
    r = remaining()
    return t if r is None else max(1.0, min(t, r))


# ── retry ───────────────────────────────────────────────────────────────────────────────
_sleep = asyncio.sleep  # test seam
BACKOFF_BASE_S = 0.5
BACKOFF_CAP_S = 4.0


def _backoff(attempt: int) -> float:
    # full jitter: uniform(0, min(cap, base * 2^attempt)), floor 0.1s
    return max(0.1, random.uniform(0, min(BACKOFF_CAP_S, BACKOFF_BASE_S * (2 ** attempt))))


async def request_with_retry(client: httpx.AsyncClient, method: str, url: str, *, label: str,
                             timeout: float, attempts: int = 3, retry_timeouts: bool = True,
                             **kwargs) -> httpx.Response:
    """Send with retries. Returns the response for any non-retryable status (caller decides —
    e.g. OpenAI's 400-drop-a-param path); raises ``UpstreamError`` once retryable failures are
    exhausted or the request deadline leaves no room for another attempt."""
    last: UpstreamError | None = None
    for attempt in range(max(1, attempts)):
        rem = remaining()
        if rem is not None and rem <= 1.0:
            break
        t = bounded_timeout(timeout)
        try:
            resp = await client.request(method, url, timeout=httpx.Timeout(t, connect=min(10.0, t)), **kwargs)
        except httpx.TimeoutException as e:
            last = error_from_exception(e, label)
            if not retry_timeouts:
                raise last
        except httpx.TransportError as e:  # connect refused/reset, protocol errors
            last = error_from_exception(e, label)
        else:
            if resp.status_code < 400 or resp.status_code not in RETRY_STATUSES:
                return resp
            last = error_from_response(resp, label)
            if last.retry_after is not None and last.retry_after > _MAX_RETRY_AFTER_S:
                raise last  # don't hold a client connection for a long upstream back-off
        if attempt + 1 >= attempts:
            break
        wait = last.retry_after if last.retry_after is not None else _backoff(attempt)
        rem = remaining()
        if rem is not None and wait >= rem - 1.0:
            break
        log.info("%s: retrying after %s (attempt %d/%d, wait %.1fs)", label, last.kind, attempt + 2, attempts, wait)
        await _sleep(wait)
    raise last or UpstreamError("timeout", label=label, detail="deadline exhausted")


def raise_for_status(resp: httpx.Response, label: str) -> None:
    if resp.status_code >= 400:
        raise error_from_response(resp, label)


def json_or_raise(resp: httpx.Response, label: str):
    try:
        return resp.json()
    except Exception as e:
        log.warning("%s upstream sent unparseable body: %s", label, repr(e)[:160])
        raise UpstreamError("unavailable", status=resp.status_code, label=label, detail="bad json")


# ── loop-local registries (pooled clients, semaphores) ──────────────────────────────────
# asyncio primitives and httpx pools are bound to the loop they're first used on. Production has
# one loop for the process lifetime; tests get a fresh loop per test — so key everything by loop.
_clients: dict[tuple[int, str], httpx.AsyncClient] = {}
_sems: dict[tuple[int, str], asyncio.Semaphore] = {}
_transport: httpx.AsyncBaseTransport | None = None  # test seam (httpx.MockTransport)


def _loop_id() -> int:
    try:
        return id(asyncio.get_running_loop())
    except RuntimeError:
        return 0


def get_client(base_url: str) -> httpx.AsyncClient:
    key = (_loop_id(), base_url)
    c = _clients.get(key)
    if c is None or c.is_closed:
        # Drop clients from dead loops (tests) — they can't be closed from here.
        for k in [k for k in _clients if k[0] != key[0]]:
            _clients.pop(k, None)
        kw = {"transport": _transport} if _transport is not None else {}
        c = httpx.AsyncClient(base_url=base_url, timeout=60.0,
                              limits=httpx.Limits(max_connections=64, max_keepalive_connections=16,
                                                  keepalive_expiry=60.0), **kw)
        _clients[key] = c
    return c


async def aclose_clients() -> None:
    lid = _loop_id()
    for k in list(_clients):
        c = _clients.pop(k)
        if k[0] == lid:
            with contextlib.suppress(Exception):
                await c.aclose()


def set_transport(transport: httpx.AsyncBaseTransport | None) -> None:
    """Test hook: route every pooled client through ``transport`` (e.g. httpx.MockTransport)."""
    global _transport
    _transport = transport
    _clients.clear()


def semaphore(name: str, size: int) -> asyncio.Semaphore:
    key = (_loop_id(), name)
    s = _sems.get(key)
    if s is None:
        for k in [k for k in _sems if k[0] != key[0]]:
            _sems.pop(k, None)
        s = asyncio.Semaphore(max(1, size))
        _sems[key] = s
    return s


@contextlib.asynccontextmanager
async def slot(name: str, size: int):
    """Hold one of ``size`` process-wide slots for provider ``name`` while calling it. Waiting for
    a slot also respects the request deadline."""
    sem = semaphore(name, size)
    rem = remaining()
    if rem is None:
        await sem.acquire()
    else:
        try:
            await asyncio.wait_for(sem.acquire(), timeout=max(0.1, rem))
        except asyncio.TimeoutError:
            raise UpstreamError("busy", label=name, detail="local concurrency slot wait timed out")
    try:
        yield
    finally:
        sem.release()


def reset_state() -> None:
    """Test hook."""
    _clients.clear()
    _sems.clear()
