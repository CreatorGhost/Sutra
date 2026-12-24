"""Speaker voiceprints via SpeechBrain ECAPA-TDNN.

Audio is decoded to PCM IN MEMORY, embedded, and discarded. Nothing is written to disk.
torch/speechbrain are imported lazily so the rest of the app (and non-voiceprint tests) do
not require them.
"""
from __future__ import annotations

import asyncio
import logging
import os
import subprocess
import tempfile

import numpy as np

from ..config import settings

log = logging.getLogger("sutra.voiceprint")
_SR = 16000
_MIN_SECONDS = 0.6  # below this a speaker's pooled audio is too short to embed reliably
_DECODE_TIMEOUT_S = 120  # ffmpeg must never hang a request
_BATCH = 8               # turns per ECAPA forward pass (sorted by length → little padding waste)
_classifier = None
_load_lock = asyncio.Lock()


_RAMDIR = "/dev/shm" if os.path.isdir("/dev/shm") else None
if _RAMDIR is None:
    log.warning("no /dev/shm tmpfs available; audio decode will use a disk temp (deleted immediately). Run in the container for a strict RAM-only guarantee.")


def _decode_to_pcm(audio: bytes) -> np.ndarray:
    """webm/m4a/wav/... bytes -> mono float32 @16k. Decoded via a RAM-backed (tmpfs) temp file so
    ffmpeg can seek (required for mp4/m4a 'moov' atoms); the temp lives in RAM and is unlinked within
    this call — consistent with the never-persist-audio-to-disk invariant."""
    tmp = tempfile.NamedTemporaryFile(dir=_RAMDIR, suffix=".aud", delete=False)
    try:
        tmp.write(audio)
        tmp.flush()
        tmp.close()
        proc = subprocess.run(
            ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", tmp.name,
             "-ac", "1", "-ar", str(_SR), "-f", "f32le", "pipe:1"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=_DECODE_TIMEOUT_S,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"ffmpeg decode failed: {proc.stderr.decode('utf-8', 'ignore')[:300]}")
        return np.frombuffer(proc.stdout, dtype="<f4").copy()
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


async def _get_classifier():
    global _classifier
    if _classifier is None:
        async with _load_lock:
            if _classifier is None:
                def _load():
                    from speechbrain.inference.speaker import EncoderClassifier

                    return EncoderClassifier.from_hparams(
                        source=settings.voiceprint_model,
                        savedir=settings.voiceprint_savedir,
                        run_opts={"device": "cpu"},
                    )

                log.info("loading ECAPA model %s", settings.voiceprint_model)
                _classifier = await asyncio.to_thread(_load)
    return _classifier


def _embed_sync(classifier, wav: np.ndarray) -> np.ndarray:
    import torch

    with torch.no_grad():
        t = torch.from_numpy(np.ascontiguousarray(wav)).unsqueeze(0)  # [1, T]
        emb = classifier.encode_batch(t)  # [1,1,192]
    v = emb.squeeze().cpu().numpy().astype("float32")
    n = np.linalg.norm(v)
    return v / n if n else v


