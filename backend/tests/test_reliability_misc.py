"""DB-on-the-hot-path bounds, sync safety rails, XFF trust, voiceprint batching, recap default.
No Postgres: the pool / connection are fakes."""
from __future__ import annotations

import asyncio
import time
import types
import uuid

import numpy as np
import pytest
from httpx import ASGITransport, AsyncClient

from app import db as dbmod
from app import proxy_gate, sync
from app.config import Settings, settings
from app.proxy_gate import Principal

from _rel import isolated  # noqa: F401  (fixture)


# ── proxy gate: DB lookups bounded, fail open; snapshot cache bounded ────────────────────
async def test_stalled_db_fails_open_fast(isolated, monkeypatch):
    async def stalled(uid):
        await asyncio.sleep(10)

    monkeypatch.setattr(proxy_gate, "_load_snapshot", stalled)
    monkeypatch.setattr(settings, "proxy_db_timeout_s", 0.05)
    t0 = time.monotonic()
    await proxy_gate.check_quota(Principal(user_id=str(uuid.uuid4()), source="jwt"), "transcribe")  # no raise
    assert time.monotonic() - t0 < 1.0
    # and the DB is skipped for a while afterwards instead of costing every request the timeout
    assert proxy_gate._db_down_until > time.monotonic()


async def test_snapshot_cache_is_bounded(isolated, monkeypatch):
    monkeypatch.setattr(proxy_gate, "_SNAPSHOT_CAP", 3)

    async def snap(uid):
        return {"caps": {}, "uid": uid}

    monkeypatch.setattr(proxy_gate, "_load_snapshot", snap)
    for i in range(10):
        await proxy_gate.get_snapshot(f"u{i}")
    assert len(proxy_gate._snapshots) <= 3 and "u9" in proxy_gate._snapshots


# ── db pool ───────────────────────────────────────────────────────────────────────────────
class _Conn:
    def __init__(self):
        self.executed, self.codecs = [], []

    async def execute(self, sql, *a):
        self.executed.append(sql)

    async def set_type_codec(self, name, **k):
        self.codecs.append(name)


async def test_init_conn_never_creates_extension_and_tolerates_missing_vector(monkeypatch):
    async def no_vector(conn):
        raise ValueError("unknown type: public.vector")

    monkeypatch.setattr(dbmod, "register_vector", no_vector)
    c = _Conn()
    await dbmod._init_conn(c)
    assert not any("EXTENSION" in s.upper() for s in c.executed)
    assert c.codecs == ["jsonb", "json"]


async def test_pool_has_timeouts_and_is_created_once(monkeypatch):
    seen = []

    class FakePool:
        async def close(self):
            pass

    async def create_pool(**kw):
        seen.append(kw)
        await asyncio.sleep(0.05)
        return FakePool()

    monkeypatch.setattr(dbmod.asyncpg, "create_pool", create_pool)
    await dbmod.close_pool()
    try:
        pools = await asyncio.gather(*[dbmod.init_pool() for _ in range(5)])
        assert len(seen) == 1 and all(p is pools[0] for p in pools)
        assert seen[0]["timeout"] == settings.db_connect_timeout_s
        assert seen[0]["command_timeout"] == settings.db_command_timeout_s
    finally:
        await dbmod.close_pool()


async def test_pool_creation_survives_a_caller_giving_up(monkeypatch):
    class FakePool:
        async def close(self):
            pass

    async def create_pool(**kw):
        await asyncio.sleep(0.1)
        return FakePool()

    monkeypatch.setattr(dbmod.asyncpg, "create_pool", create_pool)
    await dbmod.close_pool()
    try:
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(dbmod.init_pool(), timeout=0.01)
        assert isinstance(await dbmod.init_pool(), FakePool)  # same in-flight creation, not cancelled
    finally:
        await dbmod.close_pool()


# ── sync ─────────────────────────────────────────────────────────────────────────────────
def test_validate_payload_rejects_bad_ints_with_field_name():
    with pytest.raises(sync.SyncInvalid) as ei:
        sync.validate_payload({"people": [{"id": "abc"}]})
    assert "people[0].id" in str(ei.value)
    with pytest.raises(sync.SyncInvalid):
        sync.validate_payload({"turns": [{"conversation_id": 1.5}]})
    with pytest.raises(sync.SyncInvalid):
        sync.validate_payload({"memories": [{"conversation_id": 1, "importance": "high"}]})
    with pytest.raises(sync.SyncInvalid):
        sync.validate_payload({"people": "not a list"})
    with pytest.raises(sync.SyncInvalid):
        sync.validate_payload({"entities": [{"id": 2**70, "canonical_name": "x"}]})


