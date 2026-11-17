"""Tests for the Azure provider, with a fake transport: no network, no key."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from app.config import AzureSettings
from app.providers.azure import (
    AzureProvider,
    HttpResponse,
    RateLimiter,
    build_ssml,
    prepare_text,
)
from app.providers.base import (
    ProviderBusyError,
    ProviderFailedError,
    ProviderUnavailableError,
    UnknownVoiceError,
    Voice,
)
from app.providers.registry import build_registry

ALINA = "ro-RO-AlinaNeural"
#: Two little-endian int16 samples: 16384 and -16384.
PCM = np.array([16_384, -16_384], dtype="<i2").tobytes()

VOICE_LIST = [
    {"ShortName": ALINA, "LocalName": "Alina", "Locale": "ro-RO", "Gender": "Female"},
    {"ShortName": "ro-RO-EmilNeural", "LocalName": "Emil", "Locale": "ro-RO", "Gender": "Male"},
    {"ShortName": "en-US-JennyNeural", "LocalName": "Jenny", "Locale": "en-US", "Gender": "Female"},
]


def settings(**overrides: object) -> AzureSettings:
    values: dict[str, object] = {
        "key": "test-key",
        "region": "swedencentral",
        "voices": [ALINA],
        "max_requests_per_minute": 18,
    }
    values.update(overrides)
    return AzureSettings(**values)  # type: ignore[arg-type]


def ok(body: bytes = PCM) -> HttpResponse:
    return HttpResponse(200, {}, body)


def status(code: int, **headers: str) -> HttpResponse:
    return HttpResponse(code, {k.lower(): v for k, v in headers.items()}, b"")


class FakeTransport:
    """Plays back a script of responses (or errors) and records every call."""

    def __init__(self, *script: HttpResponse | Exception) -> None:
        self._script = list(script)
        self.calls: list[dict[str, object]] = []

    def __call__(
        self, method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float
    ) -> HttpResponse:
        self.calls.append({"method": method, "url": url, "headers": headers, "body": body})
        step = self._script.pop(0)

        if isinstance(step, Exception):
            raise step

        return step


class Sleeps:
    """Records pauses instead of taking them."""

    def __init__(self) -> None:
        self.delays: list[float] = []

    def __call__(self, seconds: float) -> None:
        self.delays.append(seconds)


def provider(transport: FakeTransport, sleeps: Sleeps | None = None, **overrides: object) -> AzureProvider:
    sleep = sleeps or Sleeps()
    return AzureProvider(
        settings(**overrides),
        transport=transport,
        limiter=RateLimiter(1_000, sleep=sleep),
        sleep=sleep,
    )


def sent_body(transport: FakeTransport, index: int = 0) -> str:
    body = transport.calls[index]["body"]
    assert isinstance(body, bytes)
    return body.decode("utf-8")


# --- text and SSML ---------------------------------------------------------


def test_escapes_xml_special_characters() -> None:
    assert prepare_text("Tom & Jerry <3 > 2", "ro") == "Tom &amp; Jerry &lt;3 &gt; 2"


def test_quotes_are_left_alone_since_they_would_only_add_billed_characters() -> None:
    assert prepare_text('Spune "da" și \'nu\'', "ro") == 'Spune "da" și \'nu\''


def test_converts_cedilla_to_comma_below_for_romanian_only() -> None:
    assert prepare_text("Şi ţara, Ţepeş, Şoapte", "ro") == "Și țara, Țepeș, Șoapte"
    assert prepare_text("ş", "en") == "ş"


def test_strips_characters_xml_cannot_carry() -> None:
    assert prepare_text("a\x00b\x0bc\x1fd\te\nf", "ro") == "abcd\te\nf"


def test_ssml_names_the_voice_and_its_locale() -> None:
    ssml = build_ssml("Bună", ALINA)

    assert "xml:lang='ro-RO'" in ssml
    assert f"<voice name='{ALINA}'>Bună</voice>" in ssml


# --- synthesis -------------------------------------------------------------


def test_synthesis_decodes_pcm_and_reports_billed_characters() -> None:
    transport = FakeTransport(ok())

    audio = provider(transport).synthesize("Salut & noroc", ALINA)

    assert audio.sample_rate == 24_000
    assert audio.samples.dtype == np.float32
    assert audio.samples.tolist() == [0.5, -0.5]
    # The escaped body, `&amp;` included, and neither <speak> nor <voice>.
    assert audio.billed_characters == len("Salut &amp; noroc") == 17


def test_billed_characters_count_code_points_not_bytes() -> None:
    audio = provider(FakeTransport(ok())).synthesize("Ștefan ține ăștia 😀", ALINA)

    assert audio.billed_characters == len("Ștefan ține ăștia 😀")


def test_request_carries_the_key_ssml_and_output_format() -> None:
    transport = FakeTransport(ok())

    provider(transport).synthesize("Ţara şi Ţepeş & Co", ALINA)

    call = transport.calls[0]
    headers = call["headers"]
    assert isinstance(headers, dict)
    assert call["method"] == "POST"
    assert call["url"] == "https://swedencentral.tts.speech.microsoft.com/cognitiveservices/v1"
    assert headers["Ocp-Apim-Subscription-Key"] == "test-key"
    assert headers["Content-Type"] == "application/ssml+xml"
    assert headers["X-Microsoft-OutputFormat"] == "raw-24khz-16bit-mono-pcm"
    assert "Țara și Țepeș &amp; Co" in sent_body(transport)


def test_blank_text_after_cleaning_is_silence_without_a_request() -> None:
    transport = FakeTransport()

    audio = provider(transport).synthesize("\x00\x01", ALINA)

    assert len(audio.samples) == 0
    assert audio.billed_characters == 0
    assert transport.calls == []


def test_an_odd_trailing_byte_is_dropped_rather_than_crashing() -> None:
    audio = provider(FakeTransport(ok(PCM + b"\x01"))).synthesize("Da", ALINA)

    assert len(audio.samples) == 2


def test_rejects_voices_that_are_not_configured() -> None:
    transport = FakeTransport()

    with pytest.raises(UnknownVoiceError):
        provider(transport).synthesize("Bună", "ro-RO-EmilNeural")

    assert transport.calls == []


# --- error mapping ---------------------------------------------------------


@pytest.mark.parametrize("code", [401, 403])
def test_a_rejected_key_is_unavailable_and_not_retried(code: int) -> None:
    transport = FakeTransport(status(code))
    sleeps = Sleeps()

    with pytest.raises(ProviderUnavailableError):
        provider(transport, sleeps).synthesize("Bună", ALINA)

    assert len(transport.calls) == 1
    assert sleeps.delays == []


def test_the_error_message_never_contains_the_key() -> None:
    with pytest.raises(ProviderUnavailableError) as raised:
        provider(FakeTransport(status(401))).synthesize("Bună", ALINA)

    assert "test-key" not in str(raised.value)


def test_throttling_waits_for_retry_after_then_succeeds() -> None:
    transport = FakeTransport(status(429, **{"Retry-After": "3"}), ok())
    sleeps = Sleeps()

    audio = provider(transport, sleeps).synthesize("Bună", ALINA)

    assert len(transport.calls) == 2
    assert sleeps.delays == [3.0]
    assert audio.billed_characters == 4


def test_throttling_without_retry_after_backs_off_exponentially() -> None:
    transport = FakeTransport(status(429), status(429), ok())
    sleeps = Sleeps()

    provider(transport, sleeps).synthesize("Bună", ALINA)

    assert sleeps.delays == [1.0, 2.0]


def test_a_huge_retry_after_is_capped() -> None:
    transport = FakeTransport(status(429, **{"Retry-After": "900"}), ok())
    sleeps = Sleeps()

    provider(transport, sleeps).synthesize("Bună", ALINA)

    assert sleeps.delays == [30.0]


def test_persistent_throttling_surfaces_as_busy_with_the_retry_after() -> None:
    transport = FakeTransport(*[status(429, **{"Retry-After": "7"})] * 4)

    with pytest.raises(ProviderBusyError) as raised:
        provider(transport).synthesize("Bună", ALINA)

    assert len(transport.calls) == 4
    assert raised.value.retry_after == 7.0


def test_server_errors_are_retried_then_succeed() -> None:
    transport = FakeTransport(status(503), status(500), ok())
    sleeps = Sleeps()

    provider(transport, sleeps).synthesize("Bună", ALINA)

    assert len(transport.calls) == 3
    assert sleeps.delays == [1.0, 2.0]


def test_persistent_server_errors_surface_as_failed() -> None:
    transport = FakeTransport(*[status(500)] * 4)

    with pytest.raises(ProviderFailedError):
        provider(transport).synthesize("Bună", ALINA)

    assert len(transport.calls) == 4


def test_network_errors_are_retried_then_surface_as_failed() -> None:
    transport = FakeTransport(OSError("boom"), ok())

    assert provider(transport).synthesize("Bună", ALINA).billed_characters == 4

    with pytest.raises(ProviderFailedError):
        provider(FakeTransport(*[OSError("down")] * 4)).synthesize("Bună", ALINA)


def test_a_bad_request_is_failed_at_once_without_retrying() -> None:
    transport = FakeTransport(status(400))
    sleeps = Sleeps()

    with pytest.raises(ProviderFailedError):
        provider(transport, sleeps).synthesize("Bună", ALINA)

    assert len(transport.calls) == 1
    assert sleeps.delays == []


# --- voices ----------------------------------------------------------------


def test_voices_are_empty_until_the_list_loads() -> None:
    assert provider(FakeTransport()).voices() == []


def test_only_configured_voices_are_exposed_with_azures_metadata() -> None:
    transport = FakeTransport(ok(json.dumps(VOICE_LIST).encode()))
    azure = provider(transport, voices=[ALINA, "ro-RO-EmilNeural", "ro-RO-NotARealNeural"])

    azure.load_voices()

    assert azure.voices() == [
        Voice(id=ALINA, name="Alina", language="ro", gender="female"),
        Voice(id="ro-RO-EmilNeural", name="Emil", language="ro", gender="male"),
    ]
    call = transport.calls[0]
    assert call["method"] == "GET"
    assert call["url"] == "https://swedencentral.tts.speech.microsoft.com/cognitiveservices/voices/list"


def test_an_unreadable_voice_list_is_a_failure() -> None:
    with pytest.raises(ProviderFailedError):
        provider(FakeTransport(ok(b"<html>not json</html>"))).load_voices()


def test_malformed_voice_names_are_dropped_from_the_configuration() -> None:
    azure = provider(FakeTransport(), voices=["ro-RO-Alina'/><x", ALINA, "nonsense"])

    with pytest.raises(UnknownVoiceError):
        azure.synthesize("Bună", "ro-RO-Alina'/><x")


# --- availability ----------------------------------------------------------


@pytest.mark.parametrize(
    "overrides",
    [{"key": ""}, {"region": ""}, {"region": "evil.example.com/"}, {"voices": []}],
)
def test_unavailable_without_a_key_region_or_voices(overrides: dict[str, object]) -> None:
    azure = provider(FakeTransport(), **overrides)

    assert azure.available is False
    assert azure.voices() == []

    with pytest.raises(ProviderUnavailableError):
        azure.synthesize("Bună", ALINA)


def test_the_registry_runs_without_azure_when_there_is_no_key(tmp_path: Path) -> None:
    registry = build_registry(["azure"], tmp_path, False, settings(key=""))

    assert registry.ready is False
    assert registry.engine == "none"


def test_settings_never_print_the_key() -> None:
    assert "test-key" not in repr(settings())


# --- rate limiter ----------------------------------------------------------


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


def test_limiter_lets_a_full_window_through_without_waiting() -> None:
    clock = FakeClock()
    limiter = RateLimiter(3, window_s=60, clock=clock, sleep=clock.sleep)

    for _ in range(3):
        limiter.acquire()

    assert clock.sleeps == []


def test_limiter_waits_until_the_oldest_call_leaves_the_window() -> None:
    clock = FakeClock()
    limiter = RateLimiter(3, window_s=60, clock=clock, sleep=clock.sleep)

    limiter.acquire()  # t=0
    clock.now = 10
    limiter.acquire()
    limiter.acquire()
    limiter.acquire()  # a fourth call: must wait for the t=0 call to expire

    assert clock.sleeps == [50.0]
    assert clock.now == 60.0


def test_limiter_frees_slots_as_time_passes() -> None:
    clock = FakeClock()
    limiter = RateLimiter(2, window_s=60, clock=clock, sleep=clock.sleep)

    limiter.acquire()
    limiter.acquire()
    clock.now = 61
    limiter.acquire()

    assert clock.sleeps == []


def test_every_retry_takes_a_limiter_slot() -> None:
    clock = FakeClock()
    transport = FakeTransport(status(429), status(429), ok())
    azure = AzureProvider(
        settings(),
        transport=transport,
        limiter=RateLimiter(2, window_s=60, clock=clock, sleep=clock.sleep),
        sleep=clock.sleep,
    )

    azure.synthesize("Bună", ALINA)

    # Two slots in the window; the third attempt had to wait for the first to
    # age out (the retry pauses of 1s and 2s elapsed in the meantime).
    assert len(transport.calls) == 3
    assert sum(clock.sleeps) >= 60.0