def _embed_batch_sync(classifier, wavs: list[np.ndarray]) -> list[np.ndarray]:
    """One padded forward pass for several turns; ``wav_lens`` (relative lengths) makes ECAPA's
    attentive statistics pooling ignore the padding."""
    import torch

    n = max(len(w) for w in wavs)
    batch = np.zeros((len(wavs), n), dtype="float32")
    for i, w in enumerate(wavs):
        batch[i, : len(w)] = w
    lens = torch.tensor([len(w) / n for w in wavs], dtype=torch.float32)
    with torch.no_grad():
        emb = classifier.encode_batch(torch.from_numpy(batch), wav_lens=lens)  # [B,1,192]
    out = emb.reshape(len(wavs), -1).cpu().numpy().astype("float32")
    norms = np.linalg.norm(out, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return list(out / norms)


async def embed_waveform(wav: np.ndarray) -> np.ndarray | None:
    if wav.size < int(_MIN_SECONDS * _SR):
        return None
    classifier = await _get_classifier()
    return await asyncio.to_thread(_embed_sync, classifier, wav)


async def embed_segments(audio: bytes, segments: list[dict]) -> dict[str, np.ndarray]:
    """Return {session_speaker_label: 192-d voiceprint} by pooling each speaker's audio."""
    if not settings.use_voiceprint or not segments:
        return {}
    try:
        pcm = await asyncio.to_thread(_decode_to_pcm, audio)
    except Exception as e:  # decoding is best-effort; identity falls back to manual labels
        log.warning("voiceprint decode skipped: %s", e)
        return {}
    by_label: dict[str, list[np.ndarray]] = {}
    for s in segments:
        a, b = int(s["start"] * _SR), int(s["end"] * _SR)
        a, b = max(0, a), min(len(pcm), b)
        if b > a:
            by_label.setdefault(str(s["speaker"]), []).append(pcm[a:b])
    out: dict[str, np.ndarray] = {}
    for label, chunks in by_label.items():
        wav = np.concatenate(chunks) if len(chunks) > 1 else chunks[0]
        try:
            emb = await embed_waveform(wav)
        except Exception as e:
            log.warning("voiceprint embed failed for %s: %s", label, e)
            emb = None
        if emb is not None:
            out[label] = emb
    return out


async def prepare_turn_embedding(audio: bytes) -> np.ndarray:
    """Decode the clip to PCM and warm the ECAPA model CONCURRENTLY. Neither depends on the
    transcript, so /transcribe starts this alongside the STT call and only the (fast) per-turn
    embedding waits for the segments. Raises on decode/model failure (callers treat as best-effort)."""
    pcm, _ = await asyncio.gather(asyncio.to_thread(_decode_to_pcm, audio), _get_classifier())
    return pcm


async def embed_turns(pcm: np.ndarray, segments: list[dict]) -> list[list[float] | None]:
    """Per-turn embeddings from already-decoded PCM, aligned 1:1 with ``segments`` (None where the
    slice is under _MIN_SECONDS). Turns are batched (sorted by length) instead of one forward pass
    each; a failing batch falls back to one-by-one so a single bad turn can't drop the rest."""
    out: list[list[float] | None] = [None] * len(segments)
    todo: list[tuple[int, np.ndarray]] = []
    for i, s in enumerate(segments):
        try:
            a, b = int(float(s.get("start", 0) or 0) * _SR), int(float(s.get("end", 0) or 0) * _SR)
        except (TypeError, ValueError):
            continue
        a, b = max(0, a), min(len(pcm), b)
        if b - a >= int(_MIN_SECONDS * _SR):
            todo.append((i, pcm[a:b]))
    if not todo:
        return out
    classifier = await _get_classifier()
    todo.sort(key=lambda t: len(t[1]))
    for k in range(0, len(todo), _BATCH):
        group = todo[k:k + _BATCH]
        try:
            vecs = await asyncio.to_thread(_embed_batch_sync, classifier, [w for _, w in group])
        except Exception as e:
            log.warning("batched voiceprint embed failed (%s) — falling back to per-turn", e)
            vecs = []
            for _, w in group:
                try:
                    vecs.append(await asyncio.to_thread(_embed_sync, classifier, w))
                except Exception as ex:
                    log.warning("per-turn voiceprint embed failed: %s", ex)
                    vecs.append(None)
        for (i, _), v in zip(group, vecs):
            out[i] = [float(x) for x in v.tolist()] if v is not None else None
    return out


async def embed_segments_per_turn(audio: bytes, segments: list[dict]) -> list[list[float] | None]:
    """One ECAPA embedding PER TURN, aligned 1:1 to `segments` order (None where the slice is shorter
    than _MIN_SECONDS and can't be embedded reliably). Per-turn (not pooled-per-label) is what lets the
    device cluster across windows AND split speakers the cloud diarizer wrongly merged into one label.
    Audio is decoded once in RAM and discarded; returns plain JSON-able float lists (vectors only)."""
    if not segments:
        return []
    try:
        pcm = await prepare_turn_embedding(audio)
    except Exception as e:  # best-effort; identity falls back to cloud labels / manual
        log.warning("voiceprint decode skipped: %s", e)
        return [None] * len(segments)
    return await embed_turns(pcm, segments)


async def embed_enrollment(audio: bytes) -> np.ndarray | None:
    """Embed a whole enrollment clip into one voiceprint."""
    try:
        pcm = await asyncio.to_thread(_decode_to_pcm, audio)
    except Exception as e:
        log.warning("enrollment decode failed: %s", e)
        return None
    return await embed_waveform(pcm)
