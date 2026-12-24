"""Long-audio chunking for STT providers.

Splits oversized audio into windows (preferring silence boundaries), transcribes each via the
provider's single-call method, and stitches ONE timeline back with offset timestamps. This lets
any provider handle any length transparently — it mirrors Sutra's windowed-capture pipeline and,
crucially, makes a sub-30s-only engine (Sarvam sync) usable on longer windows, and lets OpenAI
(25 MB / ~23 min cap) ingest a full recording it would otherwise 400 on.

Failure semantics (what /transcribe relies on):
  * every window failed      → raises ``AllWindowsFailed`` (an ``UpstreamError``) — never an empty
                               200 that looks like silence;
  * some windows failed      → failed windows are retried once (unless they timed out or were
                               rejected as bad input); if some still fail the result carries
                               ``"partial": True`` and ``"failed_windows": [{"start", "end"}]``.
  * clip shorter than ~0.3 s → raises ``UpstreamError("too_short")`` without calling anyone.

Requires ffmpeg/ffprobe (already used by services/voiceprint). All audio is handled in-flight
only and never persisted. If ffmpeg is unavailable or the clip is already short enough, this is
a no-op pass-through to a single provider call.
"""
from __future__ import annotations

import asyncio
import contextvars
import logging
import os
import re
import shutil
import subprocess
import tempfile

from .upstream import UpstreamError, error_from_exception

log = logging.getLogger("sutra.stt.chunk")

_HAVE_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None

_EXT = {
    "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/webm": ".webm", "audio/ogg": ".ogg",
    "audio/opus": ".opus", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/mpeg": ".mp3",
    "audio/aac": ".aac", "audio/flac": ".flac",
}

_FFMPEG_TIMEOUT_S = 120        # no ffmpeg/ffprobe call may hang a request forever
MIN_AUDIO_SECONDS = 0.3        # below this there is nothing to transcribe
MIN_AUDIO_BYTES = 1024         # proxy-level guard (headers + a few ms of audio at most)
# Lowest plausible bitrate of a real speech upload (4 kbps). A clip of N bytes therefore lasts at
# most N / _MIN_BYTES_PER_S seconds — if that's under the provider's window cap we can skip the
# temp-file + probe step entirely (the common ~90 s live window on a large-cap provider).
_MIN_BYTES_PER_S = 500
WINDOW_OVERLAP_S = 1.0         # overlap at HARD cuts (no silence found) so no word is split


def _ext(content_type: str | None) -> str:
    return _EXT.get((content_type or "").split(";")[0].strip().lower(), ".bin")


def _run(args: list[str], stdin: bytes | None = None, timeout: float = _FFMPEG_TIMEOUT_S) -> tuple[int, bytes, bytes]:
    try:
        p = subprocess.run(args, input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except subprocess.TimeoutExpired:
        log.warning("%s timed out after %ss", args[0], timeout)
        return -1, b"", b"timeout"
    except OSError as e:
        log.warning("%s failed to start: %s", args[0], e)
        return -1, b"", str(e).encode()
    return p.returncode, p.stdout, p.stderr


# ── per-window audio length → upstream timeout ───────────────────────────────────────────
# The chunker knows each window's length; it publishes it here so the adapter can size its HTTP
# timeout to the audio instead of a flat 10 minutes.
window_seconds: contextvars.ContextVar[float | None] = contextvars.ContextVar("sutra_stt_window_s", default=None)


def stt_timeout(nbytes: int) -> float:
    """Per-attempt STT timeout: ~30 s + a third of real time, clamped to [45, 240] s. A 90 s window
    → 60 s; 3 min → 90 s; 10 min → 230 s. Unknown length is estimated from size at ~32 kbps."""
    secs = window_seconds.get()
    if not secs:
        secs = nbytes / 4000.0
    return float(min(240.0, max(45.0, 30.0 + secs / 3.0)))


# ── probing ──────────────────────────────────────────────────────────────────────────────
def _probe_duration_file(path: str) -> float:
    rc, out, _ = _run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                       "-of", "default=noprint_wrappers=1:nokey=1", path], timeout=30)
    try:
        return float(out.decode().strip())
    except (ValueError, AttributeError):
        return 0.0  # "N/A" — e.g. browser MediaRecorder WebM has no duration header


