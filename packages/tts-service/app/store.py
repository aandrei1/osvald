"""Permanent audio store for lines generated with a metered provider.

Unlike `AudioCache`, nothing here is evicted by size: a stored file cost real
quota (Azure bills per character), so it stays until the backend says it is no
longer referenced. The key is the same `hash(voice + exact text)` as the cache,
so an identical line never reaches the provider twice.
"""

from __future__ import annotations

import logging
import os
import re
import time
from collections.abc import Iterable
from pathlib import Path

logger = logging.getLogger("osvald.tts.store")

_KEY_PATTERN = re.compile(r"^[0-9a-f]{32}$")


def is_valid_key(key: str) -> bool:
    """Keys come from the URL, so anything but 32 hex chars is rejected
    before it can reach the filesystem."""
    return _KEY_PATTERN.fullmatch(key) is not None


class AudioStore:
    def __init__(self, directory: Path) -> None:
        self._dir = directory
        self._dir.mkdir(parents=True, exist_ok=True)

    def _path(self, key: str) -> Path:
        if not is_valid_key(key):
            raise ValueError(f"invalid store key: {key!r}")
        return self._dir / f"{key}.wav"

    def has(self, key: str) -> bool:
        return self._path(key).is_file()

    def reuse(self, key: str) -> bool:
        """Like `has`, but also makes the file fresh again.

        The caller is about to reference it, and a prune working from an older
        list of keys must spare it just as it spares a new file.
        """
        try:
            os.utime(self._path(key))
        except FileNotFoundError:
            return False
        except OSError:
            return self.has(key)

        return True

    def get(self, key: str) -> bytes | None:
        try:
            return self._path(key).read_bytes()
        except OSError:
            return None

    def put(self, key: str, data: bytes) -> bool:
        """Writes atomically; returns False when the disk refused the write."""
        path = self._path(key)
        # A per-process staging name: two writers of the same key must not
        # truncate each other's half-written file.
        staging = path.with_name(f"{key}.{os.getpid()}.{time.monotonic_ns()}.part")

        try:
            staging.write_bytes(data)
            staging.replace(path)
        except OSError:
            logger.warning("could not store audio %s", key, exc_info=True)
            staging.unlink(missing_ok=True)
            return False

        return True

    def prune(self, keep: Iterable[str], min_age_seconds: float) -> int:
        """Deletes stored files whose key is not in `keep`.

        Files younger than `min_age_seconds` survive even when unlisted: the
        backend may have taken its list of referenced keys just before a
        generation finished, and that fresh audio must not be thrown away
        (it already cost quota). Returns how many files were removed.
        """
        keep_set = set(keep)
        cutoff = time.time() - min_age_seconds
        removed = 0

        for path in self._dir.glob("*.wav"):
            if path.stem in keep_set:
                continue
            try:
                if path.stat().st_mtime > cutoff:
                    continue
                path.unlink()
            except OSError:
                continue
            removed += 1

        # Leftovers of a crash between write and rename.
        for part in self._dir.glob("*.part"):
            try:
                if part.stat().st_mtime <= cutoff:
                    part.unlink()
            except OSError:
                continue

        return removed
