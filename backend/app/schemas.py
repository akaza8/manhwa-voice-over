from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter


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
