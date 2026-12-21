"""Tests for the Piper catalogue and the download of community voices."""

from __future__ import annotations

import io
from pathlib import Path

import pytest

from app.providers import piper
from app.providers.registry import build_registry
from app.config import settings


def test_offers_romanian_voices_of_both_genders(tmp_path: Path) -> None:
    pytest.importorskip("piper")
    registry = build_registry(["piper"], tmp_path, False, settings.azure)

    genders = {public_id: v.gender for public_id, v in registry.voices() if v.language == "ro"}

    assert genders == {"piper:mihai": "male", "piper:liana": "female", "piper:sanda": "female"}


def test_downloads_the_config_and_the_model(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        piper.urllib.request, "urlopen", lambda url, timeout: io.BytesIO(url.encode())
    )

    piper._download_community_voice("https://host/v", "model", tmp_path)

    assert (tmp_path / "model.onnx").read_bytes() == b"https://host/v/model.onnx"
    assert {p.name for p in tmp_path.iterdir()} == {"model.onnx", "model.onnx.json"}


def test_an_interrupted_download_leaves_no_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class Broken(io.BytesIO):
        def read(self, *_args: object) -> bytes:
            raise OSError("connection lost")

    monkeypatch.setattr(
        piper.urllib.request,
        "urlopen",
        lambda url, timeout: io.BytesIO(b"{}") if url.endswith(".json") else Broken(),
    )

    with pytest.raises(OSError, match="connection lost"):
        piper._download_community_voice("https://host/v", "model", tmp_path)

    assert not (tmp_path / "model.onnx").exists()
