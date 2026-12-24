"""OpenAI provider using the REST API directly (httpx) for resilience to SDK drift.

Audio is sent in-flight to /v1/audio/transcriptions and discarded by the caller; we never
write it anywhere.
"""
from __future__ import annotations

import json
import logging

import httpx

from ..config import settings
from .upstream import (
    UpstreamError,
    get_client,
    json_or_raise,
    raise_for_status,
    request_with_retry,
    slot,
    stt_retry_timeouts,
)

log = logging.getLogger("sutra.openai")

# Per-attempt timeouts (seconds). The whole request is additionally bounded by the caller's
# upstream.deadline(), so retries never outlive the client's own timeout.
_EXTRACT_TIMEOUT_S = 120.0
_EMBED_TIMEOUT_S = 60.0
_RERANK_TIMEOUT_S = 60.0


class OpenAIProvider:
    def __init__(self) -> None:
        if not settings.openai_api_key or settings.openai_api_key.startswith("sk-REPLACE"):
            log.debug("OPENAI_API_KEY missing/placeholder — OpenAI calls will fail unless a BYO key is supplied.")
        self._base = settings.openai_base_url.rstrip("/")
        self._headers = {"Authorization": f"Bearer {settings.openai_api_key}"}

    def _client(self) -> httpx.AsyncClient:
        # One pooled keep-alive client per base URL (shared across requests); the auth header is
        # sent per request so a BYO key never leaks into the shared pool.
        return get_client(self._base)

    async def _post(self, path: str, *, label: str, timeout: float, attempts: int = 3, **kw) -> httpx.Response:
        async with slot("llm", settings.llm_max_concurrency):
            return await request_with_retry(self._client(), "POST", path, label=label, timeout=timeout,
                                            attempts=attempts, headers=self._headers, **kw)

    async def transcribe_diarize(self, audio: bytes, filename: str, content_type: str,
                                 prompt: str | None = None, timeout: float = 120.0) -> dict:
        files = {"file": (filename, audio, content_type or "application/octet-stream")}
        data = {
            "model": settings.model_transcribe,
            "response_format": "diarized_json",
            "chunking_strategy": "auto",
        }
        # The client passes a per-LANGUAGE prompt (transcript_lang → LANGS): English translates,
        # Hinglish/Devanagari/Verbatim transcribe IN-LANGUAGE. `None` -> fall back to the server
        # default; an explicit "" (Verbatim) -> NO prompt (transcribe exactly as spoken, no normalize).
        effective_prompt = settings.transcribe_prompt if prompt is None else prompt
        # Diarization models (e.g. gpt-4o-transcribe-diarize) reject `prompt` with a 400
        # ("prompt is not supported for diarization models"). Don't attach it for those — it
        # only triggers a wasteful retry and gives no steering anyway. Non-diarize models keep
        # the prompt exactly as before (future-proof).
        is_diarize_model = "diarize" in settings.model_transcribe.lower()
        if effective_prompt and not is_diarize_model:
            data["prompt"] = effective_prompt
        elif effective_prompt and is_diarize_model:
            log.info(
                "transcribe: skipping prompt for diarization model=%s (prompt not supported)",
                settings.model_transcribe,
            )
        log.info(
            "transcribe: model=%s rf=%s prompt_attached=%s prompt_len=%d",
            settings.model_transcribe,
            data.get("response_format"),
            bool(data.get("prompt")),
            len(effective_prompt or ""),
        )
        c = self._client()
        # A timed-out call is retried in place only when there is no fallback provider left to try
        # (see upstream.stt_retry_timeouts); 429/5xx/connection errors always get retried.
        resp = await request_with_retry(c, "POST", "/audio/transcriptions", label="stt-openai",
                                        timeout=timeout, attempts=3, retry_timeouts=stt_retry_timeouts.get(),
                                        headers=self._headers, data=data, files=files)
        if resp.status_code == 400:
            # Some model variants reject optional params (prompt, or chunking_strategy on short
            # clips). Drop whichever the error names and retry once. NEVER blindly drop the
            # prompt when the error is ambiguous — that silently kills language steering. Only
            # drop the prompt if the error text actually names "prompt"; otherwise prefer
            # dropping chunking_strategy and keep the steering prompt intact.
            txt = resp.text.lower()
            drop_prompt = "prompt" in txt
            if drop_prompt:
                data.pop("prompt", None)
            if "chunk" in txt or not drop_prompt:
                data.pop("chunking_strategy", None)
            if drop_prompt:
                log.warning(
                    "transcribe 400: dropping prompt (status=%s) body=%s",
                    resp.status_code,
                    txt[:200],
                )
            resp = await request_with_retry(c, "POST", "/audio/transcriptions", label="stt-openai",
                                            timeout=timeout, attempts=2, retry_timeouts=stt_retry_timeouts.get(),
                                            headers=self._headers, data=data, files=files)
        raise_for_status(resp, "stt-openai")
        body = json_or_raise(resp, "stt-openai")
        return self._normalize_transcription(body)

    @staticmethod
    def _normalize_transcription(body: dict) -> dict:
        segs = []
        for s in body.get("segments", []) or []:
            segs.append(
                {
                    "speaker": str(s.get("speaker", "A")),
                    "start": float(s.get("start", 0.0) or 0.0),
                    "end": float(s.get("end", 0.0) or 0.0),
                    "text": (s.get("text") or "").strip(),
                }
            )
        if not segs and body.get("text"):
            segs = [{"speaker": "A", "start": 0.0, "end": float(body.get("duration", 0.0) or 0.0), "text": body["text"].strip()}]
        return {"text": body.get("text", ""), "duration": float(body.get("duration", 0.0) or 0.0), "segments": segs}

    async def extract(self, json_schema: dict, system: str, user: str) -> dict:
        payload = {
            "model": settings.model_extract,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "response_format": {"type": "json_schema", "json_schema": json_schema},
            "max_completion_tokens": 8000,
        }
        # One extra attempt on an empty / unparseable completion (a known intermittent upstream
        # behaviour); HTTP-level retries happen inside _post.
        for attempt in range(2):
            resp = await self._post("/chat/completions", label="text-extract", timeout=_EXTRACT_TIMEOUT_S,
                                    json=payload)
            if resp.status_code >= 400:
                # Surface the UPSTREAM error body so an intermittent 400 (e.g. context length, a rejected
                # param, or schema issue) is diagnosable. Model name in a server log is fine.
                log.warning("text-channel %s (model=%s, schema=%s): %s",
                            resp.status_code, settings.model_extract,
                            (json_schema or {}).get("name"), resp.text[:400])
            raise_for_status(resp, "text-extract")
            body = json_or_raise(resp, "text-extract")
            try:
                choice = body["choices"][0]
                content = choice["message"]["content"]
            except (KeyError, IndexError, TypeError):
                choice, content = {}, None
            if content:
                try:
                    return json.loads(content)
                except (json.JSONDecodeError, TypeError) as e:
                    why = f"bad completion JSON (finish={choice.get('finish_reason')}): {e}"
            else:
                why = f"empty completion (finish={choice.get('finish_reason')})"
            log.warning("text-extract attempt %d: %s", attempt + 1, why)
        raise UpstreamError("unavailable", label="text-extract", detail=why)

    async def embed(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        safe = [t if (t and t.strip()) else " " for t in texts]
        payload = {"model": settings.model_embed, "input": safe, "dimensions": settings.embed_dims}
        resp = await self._post("/embeddings", label="text-embed", timeout=_EMBED_TIMEOUT_S, json=payload)
        raise_for_status(resp, "text-embed")
        body = json_or_raise(resp, "text-embed")
        try:
            rows = sorted(body["data"], key=lambda d: d["index"])
            return [r["embedding"] for r in rows]
        except (KeyError, TypeError) as e:
            raise UpstreamError("unavailable", label="text-embed", detail=repr(e)[:160])

    async def rerank(self, query: str, docs: list[str]) -> list[float]:
        if not docs:
            return []
        schema = {
            "name": "rerank_scores",
            "strict": True,
            "schema": {
                "type": "object",
                "properties": {
                    "scores": {"type": "array", "items": {"type": "number"}, "description": "relevance 0..1 per doc in order"}
                },
                "required": ["scores"],
                "additionalProperties": False,
            },
        }
        joined = "\n".join(f"[{i}] {d}" for i, d in enumerate(docs))
        payload = {
            "model": settings.model_rerank,
            "messages": [
                {"role": "system", "content": "Score each document's relevance to the query from 0 to 1. Return scores in document order."},
                {"role": "user", "content": f"Query: {query}\n\nDocuments:\n{joined}"},
            ],
            "response_format": {"type": "json_schema", "json_schema": schema},
            "max_completion_tokens": 2000,
        }
        resp = await self._post("/chat/completions", label="text-rerank", timeout=_RERANK_TIMEOUT_S, json=payload)
        raise_for_status(resp, "text-rerank")
        body = json_or_raise(resp, "text-rerank")
        try:
            scores = json.loads(body["choices"][0]["message"]["content"]).get("scores", [])
        except (KeyError, IndexError, TypeError, AttributeError, json.JSONDecodeError) as e:
            raise UpstreamError("unavailable", label="text-rerank", detail=repr(e)[:160])
        scores = (list(scores) + [0.0] * len(docs))[: len(docs)]
        out = []
        for x in scores:
            try:
                v = float(x)
            except (TypeError, ValueError):
                v = 0.0
            out.append(min(1.0, max(0.0, v)))
        return out
