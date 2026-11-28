import asyncio
import base64
import io
import threading
import wave
from dataclasses import replace
from hashlib import sha256
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image, PngImagePlugin

from app import panels
from app.main import app
from app.schemas import Extraction, SafetyRefusal
from app.settings import MAX_IMAGE_BYTES, MAX_PANEL_BODY_BYTES, MAX_WAV_BYTES, Settings
from app.tts import TTSService
from app.vision import VisionService


def image_bytes(fmt="PNG", image=None, **kwargs):
    result = io.BytesIO()
    if image is None:
        image = Image.new("RGB", (16, 12), "white")
    image.save(result, format=fmt, **kwargs)
    return result.getvalue()


def sample_wav():
    result = io.BytesIO()
    with wave.open(result, "wb") as writer:
        writer.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
        writer.writeframes(b"\x01\x00\xff\xff")
    return result.getvalue()


@pytest.fixture
def services(monkeypatch):
    extract = AsyncMock(return_value=Extraction(segments=["Hello there!"]))
    synthesize = AsyncMock(return_value=sample_wav())
    monkeypatch.setattr(VisionService, "extract", extract)
    monkeypatch.setattr(TTSService, "synthesize", synthesize)
    return extract, synthesize


@pytest.fixture
def client(services):
    with TestClient(app) as session:
        yield session


def upload(client, data=None, **kwargs):
    if data is None:
        data = image_bytes()
    return client.post("/process-panel", files={"image": ("wrong.gif", data, "image/gif")}, **kwargs)


def assert_error(response, status, code):
    assert response.status_code == status, response.text
    assert response.json() == {"status": "error", "code": code}


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "WEBP"])
def test_sniffs_decoded_format_and_returns_wav(client, services, fmt):
    response = upload(client, image_bytes(fmt))
    assert response.status_code == 200, response.text
    audio = response.json()
    assert set(audio) == {"status", "mimeType", "audioBase64"}
    assert audio["status"] == "audio"
    assert audio["mimeType"] == "audio/wav"
    with wave.open(io.BytesIO(base64.b64decode(audio["audioBase64"], validate=True))) as wav:
        assert (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) == (1, 2, 24000)
        assert wav.readframes(2) == b"\x01\x00\xff\xff"
    extract, synthesize = services
    with Image.open(io.BytesIO(extract.call_args.args[0])) as normalized:
        assert (normalized.format, normalized.mode, normalized.size) == ("JPEG", "RGB", (16, 12))
    synthesize.assert_awaited_once_with("Hello there!")


def test_normalizes_exif_orientation_and_resizes(client, services):
    original = Image.new("RGB", (2400, 1200), "red")
    original.paste("blue", (1200, 0, 2400, 1200))
    exif = Image.Exif()
    exif[274] = 6
    exif[270] = "Original description"
    response = upload(client, image_bytes("JPEG", original, exif=exif, icc_profile=b"original"))
    assert response.status_code == 200
    with Image.open(io.BytesIO(services[0].call_args.args[0])) as normalized:
        assert normalized.size == (1024, 2048)
        assert normalized.getpixel((512, 200))[0] > 240
        assert normalized.getpixel((512, 1840))[2] > 240
        assert not normalized.getexif()
        assert "icc_profile" not in normalized.info


def test_flattens_transparency_and_hash_is_independent_of_metadata(client, services):
    original = Image.new("RGBA", (48, 16), (0, 0, 255, 0))
    original.paste((255, 0, 0, 128), (16, 0, 32, 16))
    original.paste((255, 0, 0, 255), (32, 0, 48, 16))
    metadata = PngImagePlugin.PngInfo()
    metadata.add_text("Comment", "Unrelated source metadata")
    assert upload(client, image_bytes(image=original)).status_code == 200
    assert upload(client, image_bytes(image=original, pnginfo=metadata)).status_code == 200
    first, second = [call.args[0] for call in services[0].await_args_list]
    assert sha256(first).digest() == sha256(second).digest()
    with Image.open(io.BytesIO(second)) as normalized:
        assert normalized.getpixel((4, 8)) == (255, 255, 255)
        red, green, blue = normalized.getpixel((24, 8))
        assert red > 245 and 120 <= green <= 135 and 120 <= blue <= 135
        red, green, blue = normalized.getpixel((44, 8))
        assert red > 245 and green < 10 and blue < 10