_TIME_RE = re.compile(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)")


def _parse_decoded_time(stderr: str) -> float:
    """Last ``time=HH:MM:SS.xx`` progress stamp ffmpeg printed = decoded duration."""
    m = None
    for m in _TIME_RE.finditer(stderr):
        pass
    if not m:
        return 0.0
    h, mi, s = m.groups()
    return int(h) * 3600 + int(mi) * 60 + float(s)


def _parse_silences(text: str) -> list[float]:
    starts = [float(x) for x in re.findall(r"silence_start: (-?[0-9.]+)", text)]
    ends = [float(x) for x in re.findall(r"silence_end: ([0-9.]+)", text)]
    centers = [(s + e) / 2.0 for s, e in zip(starts, ends)]
    if len(starts) > len(ends):           # trailing silence with no end → use its start
        centers.append(starts[-1])
    return sorted(c for c in centers if c > 0)


def _scan(path: str) -> tuple[float, list[float]]:
    """ONE decode pass → (decoded duration, silence centers). Used when the container header has
    no duration (probe said 0/N/A) and to find natural cut points."""
    _, _, err = _run(["ffmpeg", "-hide_banner", "-nostdin", "-i", path,
                      "-af", "silencedetect=noise=-30dB:d=0.4", "-f", "null", "-"])
    text = err.decode("utf-8", "ignore")
    return _parse_decoded_time(text), _parse_silences(text)


def _silence_centers(path: str) -> list[float]:
    """Timestamps (s) at the middle of detected silences — natural cut points between turns."""
    return _scan(path)[1]


def is_silent(audio: bytes, content_type: str | None, threshold_db: float = -45.0) -> bool:
    """True when the clip's peak level is below ``threshold_db`` (nothing to transcribe). Unknown
    (no ffmpeg / undecodable) → False, so an empty transcript is treated as suspicious."""
    if not _HAVE_FFMPEG:
        return False
    tf = tempfile.NamedTemporaryFile(suffix=_ext(content_type), delete=False)
    try:
        tf.write(audio)
        tf.close()
        _, _, err = _run(["ffmpeg", "-hide_banner", "-nostdin", "-nostats", "-i", tf.name,
                          "-af", "volumedetect", "-f", "null", "-"], timeout=60)
        m = re.search(r"max_volume: (-?[0-9.]+|-inf) dB", err.decode("utf-8", "ignore"))
        if not m:
            return False
        return m.group(1) == "-inf" or float(m.group(1)) <= threshold_db
    finally:
        os.path.exists(tf.name) and os.unlink(tf.name)


# ── planning ─────────────────────────────────────────────────────────────────────────────
def _plan_cuts(duration: float, centers: list[float], max_s: float, min_s: float) -> list[tuple[float, bool]]:
    """Interior cut points as (time, hard) — hard=True when no silence was found in range."""
    cuts: list[tuple[float, bool]] = []
    cur = 0.0
    min_tail = min(3.0, max_s / 4.0)
    while duration - cur > max_s + 0.1:
        hi, lo = cur + max_s, cur + min_s
        if duration - hi < min_tail:
            # The last window would be a sliver (e.g. 0.1 s): split the remainder evenly instead.
            hi = cur + (duration - cur) / 2.0
            lo = min(lo, hi - 0.5)
        cand = [c for c in centers if lo < c <= hi]
        cut = cand[-1] if cand else hi
        cuts.append((round(cut, 3), not cand))
        cur = cut
    return cuts


def plan_windows(duration: float, centers: list[float], max_s: float, min_s: float) -> list[tuple[float, float]]:
    """Cover [0, duration] in (start, length) windows, each <= max_s, cutting at the latest
    silence center inside (start+min_s, start+max_s] when one exists, else a hard cut at max_s.
    Never leaves a sliver tail. Pure function — unit-tested."""
    if duration <= max_s + 0.1:
        return [(0.0, duration)]
    bounds = [0.0] + [c for c, _ in _plan_cuts(duration, centers, max_s, min_s)] + [duration]
    return [(bounds[i], round(bounds[i + 1] - bounds[i], 3)) for i in range(len(bounds) - 1)]


