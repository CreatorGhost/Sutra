"""Tier B sync intake — POST /sync (authenticated). One-way phone -> server push (sync v1).

The phone builds a `share_cloud`-respecting projection of its local SQLite memory and pushes it here.
The server UPSERTs the WHOLE projection under current_user.id, REPLACING that user's prior projection
(idempotent: re-sending the same body converges to the same state). The phone stays the source of
truth; the server holds a derived, privacy-filtered copy.

Projection shape (the phone sends client-assigned integer ids per entity; the server maps them to its
own BIGSERIAL ids per user, so two users' "conversation 1" never collide). Audio is never present —
there is no audio anywhere in this schema. Defense-in-depth whitelists (mirrors mcp-plan.md §5) are
RE-ENFORCED here, never trusting the client to have filtered:
  - turns:   redacted turns are DROPPED; voiceprint is never accepted (no column for it).
  - people:  voiceprint is never accepted.
  - edges:   evidence turn_ids are stripped; only {conversation_id} is kept.
  - actions: generated_draft (the draft body) is DROPPED.
  - priors:  ONLY share_cloud=1 priors are accepted; everything else is dropped.

Request body (all arrays optional; client ids are integers, local to the phone):
  {
    "client_synced_at": "<iso>"?,
    "people":        [{id, canonical_name, is_me, provisional, enroll_count, notes}],
    "conversations": [{id, title, started_at, ended_at, participant_person_ids:[clientPersonId],
                       is_meeting, refined}],
    "memories":      [{conversation_id, title, summary, facts:[], action_items:[], decisions:[],
                       importance, type_tags:[]}],
    "turns":         [{conversation_id, session_speaker_label, person_id?, is_me?, text, abs_start?,
                       window_index?, start_ts?, lang?}],   # redacted turns must already be absent; re-dropped here
    "entities":      [{id, type, canonical_name, norm_name?, importance?, mention_count?, attrs?}],
    "edges":         [{src, dst, relation, weight?, evidence:[{conversation_id}]}],   # src/dst are client entity ids
    "action_items":  [{text, owner?, status?, due?, source_conversation?}],
    "events":        [{conversation_id?, title, when_text?, start_ts?, kind?}],
    "minutes":       [{conversation_id, data:{...}, generated_at?}],
    "priors":        [{kind, subject, value?, attrs?, confidence?, status?, provenance?, share_cloud:1, ...}],
    "rollups":       [{day, summary?, highlights:[], open_actions:[]}]
  }
Response: {"ok": true, "synced_at": "<iso>", "counts": {...per entity...}}

Safety rails:
  - A payload with NO rows at all does not wipe anything (a fresh install or a truncated/buggy
    client would otherwise erase the user's server copy). Send `"full_sync": true` to deliberately
    clear the projection with an empty payload. The response then has `"skipped": "empty"`.
  - Every client value is validated BEFORE the transaction opens; a bad id/number is a 422 naming
    the field, never a 500 halfway through.
  - Body capped at SYNC_MAX_MB (413). Large child tables are written with executemany.
  - The per-sync synthetic `sessions` row replaces the previous one instead of accumulating.
"""
from __future__ import annotations

import datetime as dt
import json
import logging
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request

from .auth import User, current_user
from .config import settings
from .db import get_pool
from .services import graph as graph_svc

log = logging.getLogger("sutra.sync")
router = APIRouter(tags=["sync"])

_ARRAYS = ("people", "conversations", "memories", "turns", "entities", "edges", "action_items",
           "events", "minutes", "priors", "rollups")
_PG_INT_MAX = 2**31 - 1
_PG_BIGINT_MAX = 2**63 - 1


class SyncInvalid(ValueError):
    """A client value that can't be stored; becomes a 422 naming the offending field."""


def _ts(v):
    """Parse an ISO datetime string (or pass through datetimes/None). Returns aware datetime or None."""
    if v is None or isinstance(v, dt.datetime):
        return v
    try:
        s = str(v).replace("Z", "+00:00")
        return dt.datetime.fromisoformat(s)
    except (ValueError, TypeError):
        return None


def _date(v):
    if v is None:
        return None
    try:
        return dt.date.fromisoformat(str(v)[:10])
    except (ValueError, TypeError):
        return None


def _int(v, where: str, *, default=None, bits: int = 64):
    """Strict client integer: int, integral float or digit string. None → default."""
    if v is None:
        return default
    try:
        if isinstance(v, bool):
            n = int(v)
        elif isinstance(v, float):
            if not v.is_integer():
                raise ValueError
            n = int(v)
        else:
            n = int(str(v).strip())
    except (ValueError, TypeError, OverflowError):
        raise SyncInvalid(where)
    if abs(n) > (_PG_INT_MAX if bits == 32 else _PG_BIGINT_MAX):
        raise SyncInvalid(where)
    return n


