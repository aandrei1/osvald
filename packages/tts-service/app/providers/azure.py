"""Azure AI Speech provider — neural voices over the REST API.

Azure exists here for one reason: it has a good Romanian female voice
(`ro-RO-AlinaNeural`) and nothing offline does. It is metered, so three things
set it apart from Piper and MMS:

* it is **optional**. With no `AZURE_SPEECH_KEY` the provider reports itself
  unavailable and the service runs on the offline engines alone;
* it **reports what it billed**. Azure charges per character of the request,
  markup included, so `Audio.billed_characters` carries that count for the
  backend's usage ledger;
* it **stays under the free tier's rate limit** (20 requests per 60 s) with a
  local limiter, and honours `Retry-After` when Azure throttles anyway.

Only the voices named in `TTS_AZURE_VOICES` are exposed. The key travels in a
request header and is never logged.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from xml.sax.saxutils import escape

import numpy as np

from app.config import AzureSettings
from app.providers.base import (
    Audio,
    Gender,
    ProviderBusyError,
    ProviderFailedError,
    ProviderUnavailableError,
    UnknownVoiceError,
    Voice,
)

logger = logging.getLogger("osvald.tts.azure")

#: 16-bit mono PCM with no header, so decoding is a `frombuffer`. The service
#: wraps it in a WAV itself, like every other provider's output.
_OUTPUT_FORMAT = "raw-24khz-16bit-mono-pcm"
_SAMPLE_RATE = 24_000

_REQUEST_TIMEOUT_S = 30.0
#: Attempts per request, the first included.
_MAX_ATTEMPTS = 4
#: Longest pause between attempts, whatever `Retry-After` says.
_MAX_BACKOFF_S = 30.0

#: `ro-RO-AlinaNeural`, `ro-RO-Elena:MAI-Voice-2`. Strict on purpose: the name
#: goes into an SSML attribute, so anything outside this set is dropped.
_VOICE_NAME = re.compile(r"^[A-Za-z]{2,3}-[A-Za-z0-9]{2,8}-[A-Za-z0-9:._]+$")
_REGION = re.compile(r"^[a-z0-9]+$")

#: Characters XML 1.0 cannot carry; Azure rejects the whole request over one.
_XML_INVALID = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f]")
#: Romanian OCR and older keyboards produce cedilla `ş ţ`; Azure reads the
#: comma-below `ș ț` correctly, and they are the standard forms.
_COMMA_BELOW = str.maketrans({"ş": "ș", "Ş": "Ș", "ţ": "ț", "Ţ": "Ț"})

_GENDERS: dict[str, Gender] = {"female": "female", "male": "male"}


@dataclass(frozen=True)
class HttpResponse:
    """What the provider needs from an HTTP answer."""

    status: int
    #: Header names in lower case.
    headers: dict[str, str]
    body: bytes


#: `(method, url, headers, body, timeout_s) -> response`. Raises `OSError` when
#: the network fails. A seam so tests never touch the network.
Transport = Callable[[str, str, dict[str, str], bytes | None, float], HttpResponse]


def _urllib_transport(
    method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float
) -> HttpResponse:
    request = urllib.request.Request(url, data=body, headers=headers, method=method)

    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - https URL built below
            return HttpResponse(
                response.status, {k.lower(): v for k, v in response.headers.items()}, response.read()
            )
    except urllib.error.HTTPError as error:
        # A non-2xx answer is information, not a network failure.
        return HttpResponse(error.code, {k.lower(): v for k, v in error.headers.items()}, error.read())


class RateLimiter:
    """Sliding window: at most `max_calls` in any `window_s` seconds.

    `acquire()` blocks until a slot is free. Synthesis runs in a worker thread,
    so waiting here delays that one line without stalling the service.
    """

    def __init__(
        self,
        max_calls: int,
        window_s: float = 60.0,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self._max_calls = max(1, max_calls)
        self._window_s = window_s
        self._clock = clock
        self._sleep = sleep
        self._calls: deque[float] = deque()
        self._lock = threading.Lock()

    def acquire(self) -> None:
        while True:
            with self._lock:
                now = self._clock()

                while self._calls and now - self._calls[0] >= self._window_s:
                    self._calls.popleft()

                if len(self._calls) < self._max_calls:
                    self._calls.append(now)
                    return

                wait = self._window_s - (now - self._calls[0])

            self._sleep(max(wait, 0.0))


def prepare_text(text: str, language: str) -> str:
    """The text as it goes into the SSML body, escaped and cleaned.

    Azure bills the characters of this string, so its length is the billable
    count. Escaping counts: `&` costs five characters as `&amp;`.
    """
    cleaned = _XML_INVALID.sub("", text)

    if language == "ro":
        cleaned = cleaned.translate(_COMMA_BELOW)

    return escape(cleaned)


def build_ssml(body: str, voice_name: str) -> str:
    """One `<voice>` in one `<speak>`. Neither wrapper tag is billed."""
    locale = voice_name.rsplit("-", 1)[0]

    return (
        f"<speak version='1.0' xml:lang='{locale}' xmlns='http://www.w3.org/2001/10/synthesis'>"
        f"<voice name='{voice_name}'>{body}</voice></speak>"
    )


class AzureProvider:
    """Speech from Azure AI Speech."""

    name = "azure"

    def __init__(
        self,
        settings: AzureSettings,
        transport: Transport = _urllib_transport,
        limiter: RateLimiter | None = None,
        sleep: Callable[[float], None] = time.sleep,
        load_voices_in_background: bool = False,
    ) -> None:
        self._key = settings.key
        self._region = settings.region
        self._voice_names = self._valid_voice_names(settings.voices)
        self._transport = transport
        self._limiter = limiter or RateLimiter(settings.max_requests_per_minute)
        self._sleep = sleep
        # Replaced as a whole, never edited, so readers need no lock.
        self._voices: list[Voice] = []
        self._available = self._probe()

        if self._available and load_voices_in_background:
            threading.Thread(target=self._load_voices_until_done, daemon=True).start()

    @staticmethod
    def _valid_voice_names(names: list[str]) -> list[str]:
        valid = [name for name in names if _VOICE_NAME.match(name)]

        for name in names:
            if name not in valid:
                logger.warning("ignoring malformed Azure voice name %r", name)

        return valid

    def _probe(self) -> bool:
        if not self._key:
            logger.info("AZURE_SPEECH_KEY is not set; the Azure provider is disabled")
            return False

        if not _REGION.match(self._region):
            logger.warning("AZURE_SPEECH_REGION is missing or malformed; the Azure provider is disabled")
            return False

        if not self._voice_names:
            logger.warning("no Azure voices configured; the Azure provider is disabled")
            return False

        return True

    @property
    def available(self) -> bool:
        return self._available

    def voices(self) -> list[Voice]:
        """The configured voices Azure confirmed, from memory only.

        Empty until the list has loaded: this is called from `/voices` and the
        health probe, which must never wait on the network.
        """
        return list(self._voices) if self._available else []

    def load_voices(self) -> None:
        """Fetches Azure's voice list and keeps the configured voices from it."""
        url = f"https://{self._region}.tts.speech.microsoft.com/cognitiveservices/voices/list"
        response = self._send("GET", url, {}, None)

        try:
            listed = json.loads(response.body)
        except ValueError as error:
            raise ProviderFailedError("Azure returned an unreadable voice list") from error

        by_name = {item.get("ShortName"): item for item in listed if isinstance(item, dict)}
        voices: list[Voice] = []

        for name in self._voice_names:
            item = by_name.get(name)

            if item is None:
                logger.warning("Azure does not offer %s in region %s", name, self._region)
                continue

            voices.append(
                Voice(
                    id=name,
                    name=str(item.get("LocalName") or name),
                    language=str(item.get("Locale") or name).split("-")[0].lower(),
                    gender=_GENDERS.get(str(item.get("Gender", "")).lower(), "unknown"),
                )
            )

        self._voices = voices
        logger.info("Azure voices ready: %s", ", ".join(voice.id for voice in voices) or "none")

    def _load_voices_until_done(self) -> None:
        """Startup must not depend on Azure being reachable, so retry quietly."""
        delay = 5.0

        while True:
            try:
                self.load_voices()
                return
            except (ProviderBusyError, ProviderFailedError) as error:
                logger.warning("could not load the Azure voice list (%s); retrying in %.0fs", error, delay)
            except ProviderUnavailableError as error:
                # A rejected key stays rejected; do not hammer Azure with it.
                logger.warning("could not load the Azure voice list: %s", error)
                return

            self._sleep(delay)
            delay = min(delay * 2, 300.0)

    def synthesize(self, text: str, voice_id: str) -> Audio:
        if not self._available:
            raise ProviderUnavailableError("Azure speech is not configured")

        if voice_id not in self._voice_names:
            raise UnknownVoiceError(voice_id)

        language = voice_id.split("-", 1)[0].lower()
        body = prepare_text(text, language)

        if not body.strip():
            return Audio(np.zeros(0, dtype=np.float32), _SAMPLE_RATE)

        url = f"https://{self._region}.tts.speech.microsoft.com/cognitiveservices/v1"
        headers = {
            "Content-Type": "application/ssml+xml",
            "X-Microsoft-OutputFormat": _OUTPUT_FORMAT,
        }
        response = self._send("POST", url, headers, build_ssml(body, voice_id).encode("utf-8"))

        pcm = response.body[: len(response.body) - len(response.body) % 2]
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32_768.0

        return Audio(samples, _SAMPLE_RATE, billed_characters=len(body))

    def _send(self, method: str, url: str, headers: dict[str, str], body: bytes | None) -> HttpResponse:
        """One request, with the error policy of the whole provider.

        * 401 / 403: the key or region is wrong. Not retried; the provider is
          unusable until someone fixes it.
        * 429: wait as long as `Retry-After` says (a backoff when it does not),
          then try again. Azure often throttles one voice in one region for
          capacity reasons, which a short wait clears.
        * 5xx and network errors: a couple of retries with a growing pause.
        * any other 4xx: our request is wrong, so retrying cannot help.

        Azure bills only requests it processed, so a failed attempt costs no
        characters. Every attempt takes a limiter slot, since Azure counts them.
        """
        sent_headers = {
            **headers,
            "Ocp-Apim-Subscription-Key": self._key,
            "User-Agent": "osvald-tts",
        }
        last_retry_after: float | None = None

        for attempt in range(1, _MAX_ATTEMPTS + 1):
            self._limiter.acquire()
            backoff = min(2.0 ** (attempt - 1), _MAX_BACKOFF_S)

            try:
                response = self._transport(method, url, sent_headers, body, _REQUEST_TIMEOUT_S)
            except OSError as error:
                logger.warning("Azure request failed (%s), attempt %d", type(error).__name__, attempt)
                failure: Exception = ProviderFailedError("Azure could not be reached")
                delay = backoff
            else:
                status = response.status

                if 200 <= status < 300:
                    return response

                if status in (401, 403):
                    raise ProviderUnavailableError(f"Azure rejected the speech key (HTTP {status})")

                if status == 429:
                    last_retry_after = _retry_after(response)
                    delay = min(last_retry_after if last_retry_after is not None else backoff, _MAX_BACKOFF_S)
                    failure = ProviderBusyError("Azure is throttling requests", last_retry_after)
                elif status >= 500:
                    delay = backoff
                    failure = ProviderFailedError(f"Azure failed (HTTP {status})")
                else:
                    raise ProviderFailedError(f"Azure rejected the request (HTTP {status})")

                logger.warning("Azure answered HTTP %d, attempt %d", status, attempt)

            if attempt == _MAX_ATTEMPTS:
                raise failure

            self._sleep(delay)

        raise AssertionError("unreachable")  # pragma: no cover - the loop always returns or raises


def _retry_after(response: HttpResponse) -> float | None:
    """Seconds from a `Retry-After` header. The HTTP-date form is ignored."""
    raw = response.headers.get("retry-after")

    if raw is None:
        return None

    try:
        return max(float(raw), 0.0)
    except ValueError:
        return None