def test_validate_payload_keeps_whitelists():
    n = sync.validate_payload({
        "turns": [{"conversation_id": "1", "text": "a"}, {"conversation_id": 1, "text": "b", "redacted": True}],
        "priors": [{"subject": "s", "share_cloud": 1}, {"subject": "p", "share_cloud": 0}],
        "action_items": [{"text": "t", "generated_draft": "SECRET"}],
    })
    assert [t["text"] for t in n["turns"]] == ["a"] and n["turns"][0]["conv"] == 1
    assert [p["subject"] for p in n["priors"]] == ["s"]
    assert "SECRET" not in repr(n["action_items"])
    assert sync.is_empty(sync.validate_payload({})) and sync.is_empty(sync.validate_payload({"people": []}))


class _TxConn:
    def __init__(self):
        self.log = []
        self._id = 0

    def transaction(self):
        conn = self

        class Tx:
            async def __aenter__(self):
                conn.log.append(("BEGIN",))

            async def __aexit__(self, *a):
                conn.log.append(("END",))

        return Tx()

    async def execute(self, sql, *a):
        self.log.append(("execute", sql))

    async def executemany(self, sql, rows):
        self.log.append(("executemany", sql, len(list(rows))))

    async def fetchval(self, sql, *a):
        self._id += 1
        self.log.append(("fetchval", sql))
        return self._id


class _Pool:
    def __init__(self):
        self.conn = _TxConn()
        self.acquired = 0

    def acquire(self):
        pool = self

        class Acq:
            async def __aenter__(self):
                pool.acquired += 1
                return pool.conn

            async def __aexit__(self, *a):
                pass

        return Acq()


@pytest.fixture
async def sync_client(monkeypatch):
    from app.auth import current_user
    from app.main import app

    pool = _Pool()

    async def get_pool():
        return pool

    async def user():
        return types.SimpleNamespace(id=uuid.uuid4(), email="u@example.com", auth_provider="password")

    monkeypatch.setattr(sync, "get_pool", get_pool)
    app.dependency_overrides[current_user] = user
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://m") as c:
        yield c, pool
    app.dependency_overrides.pop(current_user, None)


async def test_empty_sync_does_not_wipe(sync_client):
    c, pool = sync_client
    r = await c.post("/sync", json={})
    assert r.status_code == 200 and r.json()["skipped"] == "empty"
    r = await c.post("/sync", json={"people": [], "conversations": []})
    assert r.json()["skipped"] == "empty"
    assert pool.acquired == 0  # not a single DELETE ran


async def test_explicit_full_sync_may_clear(sync_client):
    c, pool = sync_client
    r = await c.post("/sync", json={"full_sync": True})
    assert r.status_code == 200 and "skipped" not in r.json()
    assert any("DELETE FROM people" in e[1] for e in pool.conn.log if e[0] == "execute")


async def test_bad_value_is_422_before_any_write(sync_client):
    c, pool = sync_client
    r = await c.post("/sync", json={"people": [{"id": 1}], "turns": [{"conversation_id": "x"}]})
    assert r.status_code == 422 and "turns[0].conversation_id" in r.json()["detail"]
    assert pool.acquired == 0


async def test_sync_batches_children_and_replaces_sync_session(sync_client):
    c, pool = sync_client
    body = {"people": [{"id": 1, "canonical_name": "A"}],
            "conversations": [{"id": 10, "participant_person_ids": [1]}],
            "turns": [{"conversation_id": 10, "person_id": 1, "text": f"t{i}"} for i in range(50)],
            "memories": [{"conversation_id": 10, "summary": "s"}]}
    r = await c.post("/sync", json=body)
    assert r.status_code == 200 and r.json()["counts"]["turns"] == 50
    log = pool.conn.log
    assert ("executemany", next(e[1] for e in log if e[0] == "executemany" and "INTO turns" in e[1]), 50) in log
    assert not any(e[0] == "execute" and "INTO turns" in e[1] for e in log)  # no row-by-row turn inserts
    assert any(e[0] == "execute" and "DELETE FROM sessions" in e[1] and "device='sync'" in e[1] for e in log)


