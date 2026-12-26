"""Speech endpoints: `GET /voices` and `POST /synthesize`."""

from __future__ import annotations

import asyncio
import logging
import math

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from starlette.concurrency import run_in_threadpool

from app.audio import to_wav
from app.cache import AudioCache
from app.config import settings
from app.providers.base import (
    ProviderBusyError,
    ProviderFailedError,
    ProviderUnavailableError,
    UnknownVoiceError,
)
from app.providers.registry import build_registry
from app.schemas import (
    PruneRequest,
    PruneResponse,
    StoreRequest,
    StoreResponse,
    SynthesizeRequest,
    Voice,
    VoicesResponse,
)
from app.store import AudioStore, is_valid_key

logger = logging.getLogger("osvald.tts")

router = APIRouter(tags=["tts"])

registry = build_registry(
    settings.providers, settings.data_dir, settings.allow_download, settings.azure
)
cache = AudioCache(settings.data_dir / "cache", settings.cache_max_bytes)
store = AudioStore(settings.store_dir)

# Inference is CPU-bound and saturates the cores it gets. Without a bound, a
# scene prefetching ahead of itself would queue dozens of parallel runs and
# make every one of them slower than running them in order.
_slots = asyncio.Semaphore(settings.max_concurrency)


@router.get("/voices", response_model=VoicesResponse, summary="Voices the service can speak with")
async def list_voices() -> VoicesResponse:
    return VoicesResponse(
        voices=[
            Voice(
                id=public_id,
                name=voice.name,
                language=voice.language,
                gender=voice.gender,
                provider=public_id.split(":", 1)[0],
            )
            for public_id, voice in registry.voices()
        ],
        engine=registry.engine,
    )


@router.post(
    "/synthesize",
    responses={
        200: {"content": {"audio/wav": {}}, "description": "16-bit PCM WAV, mono"},
        404: {"description": "No loaded provider offers this voice"},
        413: {"description": "Text longer than TTS_MAX_TEXT_LENGTH"},
        429: {"description": "A remote provider is throttling; honour `Retry-After`"},
        502: {"description": "A remote provider failed or refused the request"},
        503: {"description": "The provider could not be loaded, or its key was rejected"},
    },
    summary="Speak one line",
)
async def synthesize(request: SynthesizeRequest) -> Response:
    text = _validated_text(request.text)
    key = AudioCache.key(request.voice_id, text)
    cached = await run_in_threadpool(cache.get, key)

    if cached is not None:
        return _wav_response(cached, hit=True)

    async with _slots:
        # Check again: a prefetch for the same line may have landed while this
        # request was queued, which is the common case when a scene runs.
        cached = await run_in_threadpool(cache.get, key)
        if cached is not None:
            return _wav_response(cached, hit=True)

        payload, billed = await _render(text, request.voice_id)
        # Before the slot is freed, so a request waiting for this line finds it.
        await run_in_threadpool(cache.put, key, payload)

    return _wav_response(payload, hit=False, billed_characters=billed)


@router.post(
    "/store",
    response_model=StoreResponse,
    responses={
        404: {"description": "No loaded provider offers this voice"},
        413: {"description": "Text longer than TTS_MAX_TEXT_LENGTH"},
        429: {"description": "A remote provider is throttling; honour `Retry-After`"},
        502: {"description": "A remote provider failed or refused the request"},
        503: {"description": "The provider could not be loaded, or its key was rejected"},
    },
    summary="Synthesise a line into the permanent store (no-op when already stored)",
)
async def store_line(request: StoreRequest) -> StoreResponse:
    text = _validated_text(request.text)
    key = AudioCache.key(request.voice_id, text)

    if await run_in_threadpool(store.reuse, key):
        return StoreResponse(key=key, stored=False, billed_characters=0)

    async with _slots:
        if await run_in_threadpool(store.reuse, key):
            return StoreResponse(key=key, stored=False, billed_characters=0)

        # The LRU cache may already hold it (a preview of the same line); reuse
        # it rather than paying for the same characters again.
        payload = await run_in_threadpool(cache.get, key)
        billed = 0

        if payload is None:
            payload, billed = await _render(text, request.voice_id)

        stored = await run_in_threadpool(store.put, key, payload)

    if not stored:
        raise HTTPException(status_code=500, detail="Could not write to the audio store")

    return StoreResponse(key=key, stored=True, billed_characters=billed)


@router.get(
    "/store/{key}",
    responses={
        200: {"content": {"audio/wav": {}}, "description": "16-bit PCM WAV, mono"},
        404: {"description": "Nothing stored under this key"},
    },
    summary="Read a stored line",
)
async def read_stored(key: str) -> Response:
    # A malformed key is just a key that is not there.
    payload = await run_in_threadpool(store.get, key) if is_valid_key(key) else None

    if payload is None:
        raise HTTPException(status_code=404, detail="Not stored")

    return _wav_response(payload, hit=True)


@router.post(
    "/store/prune",
    response_model=PruneResponse,
    summary="Delete stored lines the backend no longer references",
)
async def prune_store(request: PruneRequest) -> PruneResponse:
    removed = await run_in_threadpool(
        store.prune,
        [key for key in request.keep if is_valid_key(key)],
        settings.store_prune_min_age_seconds,
    )
    logger.info("pruned %d stored line(s)", removed)

    return PruneResponse(removed=removed)


def _validated_text(raw: str) -> str:
    text = raw.strip()

    if not text:
        raise HTTPException(status_code=400, detail="Empty text")

    if len(text) > settings.max_text_length:
        raise HTTPException(
            status_code=413,
            detail=f"Text exceeds the {settings.max_text_length} character limit",
        )

    return text


async def _render(text: str, voice_id: str) -> tuple[bytes, int]:
    """Runs the provider; the caller must hold a concurrency slot."""
    try:
        audio = await run_in_threadpool(registry.synthesize, text, voice_id)
    except UnknownVoiceError as error:
        raise HTTPException(status_code=404, detail=f"Unknown voice: {error}") from error
    except ProviderUnavailableError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error
    except ProviderBusyError as error:
        headers = {"retry-after": str(math.ceil(error.retry_after))} if error.retry_after else None
        raise HTTPException(status_code=429, detail=str(error), headers=headers) from error
    except ProviderFailedError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error
    except Exception as error:  # noqa: BLE001 - surfaced as 500 with a readable message
        logger.exception("synthesis failed for voice %s", voice_id)
        raise HTTPException(status_code=500, detail="Synthesis failed") from error

    return to_wav(audio.samples, audio.sample_rate), audio.billed_characters


def _wav_response(payload: bytes, hit: bool, billed_characters: int = 0) -> Response:
    return Response(
        content=payload,
        media_type="audio/wav",
        headers={
            "content-length": str(len(payload)),
            # Same text and voice always give the same audio, so the browser
            # and any proxy in front of us may keep it for a long time.
            "cache-control": "public, max-age=604800, immutable",
            "x-tts-cache": "hit" if hit else "miss",
            # What a metered provider charged for this very response; a cache
            # hit costs nothing, so it is always 0 there.
            "x-tts-billed-characters": str(billed_characters),
        },
    )
