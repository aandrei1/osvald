"""Tests for the permanent audio store and its endpoints."""

from __future__ import annotations

import asyncio
import os
import time
from pathlib import Path

import numpy as np
import pytest

from app.cache import AudioCache
from app.providers.base import Audio
from app.store import AudioStore, is_valid_key

KEY = AudioCache.key("azure:ro-RO-AlinaNeural", "Bună ziua.")
OTHER = AudioCache.key("azure:ro-RO-AlinaNeural", "Bună seara.")


def test_put_and_get_round_trip_without_leftovers(tmp_path: Path) -> None:
    store = AudioStore(tmp_path)

    assert store.get(KEY) is None
    assert not store.has(KEY)

    assert store.put(KEY, b"audio")

    assert store.get(KEY) == b"audio"
    assert store.has(KEY)
    assert list(tmp_path.glob("*.part")) == []


def test_a_failed_write_leaves_no_partial_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    store = AudioStore(tmp_path)

    def fail(self: Path, target: Path) -> Path:
        raise OSError("disk full")

    monkeypatch.setattr(Path, "replace", fail)

    assert not store.put(KEY, b"audio")
    assert list(tmp_path.iterdir()) == []


def test_keys_that_are_not_hashes_are_refused(tmp_path: Path) -> None:
    store = AudioStore(tmp_path)

    assert is_valid_key(KEY)
    assert not is_valid_key("../etc/passwd")
    assert not is_valid_key(KEY.upper())

    with pytest.raises(ValueError):
        store.put("../escape", b"x")


def _age(path: Path, seconds: float) -> None:
    moment = time.time() - seconds
    os.utime(path, (moment, moment))


def test_prune_removes_unreferenced_old_files_only(tmp_path: Path) -> None:
    store = AudioStore(tmp_path)
    store.put(KEY, b"a")
    store.put(OTHER, b"b")
    _age(tmp_path / f"{KEY}.wav", 7200)
    _age(tmp_path / f"{OTHER}.wav", 7200)

    removed = store.prune([KEY], min_age_seconds=3600)

    assert removed == 1
    assert store.has(KEY)
    assert not store.has(OTHER)


def test_prune_spares_fresh_files_even_when_unreferenced(tmp_path: Path) -> None:
    store = AudioStore(tmp_path)
    store.put(KEY, b"a")

    assert store.prune([], min_age_seconds=3600) == 0
    assert store.has(KEY)


def test_prune_clears_stale_staging_files(tmp_path: Path) -> None:
    store = AudioStore(tmp_path)
    stale = tmp_path / f"{KEY}.1.2.part"
    stale.write_bytes(b"half")
    _age(stale, 7200)

    store.prune([], min_age_seconds=3600)

    assert not stale.exists()


# --- endpoints -------------------------------------------------------------


class _FakeRegistry:
    def __init__(self) -> None:
        self.calls = 0

    def synthesize(self, text: str, voice_id: str) -> Audio:
        self.calls += 1
        return Audio(samples=np.zeros(240, dtype=np.float32), sample_rate=24_000, billed_characters=len(text))


@pytest.fixture
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from fastapi.testclient import TestClient

    from app.main import app
    from app.routers import tts

    fake = _FakeRegistry()
    monkeypatch.setattr(tts, "registry", fake)
    monkeypatch.setattr(tts, "store", AudioStore(tmp_path / "store"))
    monkeypatch.setattr(tts, "cache", AudioCache(tmp_path / "cache", 1024 * 1024))

    test_client = TestClient(app)
    test_client.fake = fake  # type: ignore[attr-defined]
    return test_client


def test_a_stored_line_is_synthesised_once(client) -> None:
    body = {"text": "Bună ziua.", "voice_id": "azure:ro-RO-AlinaNeural"}

    first = client.post("/store", json=body).json()
    second = client.post("/store", json=body).json()

    assert first == {"key": KEY, "stored": True, "billed_characters": 10}
    assert second == {"key": KEY, "stored": False, "billed_characters": 0}
    assert client.fake.calls == 1


def test_a_line_already_in_the_lru_cache_is_not_synthesised_again(client) -> None:
    body = {"text": "Bună ziua.", "voice_id": "azure:ro-RO-AlinaNeural"}

    client.post("/synthesize", json=body)
    stored = client.post("/store", json=body).json()

    assert stored["stored"] is True
    assert stored["billed_characters"] == 0
    assert client.fake.calls == 1


def test_stored_audio_is_readable_by_key(client) -> None:
    client.post("/store", json={"text": "Bună ziua.", "voice_id": "azure:ro-RO-AlinaNeural"})

    response = client.get(f"/store/{KEY}")

    assert response.status_code == 200
    assert response.headers["content-type"] == "audio/wav"
    assert response.content[:4] == b"RIFF"
    assert client.get(f"/store/{OTHER}").status_code == 404
    assert client.get("/store/not-a-key").status_code == 404


def test_prune_endpoint_drops_what_the_backend_no_longer_lists(client, monkeypatch: pytest.MonkeyPatch) -> None:
    from app import config
    from app.routers import tts

    monkeypatch.setattr(tts, "settings", config.Settings(**{**tts.settings.__dict__, "store_prune_min_age_seconds": 0}))
    for text in ("Bună ziua.", "Bună seara."):
        client.post("/store", json={"text": text, "voice_id": "azure:ro-RO-AlinaNeural"})

    response = client.post("/store/prune", json={"keep": [KEY, "garbage"]})

    assert response.json() == {"removed": 1}
    assert client.get(f"/store/{KEY}").status_code == 200
    assert client.get(f"/store/{OTHER}").status_code == 404


def test_a_reused_line_survives_a_prune_that_does_not_list_it_yet(client) -> None:
    from app.routers import tts

    body = {"text": "Bună ziua.", "voice_id": "azure:ro-RO-AlinaNeural"}
    client.post("/store", json=body)
    _age(tts.store._path(KEY), 7200)

    assert client.post("/store", json=body).json()["stored"] is False
    assert tts.store.prune([], min_age_seconds=3600) == 0
    assert tts.store.has(KEY)


def test_disk_work_stays_off_the_event_loop(client, monkeypatch: pytest.MonkeyPatch) -> None:
    from app.routers import tts

    on_loop: list[str] = []

    def watch(target: object, name: str) -> None:
        original = getattr(target, name)

        def wrapped(*args):
            try:
                asyncio.get_running_loop()
                on_loop.append(name)
            except RuntimeError:
                pass
            return original(*args)

        monkeypatch.setattr(target, name, wrapped)

    for target, names in ((tts.cache, ("get", "put")), (tts.store, ("reuse", "put", "get"))):
        for name in names:
            watch(target, name)

    body = {"text": "Bună ziua.", "voice_id": "azure:ro-RO-AlinaNeural"}
    client.post("/synthesize", json=body)
    client.post("/store", json=body)
    client.get(f"/store/{KEY}")

    assert on_loop == []
