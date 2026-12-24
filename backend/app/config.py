"""Central configuration. Every value is overridable via environment / .env."""
from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore", case_sensitive=False)

    # OpenAI
    openai_api_key: str = ""
    openai_base_url: str = "https://api.openai.com/v1"
    ai_provider: str = "openai"  # openai | mock
    model_transcribe: str = "gpt-4o-transcribe-diarize"
    # Output language: translate Hindi/Hinglish speech into clear, natural ENGLISH (like Wispr Flow)
    # so memory is easy to read & search for English-literate users. Keep names/proper nouns as spoken.
    # NOTE: transcription models translate imperfectly via prompt; if Hindi leaks through, add an
    # explicit transcribe->translate step. Set empty to disable.
    transcribe_prompt: str = (
        "This is a Hindi-English (Hinglish) conversation. Output EVERYTHING in clear, natural English — "
        "translate any Hindi or Hinglish speech into English (e.g. 'chalo kal kaam karte hain' -> "
        "'let's work tomorrow'). Do not output Devanagari or romanized Hindi; keep proper nouns and "
        "names as spoken."
    )
    model_extract: str = "gpt-5.4-mini"
    model_rerank: str = "gpt-5.4-nano"
    model_embed: str = "text-embedding-3-large"
    embed_dims: int = 1536

    # ── Speech-to-text provider (pluggable & swappable) ──────────────────────────────
    # Route /transcribe to a different STT engine WITHOUT touching the LLM channels
    # (chat/extract/embed/rerank always stay on OpenAI). Flip this one value — env
    # `STT_PROVIDER` or the runtime-settings DB row (live, no redeploy). Every provider
    # normalizes to the same {text, duration, segments:[{speaker,start,end,text}]} contract,
    # so nothing downstream (metering, voiceprints, the frontend) changes.
    stt_provider: str = "deepgram"  # openai | deepgram | sarvam | mock (env/runtime-overridable)
    # Secondary STT engine tried when the primary fails transiently (timeout, 5xx, 429, connection,
    # bad/expired key) or returns nothing for audio that isn't silent. "auto" = the first OTHER
    # implemented provider whose key is configured (deepgram → openai → sarvam order); "none"
    # disables fallback; or name one explicitly. Logged server-side only — never in a response.
    stt_fallback_provider: str = "auto"
    # Per-provider circuit breaker: after this many consecutive transient failures the provider is
    # skipped for stt_breaker_cooldown_s, so an outage costs one timeout, not one per request.
    stt_breaker_threshold: int = 3
    stt_breaker_cooldown_s: float = 60.0
    # Hard budget for one /transcribe request (all retries + fallback). Kept under the client's 180s.
    stt_request_deadline_s: float = 170.0
    # Process-wide cap on in-flight upstream STT calls per provider (rate limits are per ACCOUNT,
    # not per request). 0 = the provider's built-in default (openai 8, deepgram 16, sarvam 4).
    stt_account_concurrency: int = 0
    # Deepgram (Nova-3). `multi` = Hindi/English code-switching. Diarization is an add-on.
    # Deepgram transcribes IN-LANGUAGE (no native translate); Hindi→English stays downstream.
    deepgram_api_key: str = ""
    deepgram_base_url: str = "https://api.deepgram.com"
    deepgram_model: str = "nova-3"
    deepgram_language: str = "multi"   # "multi" (code-switch) | "hi" | "en" | ...
    deepgram_diarize: bool = True
    # Sarvam (Saaras v3). saaras:v3 + mode=translate gives Hindi→English in one call.
    # NOTE: the SYNC endpoint caps at ~30s and does NOT diarize; full diarization + long
    # files need Sarvam's async Batch API (submit/poll/download — not wired here yet).
    sarvam_api_key: str = ""
    sarvam_base_url: str = "https://api.sarvam.ai"
    sarvam_model: str = "saaras:v3"
    sarvam_mode: str = "translate"     # transcribe | translate | codemix | verbatim | translit
    sarvam_language: str = "unknown"   # "unknown" = auto-detect; or hi-IN, en-IN, ...
    # Sarvam BATCH provider (stt_provider=sarvam_batch): async job with real diarization + long files.
    sarvam_num_speakers: int = 0       # diarization hint; 0 = auto-detect
    sarvam_batch_timeout: int = 600    # max seconds to poll a batch job for completion

    # Database
    database_url: str = "postgresql://sutra:sutra@localhost:5433/sutra"

    # Speaker identity
    speaker_id_mode: str = "voiceprint"  # voiceprint | manual | off
    voiceprint_model: str = "speechbrain/spkrec-ecapa-voxceleb"
    # Where speechbrain caches the ECAPA model. Default is the container's mounted volume; on a host run
    # set VOICEPRINT_SAVEDIR to a writable dir (the container path is read-only off-container).
    voiceprint_savedir: str = "/models/sb/ecapa"
    voiceprint_accept: float = 0.75
    voiceprint_new: float = 0.65

    # Consent
    consent_mode: str = "off"  # off | drop | redact

    # Segmentation
    segment_gap_seconds: int = 300
    segment_topic_shift: str = "on"

    # Ranking
    rank_w_rrf: float = 1.0
    rank_w_importance: float = 0.5
    rank_half_life_days: float = 30.0
    rank_rrf_k: int = 60
    rank_recency: str = "on"
    rerank: str = "off"  # off | crossencoder | llm
    rerank_model: str = "BAAI/bge-reranker-base"
    search_prefetch: int = 30
    search_topn: int = 10

    # Entity resolution
    entity_sim_threshold: float = 0.86

    # Recap email. OFF by default: the job (services/recap.py) predates multi-tenancy — it summarizes
    # EVERY user's memories into one rollup under the system user and emails it to a single RECAP_TO
    # address (and sends all of it to the LLM daily). Only enable on a single-user deployment.
    recap_enabled: bool = False
    recap_to: str = ""
    recap_time: str = "08:00"
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_user: str = ""
    smtp_password: str = ""
    smtp_from: str = "Sutra <sutra@localhost>"
    smtp_tls: str = "starttls"  # starttls | ssl | none

    # App
    app_timezone: str = "Asia/Kolkata"
    # Includes the on-device WebView origins: http://localhost (Android, androidScheme=http) and
    # capacitor://localhost (iOS default scheme). Without these the preflighted /auth + /sync POSTs
    # are CORS-blocked on device. Packaged Electron uses a file:// (null) origin — handle that per
    # deployment (allow_origin_regex) rather than allow-listing "null" globally.
    cors_origins: str = "http://localhost:5173,http://localhost:8000,http://localhost,capacitor://localhost"
    log_level: str = "info"
    retention_days: int = 0

    # Proxy hardening (all OPTIONAL — unset => behaves exactly like USB/dev today)
    proxy_shared_secret: str = ""            # if set, every API request must send matching X-Sutra-Secret
    proxy_allowed_origins: str = ""          # comma-separated CORS allowlist; empty => permissive "*"
    max_upload_mb: int = 30                  # /transcribe audio upload cap (HTTP 413 over this)
    # Transition flag: keep accepting the legacy shared secret alongside per-user Bearer JWTs
    # (old APKs baked the secret in). Flip false after the account cutover (plan §5.1 / Phase 4).
    proxy_accept_shared_secret: bool = True
    # Shared-secret callers are not plan-gated (they meter under the system user), so they get a
    # conservative per-client-IP budget instead: requests/minute across the AI endpoints and audio
    # seconds per UTC day. 0 disables the respective cap.
    proxy_secret_rate_per_min: int = 120
    proxy_secret_daily_audio_seconds: int = 6 * 3600
    # Per-request size caps on the text channels (abuse/cost bound; 413/422 over these).
    proxy_max_text_body_kb: int = 1024       # /extract, /chat, /embed, /rerank JSON body
    proxy_max_embed_texts: int = 256         # /embed texts per call
    proxy_max_rerank_docs: int = 200         # /rerank docs per call
    # Max /transcribe requests processed at once by this process; beyond it → 503 + Retry-After.
    proxy_max_concurrent_transcribe: int = 24
    proxy_upload_timeout_s: float = 120.0    # an upload may hold one of those places this long (30 MB at 2 Mbit/s)
    # Max in-flight text-channel upstream calls (extract/chat/embed/rerank) for this process.
    llm_max_concurrency: int = 32
    # Bound on the proxy's entitlement/runtime-settings DB lookups. On timeout we fail OPEN.
    proxy_db_timeout_s: float = 2.0
    # How often the proxy re-reads the runtime-settings DB row (live STT kill switch). 0 = never.
    proxy_settings_refresh_s: float = 30.0

    # Database timeouts (asyncpg): connect timeout for new pool connections and the default
    # per-statement timeout, so an unreachable/stalled database can't hang a request forever.
    db_connect_timeout_s: float = 5.0
    db_command_timeout_s: float = 30.0
    # /sync request-size cap (HTTP 413 over this).
    sync_max_mb: int = 50

    # Rate-limit client identity behind a reverse proxy: the X-Forwarded-For entry your own proxies
    # added, counted from the right (anything further left is whatever the client sent). 1 = one proxy;
    # 2 = e.g. Cloudflare in front of Caddy. Set trust_forwarded_for false when the app is reachable directly.
    trust_forwarded_for: bool = True
    trusted_proxy_hops: int = 1

    # Tier B (hosted, authenticated, multi-tenant). All OPTIONAL — unset => Tier B endpoints reject
    # with 503 (auth disabled), and the single-tenant server variant behaves exactly as before.
    sutra_jwt_secret: str = ""               # HS256 signing secret; REQUIRED to enable /auth + /sync
    sutra_jwt_ttl_minutes: int = 10080       # access-token TTL (7d default for the test phase)

    # Transactional mail (forgot-password). "log" (default) just logs the message — safe for dev/test
    # with no provider configured. "resend" sends via the Resend HTTP API (real keys live in .env).
    mail_provider: str = "log"               # log | resend
    resend_api_key: str = ""
    mail_from: str = "Sutra <onboarding@resend.dev>"

    @property
    def cors_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def proxy_allowed_origins_list(self) -> list[str]:
        return [o.strip() for o in self.proxy_allowed_origins.split(",") if o.strip()]

    @property
    def max_upload_bytes(self) -> int:
        return max(0, self.max_upload_mb) * 1024 * 1024

    @property
    def use_voiceprint(self) -> bool:
        return self.speaker_id_mode.lower() == "voiceprint"