def _float(v, where: str, *, default=None):
    if v is None:
        return default
    try:
        f = float(v)
    except (ValueError, TypeError, OverflowError):
        raise SyncInvalid(where)
    if f != f or f in (float("inf"), float("-inf")):
        raise SyncInvalid(where)
    return f


def _ints(v) -> list[int]:
    if not isinstance(v, list):
        return []
    out = []
    for x in v:
        try:
            out.append(int(x))
        except (ValueError, TypeError, OverflowError):
            continue
    return out


def _rows(body: dict, key: str) -> list[dict]:
    v = body.get(key)
    if v is None:
        return []
    if not isinstance(v, list) or not all(isinstance(x, dict) for x in v):
        raise SyncInvalid(f"{key} (must be a list of objects)")
    return v


def _txt(v):
    return None if v is None else str(v)


def validate_payload(body: dict) -> dict:
    """Normalize + validate the whole projection up front (pure; unit-tested). Client ids stay
    client ids — mapping to server ids happens during insert. Raises SyncInvalid."""
    if not isinstance(body, dict):
        raise SyncInvalid("body (must be a JSON object)")
    out: dict = {k: [] for k in _ARRAYS}
    for i, p in enumerate(_rows(body, "people")):
        out["people"].append({
            "cid": _int(p.get("id"), f"people[{i}].id"),
            "canonical_name": str(p.get("canonical_name") or "Unknown"),
            "is_me": bool(p.get("is_me")), "provisional": bool(p.get("provisional")),
            "enroll_count": _int(p.get("enroll_count"), f"people[{i}].enroll_count", default=0, bits=32) or 0,
            "notes": _txt(p.get("notes")),
        })
    for i, c in enumerate(_rows(body, "conversations")):
        out["conversations"].append({
            "cid": _int(c.get("id"), f"conversations[{i}].id"),
            "title": _txt(c.get("title")), "started_at": _ts(c.get("started_at")),
            "ended_at": _ts(c.get("ended_at")), "participants": _ints(c.get("participant_person_ids")),
            "is_meeting": bool(c.get("is_meeting")), "refined": bool(c.get("refined")),
        })
    for i, m in enumerate(_rows(body, "memories")):
        facts = m.get("facts") or []
        out["memories"].append({
            "conv": _int(m.get("conversation_id"), f"memories[{i}].conversation_id"),
            "title": _txt(m.get("title")), "summary": str(m.get("summary") or ""), "facts": facts,
            "action_items": m.get("action_items") or [], "decisions": m.get("decisions") or [],
            "importance": _float(m.get("importance"), f"memories[{i}].importance", default=0.5),
            "type_tags": [str(x) for x in (m.get("type_tags") or [])] if isinstance(m.get("type_tags") or [], list) else [],
            "tsv": f"{m.get('title') or ''} {m.get('summary') or ''} "
                   f"{' '.join(str(f) for f in (facts if isinstance(facts, list) else [facts]))}",
        })
    for i, t in enumerate(_rows(body, "turns")):
        if t.get("redacted"):  # defense in depth — should already be absent
            continue
        out["turns"].append({
            "conv": _int(t.get("conversation_id"), f"turns[{i}].conversation_id"),
            "person": _int(t.get("person_id"), f"turns[{i}].person_id"),
            "window_index": _int(t.get("window_index"), f"turns[{i}].window_index", default=0, bits=32) or 0,
            "label": str(t.get("session_speaker_label") or "A"), "text": str(t.get("text") or ""),
            "lang": _txt(t.get("lang")), "start_ts": _float(t.get("start_ts"), f"turns[{i}].start_ts"),
            "abs_start": _ts(t.get("abs_start")),
        })
    for i, e in enumerate(_rows(body, "entities")):
        name = str(e.get("canonical_name") or "").strip()
        if not name:
            continue
        out["entities"].append({
            "cid": _int(e.get("id"), f"entities[{i}].id"), "type": str(e.get("type") or "topic"),
            "name": name, "norm": str(e.get("norm_name") or "") or graph_svc.norm_name(name),
            "attrs": e.get("attrs") or {},
            "importance": _float(e.get("importance"), f"entities[{i}].importance", default=0.5),
            "mention_count": _int(e.get("mention_count"), f"entities[{i}].mention_count", default=1, bits=32) or 1,
        })
    for i, ed in enumerate(_rows(body, "edges")):
        ev = []
        for j, it in enumerate(ed.get("evidence") or [] if isinstance(ed.get("evidence"), list) else []):
            if isinstance(it, dict) and it.get("conversation_id") is not None:
                ev.append(_int(it.get("conversation_id"), f"edges[{i}].evidence[{j}].conversation_id"))
        out["edges"].append({
            "src": _int(ed.get("src"), f"edges[{i}].src"), "dst": _int(ed.get("dst"), f"edges[{i}].dst"),
            "relation": str(ed.get("relation") or "related_to").strip().lower().replace(" ", "_"),
            "weight": _float(ed.get("weight") or 1.0, f"edges[{i}].weight"), "evidence": ev,
        })
    for i, a in enumerate(_rows(body, "action_items")):
        out["action_items"].append({
            "text": str(a.get("text") or ""), "owner": _txt(a.get("owner")),
            "status": a.get("status") if a.get("status") in ("open", "done", "dropped") else "open",
            "due": _date(a.get("due")),
            "conv": _int(a.get("source_conversation"), f"action_items[{i}].source_conversation"),
        })  # generated_draft (the draft body) is DROPPED
    for i, e in enumerate(_rows(body, "events")):
        out["events"].append({
            "conv": _int(e.get("conversation_id"), f"events[{i}].conversation_id"),
            "title": str(e.get("title") or ""), "when_text": _txt(e.get("when_text")),
            "start_ts": _ts(e.get("start_ts")), "kind": _txt(e.get("kind")),
        })
    for i, mn in enumerate(_rows(body, "minutes")):
        out["minutes"].append({
            "conv": _int(mn.get("conversation_id"), f"minutes[{i}].conversation_id"),
            "data": mn.get("data") or {}, "generated_at": _ts(mn.get("generated_at")),
        })
    for i, pr in enumerate(_rows(body, "priors")):
        if not pr.get("share_cloud"):  # ONLY share_cloud=1 priors are accepted
            continue
        subject = str(pr.get("subject") or "").strip()
        if not subject:
            continue
        out["priors"].append({
            "kind": str(pr.get("kind") or "fact"), "subject": subject,
            "norm": graph_svc.norm_name(str(pr.get("norm_subject") or subject)),
            "value": _txt(pr.get("value")), "attrs": pr.get("attrs") or {},
            "confidence": _float(pr.get("confidence"), f"priors[{i}].confidence", default=0.5),
            "supported": _int(pr.get("supported") or 1, f"priors[{i}].supported", bits=32),
            "contradicted": _int(pr.get("contradicted") or 0, f"priors[{i}].contradicted", bits=32),
            "provenance": str(pr.get("provenance") or "derived"), "status": str(pr.get("status") or "suggested"),
            "conv": _int(pr.get("source_conversation"), f"priors[{i}].source_conversation"),
            "valid_from": _ts(pr.get("valid_from")), "last_confirmed_at": _ts(pr.get("last_confirmed_at")),
        })
    for r in _rows(body, "rollups"):
        day = _date(r.get("day"))
        if day is None:
            continue
        out["rollups"].append({"day": day, "summary": _txt(r.get("summary")),
                               "highlights": r.get("highlights") or [], "open_actions": r.get("open_actions") or []})
    return out