@pytest.mark.parametrize("data", [b"not an image", image_bytes("GIF"), image_bytes()[:-1], image_bytes("JPEG")[:-2]])
def test_rejects_unsupported_corrupt_and_truncated_images(client, services, data):
    assert_error(upload(client, data), 415, "unsupported_image")
    services[0].assert_not_awaited()


@pytest.mark.parametrize("fmt", ["PNG", "WEBP"])
def test_rejects_animated_images(client, services, fmt):
    first = Image.new("RGB", (20, 16), "white")
    second = Image.new("RGB", (20, 16), "black")
    animation = image_bytes(fmt, first, save_all=True, append_images=[second], duration=100, loop=0)
    assert_error(upload(client, animation), 415, "unsupported_image")
    services[0].assert_not_awaited()


def test_rejects_excess_pixels_before_loading_image(client, services, monkeypatch):
    oversized = image_bytes(image=Image.new("1", (4001, 4000)))

    def fail_on_load(*args, **kwargs):
        pytest.fail("Pixel decoding should not start for an oversized image")

    monkeypatch.setattr(PngImagePlugin.PngImageFile, "load", fail_on_load)
    assert_error(upload(client, oversized), 413, "too_large")
    services[0].assert_not_awaited()


def test_limits_image_bytes_independently_of_body_bytes(client, services):
    jpeg = image_bytes("JPEG")
    data = jpeg + b"\x00" * (MAX_IMAGE_BYTES - len(jpeg))
    assert upload(client, data).status_code == 200
    assert_error(upload(client, data + b"\x00"), 413, "too_large")
    assert services[0].await_count == 1


def test_counts_streamed_body_before_parsing_even_with_small_content_length(services, monkeypatch):
    async def fail_on_parse(*args, **kwargs):
        pytest.fail("Multipart parsing should not start for an oversized body")

    async def oversized_stream():
        chunk = b"x" * (1024 * 1024)
        for _ in range(8):
            yield chunk
        yield b"x" * (MAX_PANEL_BODY_BYTES - MAX_IMAGE_BYTES + 1)
        pytest.fail("The endpoint should stop reading at the body limit")

    async def run():
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as session:
            response = await session.post("/process-panel", content=oversized_stream(), headers={
                "Content-Type": "multipart/form-data; boundary=test", "Content-Length": "10",
            })
            assert_error(response, 413, "too_large")

    monkeypatch.setattr(panels._PanelMultipartParser, "parse", fail_on_parse)
    asyncio.run(run())
    services[0].assert_not_awaited()


def test_requires_exactly_one_binary_image_field(client, services):
    part = ("panel.png", image_bytes(), "image/png")
    invalid = [
        {},
        {"files": {"other": part}},
        {"files": [("image", part), ("image", part)]},
        {"files": {"image": part}, "data": {"extra": "text"}},
        {"files": {"image": (None, "text")}},
        {"files": {"image": ("empty.png", b"")}},
        {"content": b"not multipart", "headers": {"Content-Type": "multipart/form-data; boundary=test"}},
        {"content": b"missing boundary", "headers": {"Content-Type": "multipart/form-data"}},
        {
            "content": b'--test\r\nContent-Disposition: form-data; name="image"; filename="panel.png"\r\n\r\n'
            + part[1] + b"\r\n--test-",
            "headers": {"Content-Type": "multipart/form-data; boundary=test"},
        },
    ]
    for request in invalid:
        assert_error(client.post("/process-panel", **request), 400, "invalid_upload")
    services[0].assert_not_awaited()


def test_enforces_origin_boundary_without_wildcard_cors(client, services):
    for origin in ("https://reader.example", "http://localhost:8000", "null", "chrome-extension://invalid"):
        assert_error(upload(client, headers={"Origin": origin}), 403, "origin_denied")
    response = upload(client, headers={"Origin": "chrome-extension://" + "a" * 32})
    assert response.status_code == 200
    assert "Access-Control-Allow-Origin" not in response.headers
    assert services[0].await_count == 1


@pytest.mark.parametrize(("extraction", "reason"), [
    (Extraction(segments=["...?!", "123", "\u4f60\u597d", " \n "]), "silent"),
    (SafetyRefusal(status="safety_refusal"), "safety_refusal"),
])
def test_terminal_skips_do_not_synthesize(client, services, extraction, reason):
    services[0].return_value = extraction
    response = upload(client)
    assert response.status_code == 200
    assert response.json() == {"status": "skipped", "reason": reason}
    services[1].assert_not_awaited()


