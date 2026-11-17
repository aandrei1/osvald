"""Point the service's directories at a temp folder before `app` is imported."""

import os
import tempfile

_root = tempfile.mkdtemp(prefix="osvald-tts-tests-")
os.environ.setdefault("TTS_DATA_DIR", f"{_root}/data")
os.environ.setdefault("TTS_STORE_DIR", f"{_root}/library")
os.environ.setdefault("TTS_PROVIDERS", "")
