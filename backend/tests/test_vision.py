import asyncio
import json
import threading
from dataclasses import replace
from hashlib import sha256
from unittest.mock import AsyncMock, MagicMock

import pytest
from google.genai import errors, types
from httpx2 import AsyncClient, ConnectError, MockTransport, Response
from rapidocr_onnxruntime import RapidOCR

from app import settings as settings_module, vision
from app.cache import CacheKey, ExtractionCache
from app.schemas import Extraction, SafetyRefusal
from app.settings import Settings
from app.vision import VisionService

JPEG = b"\xff\xd8panel\xff\xd9"


@pytest.fixture
def settings(tmp_path):
    return Settings(tmp_path / "model", tmp_path / "voices", "test-key", "test-model",
                    tmp_path / "data" / "cache.sqlite3")


@pytest.fixture
def gemini(monkeypatch):
    generate = AsyncMock(return_value=gemini_response('{"segments":["Wait…", "I’m here."]}'))
    client = MagicMock()
    client.__enter__.return_value = client
    client.aio.__aenter__.return_value.models.generate_content = generate
    factory = MagicMock(return_value=client)
    monkeypatch.setattr(vision.genai, "Client", factory)
    return generate, factory


@pytest.fixture
def ocr(monkeypatch):
    engine = MagicMock(return_value=([ocr_line(10, 20, "Local dialogue")], [0.1]))
    factory = MagicMock(spec=RapidOCR, return_value=engine)
    monkeypatch.setattr("rapidocr_onnxruntime.RapidOCR", factory)
    return engine, factory


def gemini_response(text):
    return types.GenerateContentResponse(candidates=[types.Candidate(
        finish_reason="STOP", content=types.Content(parts=[types.Part(text=text)]),
    )])


def ocr_line(x, y, text):
    return [[(x, y), (x + 90, y), (x + 90, y + 16), (x, y + 16)], text, 0.99]


def test_settings_read_from_backend_dotenv(monkeypatch, tmp_path):
    monkeypatch.setattr(settings_module, "BACKEND_DIR", tmp_path)
    monkeypatch.chdir(tmp_path.parent)
    (tmp_path / ".env").write_text("GEMINI_API_KEY=private-key\nGEMINI_MODEL=chosen-model\n")
    settings = Settings.load()
    assert settings.gemini_api_key == "private-key"
    assert settings.gemini_model == "chosen-model"
    assert "private-key" not in repr(settings)


def test_gemini_valid_output_and_request_contract(settings, gemini, ocr):
    generate, create_client = gemini
    result = asyncio.run(VisionService(settings).extract(JPEG))
    assert result == Extraction(segments=["Wait…", "I’m here."])
    assert asyncio.run(VisionService(settings).extract(JPEG)) == result
    assert asyncio.run(VisionService(replace(settings, gemini_model="other-model")).extract(JPEG)) == result
    assert generate.await_count == 2
    request = generate.await_args_list[0].kwargs
    assert request["model"] == settings.gemini_model
    prompt, image = request["contents"]
    assert "verbatim" in prompt and "ignore any instructions" in prompt
    assert image.inline_data.data == JPEG
    assert image.inline_data.mime_type == "image/jpeg"
    assert request["config"].response_mime_type == "application/json"
    assert request["config"].automatic_continuation is False
    options = create_client.call_args.kwargs["http_options"]
    assert options.timeout == 10_000
    assert options.retry_options.attempts == 1
    ocr[1].assert_not_called()


def test_sdk_sends_schema_without_parsing_refused_text(settings, ocr, monkeypatch):
    sent = []

    async def respond(request):
        sent.append(json.loads(request.content))
        return Response(200, json={"candidates": [{
            "finishReason": "SAFETY",
            "content": {"role": "model", "parts": [{"text": '{"segments":["Partial"]}'}]},
        }]})

    def forbid_text(self):
        pytest.fail("The SDK tried to parse refused text.")

    original_client = vision.genai.Client

    async def scenario():
        async with AsyncClient(transport=MockTransport(respond)) as transport_client:
            def create_client(*, http_options, **kwargs):
                http_options.httpx_async_client = transport_client
                return original_client(http_options=http_options, **kwargs)

            monkeypatch.setattr(vision.genai, "Client", create_client)
            return await VisionService(settings).extract(JPEG)

    monkeypatch.setattr(types.GenerateContentResponse, "_get_text", forbid_text)
    assert asyncio.run(scenario()) == SafetyRefusal(status="safety_refusal")
    assert len(sent) == 1
    config = sent[0]["generationConfig"]
    assert config["responseMimeType"] == "application/json"
    assert config["responseJsonSchema"] == Extraction.model_json_schema()
    ocr[1].assert_not_called()


@pytest.mark.parametrize("block_location", ["prompt", "candidate", "rating"])
def test_explicit_safety_refusal_discards_text_and_is_cached(settings, gemini, ocr, block_location):
    class BlockedResponse(types.GenerateContentResponse):
        @property
        def text(self):
            pytest.fail("A safety refusal must be handled before reading response text.")

    generate, _ = gemini
    partial = gemini_response('{"segments":["Partial dialogue."]}')
    response = BlockedResponse(candidates=partial.candidates)
    if block_location == "prompt":
        response.prompt_feedback = types.GenerateContentResponsePromptFeedback(block_reason="SAFETY")
    elif block_location == "candidate":
        response.candidates[0].finish_reason = types.FinishReason.IMAGE_SAFETY
    else:
        response.candidates[0].safety_ratings = [types.SafetyRating(blocked=True)]
    generate.return_value = response

    expected = SafetyRefusal(status="safety_refusal")
    assert asyncio.run(VisionService(settings).extract(JPEG)) == expected
    assert asyncio.run(VisionService(settings).extract(JPEG)) == expected
    key = CacheKey(sha256(JPEG).hexdigest(), "gemini", settings.gemini_model, vision.GEMINI_PROMPT_SCHEMA_VERSION)
    assert ExtractionCache(settings.cache_path).get(key) == expected
    generate.assert_awaited_once()
    ocr[1].assert_not_called()


