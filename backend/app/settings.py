from dataclasses import dataclass, field
from os import getenv
from pathlib import Path

from dotenv import dotenv_values

BACKEND_DIR = Path(__file__).resolve().parents[1]
DEFAULT_CACHE_PATH = BACKEND_DIR / "data/cache.sqlite3"
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_PANEL_BODY_BYTES = MAX_IMAGE_BYTES + 64 * 1024
MAX_IMAGE_PIXELS = 16_000_000
MAX_NORMALIZED_EDGE = 2048
MAX_SPEECH_CHARACTERS = 600
MAX_WAV_BYTES = 4_200_000
MAX_ACTIVE_PANELS = 3


@dataclass(frozen=True)
class Settings:
    kokoro_model_path: Path
    kokoro_voices_path: Path
    gemini_api_key: str | None = field(default=None, repr=False)
    gemini_model: str | None = None
    cache_path: Path = DEFAULT_CACHE_PATH

    @classmethod
    def load(cls) -> "Settings":
        dotenv = dotenv_values(BACKEND_DIR / ".env")
        model_path = getenv("KOKORO_MODEL_PATH") or dotenv.get("KOKORO_MODEL_PATH")
        voices_path = getenv("KOKORO_VOICES_PATH") or dotenv.get("KOKORO_VOICES_PATH")
        return cls(
            kokoro_model_path=BACKEND_DIR / (model_path or "models/kokoro-v1.0.onnx"),
            kokoro_voices_path=BACKEND_DIR / (voices_path or "models/voices-v1.0.bin"),
            gemini_api_key=(dotenv.get("GEMINI_API_KEY") or "").strip() or None,
            gemini_model=(dotenv.get("GEMINI_MODEL") or "").strip() or None,
        )