def test_cleans_segments_and_caps_at_word_boundary(client, services):
    segments = [" \t Wait,\n here. ", "?!", "123", " \u00c9coute. "] + ["sentence " * 20] * 4
    services[0].return_value = Extraction(segments=segments)
    assert upload(client).status_code == 200
    full_text = "Wait, here. \u00c9coute. " + " ".join(["sentence"] * 80)
    expected = full_text[:600].rpartition(" ")[0]
    assert len(expected) <= 600 and len(expected) + len(" sentence") > 600
    services[1].assert_awaited_once_with(expected)


def test_maps_extraction_speech_and_wav_size_failures(client, services):
    extract, synthesize = services
    extract.side_effect = OSError("cache unavailable")
    assert_error(upload(client), 502, "vision_unavailable")
    synthesize.assert_not_awaited()
    extract.side_effect = None
    synthesize.side_effect = RuntimeError("model unavailable")
    assert_error(upload(client), 503, "tts_unavailable")
    synthesize.side_effect = None
    synthesize.return_value = b"x" * (MAX_WAV_BYTES + 1)
    assert_error(upload(client), 503, "tts_unavailable")


def test_rejects_fourth_active_request_and_recovers(services):
    async def run():
        release = asyncio.Event()
        admitted = asyncio.Event()

        async def block_extraction(jpeg):
            if services[0].await_count == 3:
                admitted.set()
            await release.wait()
            return Extraction(segments=[])

        services[0].side_effect = block_extraction
        async with app.router.lifespan_context(app), httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as session:
            tasks = [asyncio.create_task(upload(session)) for _ in range(3)]
            try:
                await asyncio.wait_for(admitted.wait(), 5)
                tasks[0].cancel()
                with pytest.raises(asyncio.CancelledError):
                    await tasks[0]
                assert_error(await upload(session), 503, "busy")
            finally:
                release.set()
                responses = await asyncio.gather(*tasks[1:])
            assert [response.status_code for response in responses] == [200, 200]
            assert (await upload(session)).status_code == 200

    asyncio.run(run())


def test_cpu_slot_keeps_native_work_serial_after_cancellation():
    async def run():
        cpu = panels._CPUWorkSlot()
        started = asyncio.Event()
        release = threading.Event()
        loop = asyncio.get_running_loop()

        def native_work():
            loop.call_soon_threadsafe(started.set)
            assert release.wait(5)

        first = asyncio.create_task(cpu.run(asyncio.to_thread, native_work))
        other_work = AsyncMock()
        second = None
        try:
            await asyncio.wait_for(started.wait(), 5)
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
            second = asyncio.create_task(cpu.run(other_work))
            await asyncio.sleep(0)
            other_work.assert_not_called()
        finally:
            release.set()
        await asyncio.wait_for(second, 5)
        other_work.assert_awaited_once()

    asyncio.run(run())


def test_gemini_has_its_own_serial_slot_and_ocr_uses_the_cpu_slot(tmp_path, monkeypatch):
    async def run():
        base = Settings(tmp_path / "model", tmp_path / "voices", cache_path=tmp_path / "cache.sqlite3")
        settings = replace(base, gemini_model="fake", gemini_api_key="fake")
        cpu = panels._CPUWorkSlot()
        vision = panels._PanelVisionService(settings, cpu)
        gemini_started = asyncio.Event()
        release_gemini = asyncio.Event()

        async def gemini_call(jpeg):
            gemini_started.set()
            await release_gemini.wait()
            return None

        gemini = AsyncMock(side_effect=gemini_call)
        ocr = AsyncMock(return_value=Extraction(segments=[]))
        monkeypatch.setattr(VisionService, "_extract_gemini", gemini)
        monkeypatch.setattr(VisionService, "_extract_ocr", ocr)
        first = asyncio.create_task(vision._extract_gemini(b"first"))
        second = None
        try:
            await asyncio.wait_for(gemini_started.wait(), 5)
            second = asyncio.create_task(vision._extract_gemini(b"second"))
            await asyncio.wait_for(vision._extract_ocr(b"already normalized"), 5)
            assert gemini.await_count == 1
            assert ocr.await_count == 1
        finally:
            release_gemini.set()
        await asyncio.wait_for(asyncio.gather(first, second), 5)
        assert gemini.await_count == 2

        async def cpu_work():
            queued_ocr = asyncio.create_task(vision._extract_ocr(b"waiting"))
            await asyncio.sleep(0)
            assert ocr.await_count == 1
            return queued_ocr

        queued_ocr = await cpu.run(cpu_work)
        await asyncio.wait_for(queued_ocr, 5)
        assert ocr.await_count == 2

    asyncio.run(run())
