"""Async Postgres pool with pgvector codec registration and idempotent schema apply."""
from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path

import asyncpg
from pgvector.asyncpg import register_vector

from .config import settings

log = logging.getLogger("sutra.db")
_pool: asyncpg.Pool | None = None
_SCHEMA_PATH = Path(__file__).parent / "db" / "schema.sql"


async def _init_conn(conn: asyncpg.Connection) -> None:
    # The pgvector extension is created ONCE by schema.sql (apply_schema), not per connection: a
    # per-connection CREATE EXTENSION raises for an unprivileged role, which kept the pool from ever
    # forming (and silently switched proxy gating off). On a fresh DB the type doesn't exist yet when
    # the first connection opens — skip the codec then; apply_schema() recycles the pool afterwards.
    try:
        await register_vector(conn)
    except Exception as e:  # "unknown type: public.vector" before the schema is applied
        log.debug("pgvector codec not registered on this connection: %s", e)
    await conn.set_type_codec("jsonb", encoder=json.dumps, decoder=json.loads, schema="pg_catalog")
    await conn.set_type_codec("json", encoder=json.dumps, decoder=json.loads, schema="pg_catalog")


_creating: asyncio.Task | None = None


async def _create() -> asyncpg.Pool:
    global _pool
    pool = await asyncpg.create_pool(
        dsn=settings.database_url, min_size=1, max_size=10, init=_init_conn,
        # Bounded: an unreachable DB fails in seconds and a stalled query can't hang a request.
        timeout=settings.db_connect_timeout_s, command_timeout=settings.db_command_timeout_s,
    )
    _pool = pool
    log.info("db pool created")
    return pool


async def init_pool() -> asyncpg.Pool:
    """Create the pool once. Concurrent callers share one in-flight creation, and a caller that
    gives up (asyncio.wait_for in the proxy gate) doesn't cancel it for everyone else."""
    global _creating
    if _pool is not None:
        return _pool
    t = _creating
    if t is None or t.done() or t.get_loop() is not asyncio.get_running_loop():
        t = _creating = asyncio.ensure_future(_create())
        # Retrieve a failure even if every waiter timed out, so it isn't logged as "never retrieved".
        t.add_done_callback(lambda f: f.cancelled() or f.exception())
    return await asyncio.shield(t)


async def get_pool() -> asyncpg.Pool:
    if _pool is None:
        await init_pool()
    assert _pool is not None
    return _pool


async def close_pool() -> None:
    global _pool, _creating
    _creating = None
    if _pool is not None:
        await _pool.close()
        _pool = None


async def apply_schema() -> None:
    pool = await get_pool()
    sql = _SCHEMA_PATH.read_text(encoding="utf-8")
    async with pool.acquire() as conn:
        await conn.execute(sql)
    # Connections opened before the extension existed have no vector codec: recycle them.
    await pool.expire_connections()
    log.info("schema applied")