def is_empty(norm: dict) -> bool:
    return not any(norm.get(k) for k in _ARRAYS)


async def _read_body(request: Request) -> dict:
    cap = max(1, settings.sync_max_mb) * 1024 * 1024
    cl = request.headers.get("content-length")
    if cl is not None and cl.isdigit() and int(cl) > cap:
        raise HTTPException(413, f"sync payload too large (max {settings.sync_max_mb} MB)")
    chunks, seen = [], 0
    async for chunk in request.stream():
        seen += len(chunk)
        if seen > cap:
            raise HTTPException(413, f"sync payload too large (max {settings.sync_max_mb} MB)")
        chunks.append(chunk)
    try:
        return json.loads(b"".join(chunks) or b"null")
    except (ValueError, UnicodeDecodeError):
        raise HTTPException(422, "sync payload must be JSON")


@router.post("/sync")
async def sync_ep(request: Request, user: User = Depends(current_user)) -> dict:
    body = await _read_body(request)
    try:
        norm = validate_payload(body)
    except SyncInvalid as e:
        raise HTTPException(422, f"invalid value in sync payload: {e}")
    uid: uuid.UUID = user.id
    if is_empty(norm) and not (isinstance(body, dict) and body.get("full_sync") is True):
        # Never let an empty (fresh install / truncated / buggy) payload erase the server copy.
        log.info("sync for user %s: empty payload without full_sync — nothing changed", uid)
        return {"ok": True, "skipped": "empty", "synced_at": dt.datetime.now(dt.timezone.utc).isoformat(),
                "counts": {}}
    counts = await _replace_projection(uid, norm)
    synced_at = dt.datetime.now(dt.timezone.utc).isoformat()
    log.info("sync for user %s: %s", uid, counts)
    return {"ok": True, "synced_at": synced_at, "counts": counts}