def plan_slices(duration: float, centers: list[float], max_s: float, min_s: float,
                overlap: float = WINDOW_OVERLAP_S) -> list[tuple[float, float, float, float]]:
    """Like plan_windows but each window after a HARD cut starts ``overlap`` seconds early, so a
    word straddling the cut is heard whole by the next window. Returns
    (start, length, own_start, own_end): the window "owns" [own_start, own_end) of the timeline —
    stitch keeps only segments whose midpoint falls in that range (de-duplicating the overlap).
    Every window still fits in max_s. Pure function — unit-tested."""
    if duration <= max_s + 0.1:
        return [(0.0, duration, 0.0, duration)]
    ov = max(0.0, min(overlap, max_s / 4.0))
    cuts = _plan_cuts(duration, centers, max_s - ov, max(0.5, min_s - ov))
    out: list[tuple[float, float, float, float]] = []
    prev, prev_hard = 0.0, False
    for c, hard in cuts + [(duration, False)]:
        start = max(0.0, prev - ov) if prev_hard else prev
        out.append((round(start, 3), round(c - start, 3), prev, c))
        prev, prev_hard = c, hard
    return out


def _slice_wav(path: str, start: float, length: float, channels: int = 1) -> bytes:
    rc, out, _ = _run(["ffmpeg", "-v", "error", "-nostdin", "-ss", f"{start:.3f}", "-t", f"{length:.3f}",
                       "-i", path, "-ac", str(max(1, channels)), "-ar", "16000", "-f", "wav", "pipe:1"])
    return out if rc == 0 else b""


def split_stereo_channels(audio: bytes, content_type: str | None) -> tuple[bytes, bytes]:
    """Split stereo audio into (left, right) mono 16 kHz WAV bytes — for providers that merge
    channels (Sarvam) and so need the mic (L) and system (R) channels as two separate requests.

    In-flight ONLY: the audio is written to a temp file that is removed in ``finally``; no on-disk
    audio path is introduced. If ffmpeg is unavailable the original bytes are returned for both
    channels (graceful no-op — provider still transcribes, just without the L/R separation)."""
    if not _HAVE_FFMPEG:
        return audio, audio
    tf = tempfile.NamedTemporaryFile(suffix=_ext(content_type), delete=False)
    try:
        tf.write(audio)
        tf.flush()
        tf.close()

        def _chan(map_expr: str) -> bytes:
            rc, out, _ = _run(["ffmpeg", "-v", "error", "-nostdin", "-i", tf.name, "-af", map_expr,
                               "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1"])
            return out if rc == 0 else b""

        # pan filters extract one source channel each → mono 16k. FL=left=mic, FR=right=system.
        return _chan("pan=mono|c0=FL"), _chan("pan=mono|c0=FR")
    finally:
        os.path.exists(tf.name) and os.unlink(tf.name)


# ── stitching ────────────────────────────────────────────────────────────────────────────
def _norm_word(w: str) -> str:
    return re.sub(r"[^\w]", "", w.lower())


def _dedupe_boundary(prev: str, nxt: str, max_words: int = 8) -> str:
    """Drop from the start of ``nxt`` the longest run of words that repeats the end of ``prev``
    (what the overlap at a hard cut produces). Single-word matches only count for words of 4+
    letters, so a repeated "the"/"and" isn't eaten."""
    a, b = prev.split(), nxt.split()
    na, nb = [_norm_word(w) for w in a], [_norm_word(w) for w in b]
    for k in range(min(max_words, len(na), len(nb)), 0, -1):
        if na[-k:] == nb[:k] and all(na[-k:]) and (k >= 2 or len(na[-1]) >= 4):
            return " ".join(b[k:])
    return nxt


