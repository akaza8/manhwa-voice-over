from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

from .settings import MAX_IMAGE_BYTES, MAX_WAV_BYTES


class HealthResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["ok"]
    ttsReady: bool


MAX_SEGMENTS = 20
MAX_SEGMENT_LENGTH = 200
Segment = Annotated[str, Field(min_length=1, max_length=MAX_SEGMENT_LENGTH)]


class Extraction(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    segments: list[Segment] = Field(max_length=MAX_SEGMENTS)


class SafetyRefusal(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    status: Literal["safety_refusal"]


ExtractionResult = Extraction | SafetyRefusal
extraction_result_adapter = TypeAdapter(ExtractionResult)


class PanelUpload(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    image: bytes = Field(min_length=1, max_length=MAX_IMAGE_BYTES)


class PanelAudio(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["audio"]
    mimeType: Literal["audio/wav"]
    audioBase64: str = Field(
        min_length=1,
        max_length=4 * ((MAX_WAV_BYTES + 2) // 3),
        json_schema_extra={"contentEncoding": "base64"},
    )


class PanelSkip(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["skipped"]
    reason: Literal["silent", "safety_refusal"]


PanelErrorCode = Literal[
    "invalid_upload", "too_large", "unsupported_image", "origin_denied",
    "busy", "vision_unavailable", "tts_unavailable", "image_fetch_failed",
    "backend_unreachable", "timeout",
]


class PanelError(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["error"]
    code: PanelErrorCode


PanelSuccess = Annotated[PanelAudio | PanelSkip, Field(discriminator="status")]
