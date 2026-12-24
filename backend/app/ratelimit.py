"""Minimal in-process rate limiter for the auth endpoints.

ponytail: per-process, in-memory sliding window — the laziest thing that actually throttles
credential-stuffing on a single-box deploy, with no new dependency. Ceiling: it does NOT coordinate
across workers/replicas and resets on process restart. If the control plane ever runs multiple
workers or replicas, swap _consume for a Redis token bucket keyed the same way (bucket:ip).
"""
# NB: intentionally NO `from __future__ import annotations`. The FastAPI dependency `_dep` below
# annotates `request: Request`, where Request is imported lazily *inside* rate_limit(). Under
# future-annotations every annotation becomes a STRING, and FastAPI can't resolve "Request" in this
# module's globals (the import is local) — so it treats `request` as a required query param and 422s
# every login/signup/request-reset. Eager annotations resolve the real class from the closure. Keep it.
import time
from collections import defaultdict, deque

# (max requests, window seconds) per client key.
_LIMITS: dict[str, tuple[int, float]] = {
    "auth": (10, 60.0),   # 10 login/signup attempts per minute per client IP
    "reset": (3, 3600.0), # 3 password-reset requests per hour per client IP
}
_hits: dict[str, deque] = defaultdict(deque)


def _consume(key: str, now: float, bucket: str = "auth") -> int | None:
    """Core sliding-window decision (no framework deps, so it is unit-testable directly).
    Returns retry-after seconds when the key is over its limit, else None (and records the hit)."""
    max_n, window = _LIMITS[bucket]
    dq = _hits[key]
    while dq and dq[0] <= now - window:
        dq.popleft()
    if len(dq) >= max_n:
        return int(window - (now - dq[0])) + 1
    dq.append(now)
    return None


def _client_ip(request) -> str:
    # Each proxy appends the address it saw, so only the last `trusted_proxy_hops` entries are ours; the
    # ones before them are the client's own claim and must never pick its rate-limit key. See config.py.
    from .config import settings  # lazy, as FastAPI is: keeps _consume importable on its own

    if settings.trust_forwarded_for:
        hops = [h.strip() for h in ",".join(request.headers.getlist("x-forwarded-for")).split(",") if h.strip()]
        n = max(1, settings.trusted_proxy_hops)
        if len(hops) >= n:  # fewer: it skipped a proxy, so nothing in the header is ours
            return hops[-n]
    return request.client.host if request.client else "unknown"


def rate_limit(bucket: str = "auth"):
    """Build a FastAPI dependency that 429s a client once it exceeds `bucket`'s window."""
    from fastapi import HTTPException, Request  # lazy: keeps _consume importable without FastAPI

    async def _dep(request: Request) -> None:
        retry = _consume(f"{bucket}:{_client_ip(request)}", time.monotonic(), bucket)
        if retry is not None:
            raise HTTPException(
                status_code=429,
                detail={"code": "rate_limited", "retry_after": retry},
                headers={"Retry-After": str(retry)},
            )

    return _dep


def reset_state() -> None:
    """Test hook: clear counters so cases are independent."""
    _hits.clear()


if __name__ == "__main__":
    # ponytail self-check: 10 allowed, 11th blocked, clears after the window slides.
    reset_state()
    t = 1000.0
    for i in range(10):
        assert _consume("k", t) is None, f"request {i} should pass"
    assert _consume("k", t) is not None, "11th request should be rate-limited"
    assert _consume("k", t + 61) is None, "should pass again after the 60s window slides"
    assert _consume("other", t) is None, "a different client key is independent"
    print("ratelimit self-check OK")