def stitch(results: list[tuple[int, float, dict | None, str | None]], total_duration: float,
           owned: dict[int, tuple[float, float]] | None = None) -> dict:
    """Merge per-window results (idx, start_offset, normalized_out|None, err|None) into one
    timeline, offsetting every segment by its window start. Pure function — unit-tested.
    ``owned`` (from plan_slices) de-duplicates overlapped windows. Speaker labels are NOT merged
    across windows (each window diarizes independently); Sutra's on-device voiceprint clustering
    resolves cross-window speaker identity downstream. Internal ``_windows``/``_failed``/
    ``_failed_idx`` keys are for the caller and are stripped before anything reaches a client."""
    text_parts: list[str] = []
    segs: list[dict] = []
    failed: list[int] = []
    for idx, start, out, err in sorted(results, key=lambda r: r[0]):
        if err or not out:
            failed.append(idx)
            continue
        own = owned.get(idx) if owned else None
        is_last = owned is not None and idx == max(owned)
        win_segs: list[dict] = []
        for s in out.get("segments", []) or []:
            seg = {
                "speaker": str(s.get("speaker", "A")),
                "start": float(s.get("start", 0.0) or 0.0) + start,
                "end": float(s.get("end", 0.0) or 0.0) + start,
                "text": (s.get("text") or "").strip(),
            }
            # Carry through multichannel tags (online-meeting stereo) when the provider set them,
            # so channel/is_me survive auto-chunking. Single-channel segments stay untagged.
            if "channel" in s:
                seg["channel"] = s["channel"]
            if "is_me" in s:
                seg["is_me"] = s["is_me"]
            if own is not None and seg["end"] > seg["start"]:  # untimed segments stay with their window
                mid = (seg["start"] + seg["end"]) / 2.0
                if mid < own[0] or (mid >= own[1] and not is_last):
                    continue  # belongs to the neighbouring window (overlap region)
            win_segs.append(seg)
        overlapped = own is not None and start < own[0] - 1e-6
        if overlapped and win_segs and segs:
            win_segs[0]["text"] = _dedupe_boundary(segs[-1]["text"], win_segs[0]["text"])
            if not win_segs[0]["text"]:
                win_segs = win_segs[1:]
        segs.extend(win_segs)
        if own is not None and (out.get("segments") or []):
            wt = " ".join(s["text"] for s in win_segs if s["text"])
        else:
            wt = (out.get("text") or "").strip()
        if wt:
            text_parts.append(wt)
    return {"text": " ".join(t for t in text_parts if t).strip(),
            "duration": float(total_duration),
            "segments": segs,
            "_windows": len(results), "_failed": len(failed), "_failed_idx": failed}


class AllWindowsFailed(UpstreamError):
    """Every window of a chunked transcription failed — the caller must NOT report success."""


# ── orchestration ────────────────────────────────────────────────────────────────────────
async def _single(transcribe_one, audio, filename, content_type, prompt, seconds: float | None):
    token = window_seconds.set(seconds if seconds and seconds > 0 else None)
    try:
        return await transcribe_one(audio, filename, content_type, prompt)
    finally:
        window_seconds.reset(token)


def _dominant_kind(errors: list[UpstreamError]) -> str:
    kinds = [e.kind for e in errors]
    if kinds and all(k == kinds[0] for k in kinds):
        return kinds[0]
    return "unavailable"


