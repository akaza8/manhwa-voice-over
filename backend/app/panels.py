import asyncio
import base64
import io
import re
from collections.abc import Callable, Coroutine
from struct import error as StructError
from typing import Any
from unicodedata import name

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from PIL import Image, ImageOps
from pydantic import ValidationError
from python_multipart.multipart import parse_options_header
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.requests import ClientDisconnect

from .schemas import (
    Extraction, ExtractionResult, PanelAudio, PanelError, PanelErrorCode,
    PanelSkip, PanelSuccess, PanelUpload, SafetyRefusal,
)
from .settings import (
    MAX_ACTIVE_PANELS, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, MAX_NORMALIZED_EDGE,
    MAX_PANEL_BODY_BYTES, MAX_SPEECH_CHARACTERS, MAX_WAV_BYTES, Settings,
)
from .tts import TTSService
from .vision import VisionService


ERROR_STATUSES: dict[PanelErrorCode, int] = {
    "invalid_upload": 400,
    "origin_denied": 403,
    "too_large": 413,
    "unsupported_image": 415,
    "vision_unavailable": 502,
    "busy": 503,
    "tts_unavailable": 503,
}
IMAGE_FORMATS = ("JPEG", "PNG", "WEBP")
PNG_END = b"\x00\x00\x00\x00IEND\xaeB\x60\x82"
EXTENSION_ORIGIN = re.compile(r"chrome-extension://[a-p]{32}")
router = APIRouter()


class PanelFailure(Exception):
    def __init__(self, code: PanelErrorCode):
        super().__init__(code)
        self.code = code


class _PanelMultipartParser(MultiPartParser):
    # Keep the bounded upload in memory rather than spooling it to disk.
    spool_max_size = MAX_PANEL_BODY_BYTES
    complete = False

    def on_end(self) -> None:
        self.complete = True


async def _read_upload(request: Request) -> PanelUpload:
    media_type, options = parse_options_header(request.headers.get("content-type"))
    if media_type != b"multipart/form-data" or not options.get(b"boundary"):
        raise PanelFailure("invalid_upload")

    with io.BytesIO() as body:
        try:
            async for chunk in request.stream():
                if body.tell() + len(chunk) > MAX_PANEL_BODY_BYTES:
                    raise PanelFailure("too_large")
                body.write(chunk)
        except ClientDisconnect as exc:
            raise PanelFailure("invalid_upload") from exc

        body.seek(0)

        async def bounded_stream():
            while chunk := body.read(64 * 1024):
                yield chunk

        parser = _PanelMultipartParser(request.headers, bounded_stream(), max_files=1, max_fields=0)
        try:
            form = await parser.parse()
        except MultiPartException as exc:
            raise PanelFailure("invalid_upload") from exc

    try:
        image = form.get("image")
        if not parser.complete or len(form) != 1 or not isinstance(image, UploadFile):
            raise PanelFailure("invalid_upload")
        disposition, _ = parse_options_header(image.headers.get("content-disposition"))
        if disposition != b"form-data":
            raise PanelFailure("invalid_upload")
        data = await image.read(MAX_IMAGE_BYTES + 1)
        if len(data) > MAX_IMAGE_BYTES:
            raise PanelFailure("too_large")
        return PanelUpload(image=data)
    except ValidationError as exc:
        raise PanelFailure("invalid_upload") from exc
    finally:
        await form.close()


def _normalize_image(data: bytes) -> bytes:
    try:
        with Image.open(io.BytesIO(data), formats=IMAGE_FORMATS) as source:
            if source.width * source.height > MAX_IMAGE_PIXELS:
                raise PanelFailure("too_large")
            if getattr(source, "n_frames", 1) != 1 or source.get_format_mimetype() == "image/apng":
                raise PanelFailure("unsupported_image")
            if source.format == "PNG" and not data.endswith(PNG_END):
                raise PanelFailure("unsupported_image")
            source.verify()

        # Pillow requires reopening a verified image before reading its pixels.
        with Image.open(io.BytesIO(data), formats=IMAGE_FORMATS) as source:
            ImageOps.exif_transpose(source, in_place=True)
            if source.has_transparency_data:
                rgba = source.convert("RGBA")
                rgb = Image.new("RGB", rgba.size, "white")
                rgb.paste(rgba, mask=rgba.getchannel("A"))
            else:
                rgb = source.convert("RGB")
            rgb.thumbnail((MAX_NORMALIZED_EDGE, MAX_NORMALIZED_EDGE), Image.Resampling.LANCZOS)
            rgb.info.clear()
            output = io.BytesIO()
            rgb.save(output, format="JPEG", quality=85)
            return output.getvalue()
    except Image.DecompressionBombError as exc:
        raise PanelFailure("too_large") from exc
    except (OSError, SyntaxError, ValueError, EOFError, StructError) as exc:
        raise PanelFailure("unsupported_image") from exc


