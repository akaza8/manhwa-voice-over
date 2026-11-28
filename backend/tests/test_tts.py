import asyncio
import io
import threading
import wave

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app import tts
from app.main import app
from app.settings import BACKEND_DIR, Settings
from app.tts import TTSService, TTSUnavailableError


@pytest.fixture
def model_paths(tmp_path):
    model_path = tmp_path / "kokoro-v1.0.onnx"
    voices_path = tmp_path / "voices-v1.0.bin"
    model_path.touch()
    voices_path.touch()
    return model_path, voices_path


@pytest.fixture
def fake_kokoro(monkeypatch):
    calls = []

    class FakeKokoro:
        def create(self, text, *, voice, lang, speed):
            calls.append((text, voice, lang, speed))
            return np.array([-1.25, 0.5, 1.25], dtype=np.float32), 22050

    instance = FakeKokoro()
    loads = []

    def load(model_path, voices_path):
        loads.append((model_path, voices_path))
        return instance

    monkeypatch.setattr(tts, "_load_kokoro", load)
    return instance, calls, loads


def test_health_checks_both_model_files(monkeypatch, model_paths, fake_kokoro):
    model_path, voices_path = model_paths
    monkeypatch.setenv("KOKORO_MODEL_PATH", str(model_path))
    monkeypatch.setenv("KOKORO_VOICES_PATH", str(voices_path))

    with TestClient(app) as client:
        response = client.get("/health")
        assert response.status_code == 200
        assert response.json() == {"status": "ok", "ttsReady": True}
        voices_path.unlink()
        response = client.get("/health")
        assert response.status_code == 200
        assert response.json() == {"status": "ok", "ttsReady": False}

    assert fake_kokoro[2] == []


def test_relative_model_path_is_independent_of_working_directory(
    monkeypatch, tmp_path
):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("KOKORO_MODEL_PATH", "models/custom.onnx")
    assert Settings.load().kokoro_model_path == BACKEND_DIR / "models/custom.onnx"


def test_synthesizes_mono_pcm16_and_loads_once(model_paths, fake_kokoro):
    _, calls, loads = fake_kokoro

    async def run():
        service = TTSService(*model_paths)
        assert loads == []
        first, second = await asyncio.gather(
            service.synthesize("Hello"), service.synthesize("Again")
        )
        assert first == second
        return first

    audio = asyncio.run(run())
    with wave.open(io.BytesIO(audio), "rb") as wav:
        assert wav.getnchannels() == 1
        assert wav.getsampwidth() == 2
        assert wav.getframerate() == 22050
        assert wav.getnframes() == 3
        assert wav.readframes(3) == b"\x00\x80\x00\x40\xff\x7f"

    assert loads == [model_paths]
    assert calls == [
        ("Hello", "af_heart", "en-us", 1.0),
        ("Again", "af_heart", "en-us", 1.0),
    ]


def test_missing_model_fails_on_synthesis(model_paths, fake_kokoro):
    model_paths[0].unlink()

    async def run():
        with pytest.raises(TTSUnavailableError, match="kokoro-v1.0.onnx"):
            await TTSService(*model_paths).synthesize("Hello")

    asyncio.run(run())
    assert fake_kokoro[2] == []


def test_failed_initialization_can_retry(monkeypatch, model_paths, fake_kokoro):
    load = tts._load_kokoro

    def fail(*paths):
        raise OSError("invalid model")

    async def run():
        service = TTSService(*model_paths)
        monkeypatch.setattr(tts, "_load_kokoro", fail)
        with pytest.raises(TTSUnavailableError, match="Failed to initialize"):
            await service.synthesize("Hello")
        monkeypatch.setattr(tts, "_load_kokoro", load)
        assert await service.synthesize("Hello")

    asyncio.run(run())


def test_punctuation_never_reaches_kokoro(model_paths, fake_kokoro):
    async def run():
        service = TTSService(*model_paths)
        with pytest.raises(ValueError, match="letter or number"):
            await service.synthesize(" ...?! — ")

    asyncio.run(run())
    assert fake_kokoro[2] == []


@pytest.mark.parametrize("cancel_first", [False, True])
def test_inference_is_serial_even_if_first_waiter_is_cancelled(
    monkeypatch, model_paths, fake_kokoro, cancel_first
):
    instance, calls, _ = fake_kokoro
    create = instance.create
    release_first = threading.Event()
    second_started = threading.Event()

    async def run():
        loop = asyncio.get_running_loop()
        first_started = asyncio.Event()
        second_requested = asyncio.Event()

        def blocking_create(text, **kwargs):
            if text == "First":
                loop.call_soon_threadsafe(first_started.set)
                assert release_first.wait(timeout=5)
            else:
                second_started.set()
            return create(text, **kwargs)

        monkeypatch.setattr(instance, "create", blocking_create)
        service = TTSService(*model_paths)

        async def second_call():
            second_requested.set()
            return await service.synthesize("Second")

        first = asyncio.create_task(service.synthesize("First"))
        try:
            await asyncio.wait_for(first_started.wait(), timeout=5)
            if cancel_first:
                first.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(first, timeout=1)

            second = asyncio.create_task(second_call())
            await asyncio.wait_for(second_requested.wait(), timeout=5)
            assert not await asyncio.to_thread(second_started.wait, 0.1)
        finally:
            release_first.set()

        if not cancel_first:
            assert await first
        assert await asyncio.wait_for(second, timeout=5)
        assert [call[0] for call in calls] == ["First", "Second"]

    asyncio.run(run())