async def transcribe_chunked(transcribe_one, audio: bytes, filename: str, content_type: str,
                             prompt: str | None, *, max_seconds: float, concurrency: int,
                             label: str = "stt", channels: int = 1,
                             overlap: float = WINDOW_OVERLAP_S) -> dict:
    """Run ``transcribe_one(audio, filename, content_type, prompt) -> normalized dict`` over the
    audio, auto-splitting into <= max_seconds windows when it's longer. Single call when ffmpeg is
    missing or the clip already fits (skipping the probe when its size alone proves it fits)."""
    if not _HAVE_FFMPEG:
        return await _single(transcribe_one, audio, filename, content_type, prompt, None)
    if len(audio) <= max_seconds * _MIN_BYTES_PER_S:
        return await _single(transcribe_one, audio, filename, content_type, prompt, None)

    def prep() -> tuple[float, list[tuple[float, float, float, float, bytes]]]:
        tf = tempfile.NamedTemporaryFile(suffix=_ext(content_type), delete=False)
        try:
            tf.write(audio)
            tf.flush()
            tf.close()
            dur = _probe_duration_file(tf.name)
            centers: list[float] | None = None
            if dur <= 0.0:
                # No duration header (browser WebM): decode once to measure it (and find silences).
                dur, centers = _scan(tf.name)
            if 0.0 < dur < MIN_AUDIO_SECONDS:
                raise UpstreamError("too_short", label=label, detail=f"{dur:.2f}s")
            if dur <= max_seconds + 0.5 or dur == 0.0:
                return dur, []  # fits (or undecodable → let the provider judge) → single pass
            if centers is None:
                centers = _silence_centers(tf.name)
            wins = plan_slices(dur, centers, max_seconds, max(2.0, max_seconds * 0.35), overlap)
            return dur, [(s, ln, a, b, _slice_wav(tf.name, s, ln, channels)) for s, ln, a, b in wins]
        finally:
            os.path.exists(tf.name) and os.unlink(tf.name)

    dur, slices = await asyncio.to_thread(prep)
    if not slices:
        return await _single(transcribe_one, audio, filename, content_type, prompt, dur)

    log.info("%s: auto-chunking %.0fs audio into %d windows (<=%.0fs, conc=%d)",
             label, dur, len(slices), max_seconds, concurrency)
    sem = asyncio.Semaphore(max(1, concurrency))
    errors: dict[int, UpstreamError] = {}

    async def one(idx: int, start: float, length: float, wav: bytes):
        if not wav:
            errors[idx] = UpstreamError("bad_request", label=label, detail="empty slice")
            return (idx, start, None, "empty slice")
        async with sem:
            token = window_seconds.set(length)
            try:
                out = await transcribe_one(wav, f"{filename}.w{idx}.wav", "audio/wav", prompt)
                errors.pop(idx, None)
                return (idx, start, out, None)
            except Exception as e:  # one bad window must not sink the whole timeline
                ue = error_from_exception(e, label)
                errors[idx] = ue
                log.warning("%s: window %d failed: %s", label, idx, ue)
                return (idx, start, None, ue.kind)
            finally:
                window_seconds.reset(token)

    results = list(await asyncio.gather(*[one(i, s, ln, w) for i, (s, ln, _a, _b, w) in enumerate(slices)]))
    # Second chance for windows that failed FAST (429/5xx/connection). Timed-out or rejected windows
    # are not re-sent: a timeout would just double the wait, and bad input stays bad.
    retry = [i for i, (_, _, out, err) in enumerate(results)
             if err and errors.get(i) is not None and errors[i].kind in ("busy", "unavailable")]
    ok = sum(1 for r in results if r[2] is not None)
    # Only when SOME windows worked: if all failed, the provider is down — hand over to the fallback
    # provider now rather than hammering this one again.
    if retry and ok:
        log.info("%s: retrying %d failed window(s)", label, len(retry))
        again = await asyncio.gather(*[one(i, slices[i][0], slices[i][1], slices[i][4]) for i in retry])
        for r in again:
            results[r[0]] = r

    owned = {i: (a, b) for i, (_s, _ln, a, b, _w) in enumerate(slices)}
    merged = stitch(results, dur, owned)
    failed_idx = merged.pop("_failed_idx")
    n_failed, n_windows = merged.pop("_failed"), merged.pop("_windows")
    if n_failed:
        log.warning("%s: %d/%d windows failed", label, n_failed, n_windows)
    if n_failed and n_failed == n_windows:
        errs = [errors[i] for i in failed_idx if i in errors]
        raise AllWindowsFailed(_dominant_kind(errs), label=label,
                               retry_after=max((e.retry_after or 0 for e in errs), default=0) or None,
                               detail=f"all {n_windows} windows failed")
    if n_failed:
        merged["partial"] = True
        merged["failed_windows"] = [{"start": round(owned[i][0], 3), "end": round(owned[i][1], 3)}
                                    for i in failed_idx]
    return merged