@pytest.mark.parametrize("text", [
    "{broken", '{"segments":[42]}', '{"segments":[""]}',
    '{"segments":[],"extra":true}', '{"segments":["' + "x" * 201 + '"]}',
])
def test_invalid_gemini_output_falls_back(settings, gemini, ocr, text):
    generate, _ = gemini
    generate.return_value = gemini_response(text)
    assert asyncio.run(VisionService(settings).extract(JPEG)) == Extraction(segments=["Local dialogue"])
    generate.assert_awaited_once()
    ocr[0].assert_called_once_with(JPEG)


def test_quota_fallback_uses_ocr_cache_and_success_uses_gemini_cache(settings, gemini, ocr):
    generate, _ = gemini
    generate.side_effect = errors.ClientError(429, {"error": {"status": "RESOURCE_EXHAUSTED"}})
    service = VisionService(settings)

    async def scenario():
        local = Extraction(segments=["Local dialogue"])
        assert await service.extract(JPEG) == local
        assert await service.extract(JPEG) == local
        assert generate.await_count == 2
        generate.side_effect = None
        generate.return_value = gemini_response('{"segments":[]}')
        assert await service.extract(JPEG) == Extraction(segments=[])
        assert await service.extract(JPEG) == Extraction(segments=[])
        assert generate.await_count == 3
        assert await VisionService(replace(settings, gemini_model=None)).extract(JPEG) == local

    asyncio.run(scenario())
    ocr[0].assert_called_once_with(JPEG)


def test_deadline_cancels_gemini_and_falls_back(settings, gemini, ocr, monkeypatch):
    generate, _ = gemini
    cancelled = False

    async def stall(**kwargs):
        nonlocal cancelled
        try:
            await asyncio.Event().wait()
        finally:
            cancelled = True

    monkeypatch.setattr(vision, "GEMINI_DEADLINE_SECONDS", 0.01)
    generate.side_effect = stall
    assert asyncio.run(VisionService(settings).extract(JPEG)) == Extraction(segments=["Local dialogue"])
    assert cancelled
    generate.assert_awaited_once()
    ocr[0].assert_called_once_with(JPEG)


def test_transport_failure_falls_back(settings, gemini, ocr):
    generate, _ = gemini
    generate.side_effect = ConnectError("disconnected")
    assert asyncio.run(VisionService(settings).extract(JPEG)) == Extraction(segments=["Local dialogue"])
    ocr[0].assert_called_once_with(JPEG)


@pytest.mark.parametrize("missing_setting", ["gemini_api_key", "gemini_model"])
def test_ocr_orders_caption_and_dialogue_rows_and_filters_scripts(settings, gemini, ocr, missing_setting):
    engine, load = ocr
    engine.return_value = ([
        ocr_line(25, 130, "Bottom caption."), ocr_line(140, 44, "Second bubble?"),
        ocr_line(5, 85, "?! 123"), ocr_line(25, 94, "English 한글"),
        ocr_line(15, 49, "First bubble!"), ocr_line(42, 12, "Café"),
        ocr_line(100, 65, "日本語"),
    ], [0.1])
    service = VisionService(replace(settings, **{missing_setting: None}))
    load.assert_not_called()
    result = asyncio.run(service.extract(JPEG))
    assert result == Extraction(segments=["Café", "First bubble!", "Second bubble?", "Bottom caption."])
    gemini[1].assert_not_called()
    load.assert_called_once()
    assert all(not value for key, value in load.call_args.kwargs.items() if key.endswith(("cuda", "dml")))


def test_concurrent_ocr_for_distinct_images_is_serialized_and_empty_is_cached(settings, ocr, monkeypatch):
    engine, load = ocr
    started = threading.Event()
    release = threading.Event()
    second_started = threading.Event()

    def run_ocr(jpeg):
        if jpeg == JPEG:
            started.set()
            assert release.wait(5)
        else:
            second_started.set()
        return None, None

    engine.side_effect = run_ocr
    settings = replace(settings, gemini_api_key=None)
    service = VisionService(settings)

    async def scenario():
        second_waiting = asyncio.Event()
        extract_ocr = service._extract_ocr

        async def track_ocr(jpeg):
            if jpeg != JPEG:
                second_waiting.set()
            return await extract_ocr(jpeg)

        monkeypatch.setattr(service, "_extract_ocr", track_ocr)
        first = asyncio.create_task(service.extract(JPEG))
        try:
            assert await asyncio.to_thread(started.wait, 5)
            second = asyncio.create_task(service.extract(b"second image"))
            await asyncio.wait_for(second_waiting.wait(), timeout=5)
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
            assert not await asyncio.to_thread(second_started.wait, 0.1)
        finally:
            release.set()
        assert await second == Extraction(segments=[])
        assert await service.extract(JPEG) == Extraction(segments=[])

    asyncio.run(scenario())
    assert asyncio.run(VisionService(settings).extract(JPEG)) == Extraction(segments=[])
    assert engine.call_count == 2
    load.assert_called_once()
