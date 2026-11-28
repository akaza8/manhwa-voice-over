from dataclasses import dataclass
from os import getenv
from pathlib import Path

from dotenv import dotenv_values

BACKEND_DIR = Path(__file__).resolve().parents[1]


@dataclass(frozen=True)
class Settings:
    kokoro_model_path: Path
    kokoro_voices_path: Path

    @classmethod
    def load(cls) -> "Settings":
        dotenv = dotenv_values(BACKEND_DIR / ".env")
        model_path = getenv("KOKORO_MODEL_PATH") or dotenv.get("KOKORO_MODEL_PATH")
        voices_path = getenv("KOKORO_VOICES_PATH") or dotenv.get("KOKORO_VOICES_PATH")
        return cls(
            kokoro_model_path=BACKEND_DIR / (model_path or "models/kokoro-v1.0.onnx"),
            kokoro_voices_path=BACKEND_DIR / (voices_path or "models/voices-v1.0.bin"),
        )