@lru_cache
def get_settings() -> "Settings":
    return Settings()


settings = get_settings()


class _RuntimeSettings:
    """Read-only view over the env-constructed ``Settings`` defaults overlaid with the
    JSONB ``settings.data`` DB row. Unknown attributes fall through to the base ``Settings``
    so callers can treat this exactly like the global ``settings`` object.

    The DB overrides are cached as a plain dict. The cache is refreshed lazily on the first
    async access and is invalidated explicitly on write (see ``set_runtime_overrides``), so a
    request-time settings change is visible across workers (each rereads the row) without any
    worker mutating the process-global ``Settings`` singleton.
    """

    __slots__ = ("_base", "_overrides")

    def __init__(self, base: "Settings", overrides: dict) -> None:
        self._base = base
        self._overrides = overrides

    def __getattr__(self, name: str):
        overrides = object.__getattribute__(self, "_overrides")
        if name in overrides:
            return overrides[name]
        return getattr(object.__getattribute__(self, "_base"), name)


# Cached DB overrides; ``None`` means "not yet loaded from the DB this process".
_runtime_overrides: dict | None = None


async def refresh_runtime_settings() -> dict:
    """(Re)load the ``settings.data`` JSONB row into the in-process cache and return it."""
    global _runtime_overrides
    from .db import get_pool  # lazy to avoid config<->db import cycle

    pool = await get_pool()
    row = await pool.fetchval("SELECT data FROM settings WHERE id=1")
    _runtime_overrides = dict(row or {})
    return _runtime_overrides


def set_runtime_overrides(overrides: dict) -> None:
    """Replace the cached DB overrides (called right after a successful write)."""
    global _runtime_overrides
    _runtime_overrides = dict(overrides)


def get_runtime_settings() -> _RuntimeSettings:
    """Synchronous accessor returning the merged (env defaults + DB overrides) settings view.

    Reads the last cached DB overrides; if the cache has never been populated this process
    it falls back to env defaults only. Callers that need freshness should call
    ``refresh_runtime_settings()`` (await) first — request handlers and startup do this.
    """
    return _RuntimeSettings(settings, _runtime_overrides if _runtime_overrides is not None else {})