async def test_sync_size_cap(sync_client, monkeypatch):
    c, _ = sync_client
    monkeypatch.setattr(settings, "sync_max_mb", 1)
    r = await c.post("/sync", content=b"{" + b" " * (2 * 1024 * 1024) + b"}",
                     headers={"content-type": "application/json"})
    assert r.status_code == 413


# ── rate-limit client identity ───────────────────────────────────────────────────────────
def test_client_ip_cannot_be_chosen_by_the_client(monkeypatch):
    from starlette.datastructures import Headers

    from app.ratelimit import _client_ip

    def req(*xff):
        return types.SimpleNamespace(headers=Headers(raw=[(b"x-forwarded-for", x.encode()) for x in xff]),
                                     client=types.SimpleNamespace(host="10.0.0.2"))

    monkeypatch.setattr(settings, "trust_forwarded_for", True)
    # The proxy appends the address it saw; whatever the client put in front of it is ignored.
    assert _client_ip(req("203.0.113.7")) == "203.0.113.7"
    assert _client_ip(req("1.1.1.1, 203.0.113.7")) == "203.0.113.7"
    assert _client_ip(req("1.1.1.1", "2.2.2.2, 203.0.113.7")) == "203.0.113.7"  # sent as two headers
    assert _client_ip(req()) == "10.0.0.2"
    monkeypatch.setattr(settings, "trusted_proxy_hops", 2)
    assert _client_ip(req("1.1.1.1, 203.0.113.7, 172.68.0.1")) == "203.0.113.7"
    assert _client_ip(req("1.1.1.1")) == "10.0.0.2"  # came round our proxies
    monkeypatch.setattr(settings, "trust_forwarded_for", False)
    assert _client_ip(req("9.9.9.9")) == "10.0.0.2"


# ── voiceprints: batched, aligned, resilient ─────────────────────────────────────────────
async def test_embed_turns_batches_and_aligns(monkeypatch):
    import app.services.voiceprint as vp

    batches = []

    async def clf():
        return object()

    def batch(classifier, wavs):
        batches.append(len(wavs))
        return [np.ones(192, dtype="float32") * len(w) for w in wavs]

    monkeypatch.setattr(vp, "_get_classifier", clf)
    monkeypatch.setattr(vp, "_embed_batch_sync", batch)
    pcm = np.zeros(16000 * 30, dtype="float32")
    segs = [{"start": i, "end": i + 1.0} for i in range(20)] + [{"start": 25.0, "end": 25.2}]
    out = await vp.embed_turns(pcm, segs)
    assert len(out) == 21 and out[-1] is None  # too-short turn stays None, order preserved
    assert all(o is not None and len(o) == 192 for o in out[:-1])
    assert batches == [8, 8, 4]  # 20 turns in batches, not 20 forward passes


async def test_embed_turns_falls_back_per_turn_when_batch_fails(monkeypatch):
    import app.services.voiceprint as vp

    async def clf():
        return object()

    def bad_batch(classifier, wavs):
        raise RuntimeError("batch broke")

    monkeypatch.setattr(vp, "_get_classifier", clf)
    monkeypatch.setattr(vp, "_embed_batch_sync", bad_batch)
    monkeypatch.setattr(vp, "_embed_sync", lambda c, w: np.ones(192, dtype="float32"))
    out = await vp.embed_turns(np.zeros(16000 * 3, dtype="float32"), [{"start": 0, "end": 1}, {"start": 1, "end": 2}])
    assert all(o is not None for o in out)


def test_decode_has_timeout(monkeypatch):
    import subprocess

    import app.services.voiceprint as vp

    def run(*a, **k):
        assert k.get("timeout")
        raise subprocess.TimeoutExpired(a[0], k["timeout"])

    monkeypatch.setattr(vp.subprocess, "run", run)
    with pytest.raises(subprocess.TimeoutExpired):
        vp._decode_to_pcm(b"abc")


# ── recap job off by default (it predates multi-tenancy) ─────────────────────────────────
def test_recap_disabled_by_default():
    assert Settings.model_fields["recap_enabled"].default is False