async def _replace_projection(uid: uuid.UUID, n: dict) -> dict[str, int]:
    pool = await get_pool()
    counts: dict[str, int] = {}
    async with pool.acquire() as conn:
        async with conn.transaction():
            # ---- Replace this user's projection wholesale (idempotent upsert == delete-then-insert).
            # Order respects FKs: children before parents on delete; parents before children on insert.
            # priors + action_items are handled SEPARATELY below: the phone stays source of truth ONLY
            # for its own (origin='device') rows; rows an MCP write tool created (origin='mcp') SURVIVE
            # every sync (tier-b-phase23-contract.md P2.0). For all other tables the phone is the sole
            # writer, so a wholesale replace is correct.
            for t in ("minutes", "events", "turns", "memories", "edges",
                      "daily_rollups", "entities", "conversations", "people"):
                await conn.execute(f"DELETE FROM {t} WHERE user_id=$1", uid)
            # Replace ONLY device-origin priors/action_items; preserve MCP-authored rows across the sync.
            await conn.execute("DELETE FROM action_items WHERE user_id=$1 AND origin='device'", uid)
            await conn.execute("DELETE FROM priors WHERE user_id=$1 AND origin='device'", uid)
            # Previous synthetic sync sessions (their turns were just deleted) — don't accumulate.
            await conn.execute("DELETE FROM sessions WHERE user_id=$1 AND device='sync'", uid)

            # ---- people: map client person id -> server id. NEVER accept voiceprint.
            person_map: dict[int, int] = {}
            for p in n["people"]:
                sid = await conn.fetchval(
                    "INSERT INTO people(user_id, canonical_name, is_me, provisional, enroll_count, notes) "
                    "VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
                    uid, p["canonical_name"], p["is_me"], p["provisional"], p["enroll_count"], p["notes"],
                )
                if p["cid"] is not None:
                    person_map[p["cid"]] = sid
            counts["people"] = len(person_map)

            # ---- conversations: map client conv id -> server id. Remap participant person ids.
            conv_map: dict[int, int] = {}
            for c in n["conversations"]:
                part = [person_map[i] for i in c["participants"] if i in person_map]
                sid = await conn.fetchval(
                    "INSERT INTO conversations(user_id, title, started_at, ended_at, "
                    "participant_person_ids, is_meeting, refined) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id",
                    uid, c["title"], c["started_at"], c["ended_at"], part, c["is_meeting"], c["refined"],
                )
                if c["cid"] is not None:
                    conv_map[c["cid"]] = sid
            counts["conversations"] = len(conv_map)

            # ---- memories (one per conversation). Recompute search_tsv server-side; embedding NULL
            # (the server re-embeds lazily on first search if desired — FTS still ranks meanwhile).
            mem_rows = [(uid, conv_map[m["conv"]], m["title"], m["summary"], m["facts"], m["action_items"],
                         m["decisions"], m["importance"], m["type_tags"], m["tsv"])
                        for m in n["memories"] if m["conv"] in conv_map]
            if mem_rows:
                await conn.executemany(
                    """INSERT INTO memories(user_id, conversation_id, title, summary, facts, action_items,
                       decisions, importance_score, type_tags, search_tsv)
                       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9, to_tsvector('simple', $10))""", mem_rows)
            counts["memories"] = len(mem_rows)

            # ---- turns: redacted already dropped; remap conversation + person ids. One synthetic sync
            # session per user (replaced every sync) so the NOT NULL session_id FK holds.
            turn_rows = []
            if n["turns"]:
                sync_session = await conn.fetchval(
                    "INSERT INTO sessions(user_id, device, status) VALUES($1,'sync','closed') RETURNING id", uid
                )
                turn_rows = [(uid, sync_session, t["window_index"], t["label"], person_map.get(t["person"]),
                              t["text"], t["lang"], t["start_ts"], t["abs_start"], conv_map.get(t["conv"]))
                             for t in n["turns"]]
                await conn.executemany(
                    "INSERT INTO turns(user_id, session_id, window_index, session_speaker_label, "
                    "person_id, text, lang, start_ts, abs_start, conversation_id, redacted) "
                    "VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,FALSE)", turn_rows)
            counts["turns"] = len(turn_rows)

            # ---- entities: map client entity id -> server id (RETURNING needed → row by row).
            ent_map: dict[int, int] = {}
            for e in n["entities"]:
                sid = await conn.fetchval(
                    "INSERT INTO entities(user_id, type, canonical_name, norm_name, attrs, importance, "
                    "mention_count) VALUES($1,$2,$3,$4,$5,$6,$7) "
                    "ON CONFLICT (user_id, type, norm_name) DO UPDATE SET mention_count=entities.mention_count "
                    "RETURNING id",
                    uid, e["type"], e["name"], e["norm"], e["attrs"], e["importance"], e["mention_count"],
                )
                if e["cid"] is not None:
                    ent_map[e["cid"]] = sid
            counts["entities"] = len(ent_map)

            # ---- edges: remap src/dst entity ids; STRIP evidence to {conversation_id} (remapped).
            edge_rows = []
            for ed in n["edges"]:
                src, dst = ent_map.get(ed["src"]), ent_map.get(ed["dst"])
                if not src or not dst or src == dst:
                    continue
                ev = [{"conversation_id": conv_map[c]} for c in ed["evidence"] if c in conv_map]  # turn_ids dropped
                edge_rows.append((uid, src, dst, ed["relation"], ed["weight"], ev))
            if edge_rows:
                await conn.executemany(
                    "INSERT INTO edges(user_id, src_entity, dst_entity, relation, weight, evidence) "
                    "VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id, src_entity, dst_entity, relation) "
                    "DO UPDATE SET weight=EXCLUDED.weight, evidence=EXCLUDED.evidence", edge_rows)
            counts["edges"] = len(edge_rows)

            # ---- action_items (generated_draft body never accepted).
            ai_rows = [(uid, a["text"], a["owner"], a["status"], a["due"], conv_map.get(a["conv"]))
                       for a in n["action_items"]]
            if ai_rows:
                await conn.executemany(
                    "INSERT INTO action_items(user_id, text, owner, status, due, source_conversation) "
                    "VALUES($1,$2,$3,$4,$5,$6)", ai_rows)
            counts["action_items"] = len(ai_rows)

            # ---- events
            ev_rows = [(uid, conv_map.get(e["conv"]), e["title"], e["when_text"], e["start_ts"], e["kind"])
                       for e in n["events"]]
            if ev_rows:
                await conn.executemany(
                    "INSERT INTO events(user_id, conversation_id, title, when_text, start_ts, kind) "
                    "VALUES($1,$2,$3,$4,$5,$6)", ev_rows)
            counts["events"] = len(ev_rows)

            # ---- minutes (one per conversation)
            now = dt.datetime.now(dt.timezone.utc)
            min_rows = [(uid, conv_map[m["conv"]], m["data"], m["generated_at"] or now)
                        for m in n["minutes"] if m["conv"] in conv_map]
            if min_rows:
                await conn.executemany(
                    "INSERT INTO minutes(user_id, conversation_id, data, generated_at) VALUES($1,$2,$3,$4) "
                    "ON CONFLICT (conversation_id) DO UPDATE SET data=EXCLUDED.data, generated_at=EXCLUDED.generated_at",
                    min_rows)
            counts["minutes"] = len(min_rows)

            # ---- priors: ONLY share_cloud=1 (already filtered in validate_payload).
            pr_rows = [(uid, p["kind"], p["subject"], p["norm"], p["value"], p["attrs"], p["confidence"],
                        p["supported"], p["contradicted"], p["provenance"], p["status"], conv_map.get(p["conv"]),
                        p["valid_from"], p["last_confirmed_at"]) for p in n["priors"]]
            if pr_rows:
                await conn.executemany(
                    """INSERT INTO priors(user_id, kind, subject, norm_subject, value, attrs, confidence,
                       supported, contradicted, provenance, status, source_conversation, is_prior,
                       share_cloud, valid_from, last_confirmed_at)
                       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,TRUE,TRUE,$13,$14)""", pr_rows)
            counts["priors"] = len(pr_rows)

            # ---- daily rollups
            roll_rows = [(uid, r["day"], r["summary"], r["highlights"], r["open_actions"]) for r in n["rollups"]]
            if roll_rows:
                await conn.executemany(
                    "INSERT INTO daily_rollups(user_id, day, summary, highlights, open_actions) "
                    "VALUES($1,$2,$3,$4,$5) ON CONFLICT (user_id, day) DO UPDATE SET "
                    "summary=EXCLUDED.summary, highlights=EXCLUDED.highlights, open_actions=EXCLUDED.open_actions",
                    roll_rows)
            counts["rollups"] = len(roll_rows)
    return counts