def _has_latin_letter(text: str) -> bool:
    return any(char.isalpha() and name(char, "").startswith("LATIN ") for char in text)


def _speech_text(extraction: Extraction) -> str:
    text = " ".join(
        " ".join(segment.split())
        for segment in extraction.segments
        if _has_latin_letter(segment)
    )
    if len(text) > MAX_SPEECH_CHARACTERS:
        limit = MAX_SPEECH_CHARACTERS
        text = text[:limit] if text[limit] == " " else text[:limit].rpartition(" ")[0]
    return text if _has_latin_letter(text) else ""


class _CPUWorkSlot:
    def __init__(self):
        self._lock = asyncio.Lock()

    async def run[T](self, work: Callable[..., Coroutine[Any, Any, T]], *args: Any) -> T:
        await self._lock.acquire()
        try:
            task = asyncio.create_task(work(*args))
        except BaseException:
            self._lock.release()
            raise
        task.add_done_callback(self._finish)
        return await asyncio.shield(task)

    def _finish(self, task: asyncio.Task[Any]) -> None:
        self._lock.release()
        if not task.cancelled():
            task.exception()


class _PanelVisionService(VisionService):
    def __init__(self, settings: Settings, cpu: _CPUWorkSlot):
        super().__init__(settings)
        self._cpu = cpu
        self._gemini_slot = asyncio.Lock()

    async def _extract_gemini(self, jpeg: bytes) -> ExtractionResult | None:
        async with self._gemini_slot:
            return await super()._extract_gemini(jpeg)

    async def _extract_ocr(self, jpeg: bytes) -> Extraction:
        return await self._cpu.run(super()._extract_ocr, jpeg)


class PanelProcessor:
    def __init__(self, settings: Settings, tts: TTSService):
        self._cpu = _CPUWorkSlot()
        self.vision = _PanelVisionService(settings, self._cpu)
        self._tts = tts
        self._uploading = 0
        self._jobs: set[asyncio.Task[PanelSuccess]] = set()

    async def handle(self, request: Request) -> PanelSuccess:
        origins = request.headers.getlist("origin")
        if origins and (len(origins) != 1 or not EXTENSION_ORIGIN.fullmatch(origins[0])):
            raise PanelFailure("origin_denied")
        if self._uploading + len(self._jobs) >= MAX_ACTIVE_PANELS:
            raise PanelFailure("busy")
        self._uploading += 1
        try:
            upload = await _read_upload(request)
        finally:
            self._uploading -= 1

        # Keep processing counted against admission if the caller is cancelled.
        task = asyncio.create_task(self._process(upload))
        self._jobs.add(task)
        task.add_done_callback(self._finish)
        return await asyncio.shield(task)

    def _finish(self, task: asyncio.Task[PanelSuccess]) -> None:
        self._jobs.remove(task)
        if not task.cancelled():
            task.exception()

    async def wait_until_idle(self) -> None:
        await asyncio.gather(*self._jobs, return_exceptions=True)

    async def _process(self, upload: PanelUpload) -> PanelSuccess:
        jpeg = await self._cpu.run(asyncio.to_thread, _normalize_image, upload.image)
        del upload
        try:
            extraction = await self.vision.extract(jpeg)
        except Exception as exc:
            raise PanelFailure("vision_unavailable") from exc
        if isinstance(extraction, SafetyRefusal):
            return PanelSkip(status="skipped", reason="safety_refusal")

        text = _speech_text(extraction)
        if not text:
            return PanelSkip(status="skipped", reason="silent")
        try:
            wav = await self._cpu.run(self._tts.synthesize, text)
        except Exception as exc:
            raise PanelFailure("tts_unavailable") from exc
        if not wav or len(wav) > MAX_WAV_BYTES:
            raise PanelFailure("tts_unavailable")
        return PanelAudio(
            status="audio", mimeType="audio/wav", audioBase64=base64.b64encode(wav).decode("ascii"),
        )


@router.post(
    "/process-panel",
    response_model=PanelSuccess,
    responses={status: {"model": PanelError} for status in set(ERROR_STATUSES.values())},
    openapi_extra={"requestBody": {
        "required": True,
        "content": {"multipart/form-data": {"schema": PanelUpload.model_json_schema()}},
    }},
)
async def process_panel(request: Request) -> PanelSuccess | JSONResponse:
    processor: PanelProcessor = request.app.state.panels
    try:
        return await processor.handle(request)
    except PanelFailure as exc:
        return JSONResponse(
            status_code=ERROR_STATUSES[exc.code],
            content=PanelError(status="error", code=exc.code).model_dump(),
        )
