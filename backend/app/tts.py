import asyncio
import io
import wave
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from kokoro_onnx import Kokoro


class TTSUnavailableError(RuntimeError):
    """The configured Kokoro assets could not be loaded."""


def _load_kokoro(model_path: Path, voices_path: Path) -> "Kokoro":
    from kokoro_onnx import Kokoro
    from onnxruntime import InferenceSession

    session = InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
    return Kokoro.from_session(session, str(voices_path))


class TTSService:
    def __init__(self, model_path: Path, voices_path: Path):
        self._model_path = model_path
        self._voices_path = voices_path
        self._kokoro: Kokoro | None = None
        self._lock = asyncio.Lock()

    def model_files_present(self) -> bool:
        return self._model_path.is_file() and self._voices_path.is_file()

    async def synthesize(self, text: str) -> bytes:
        if not any(character.isalnum() for character in text):
            raise ValueError("Speech input must contain a letter or number.")

        await self._lock.acquire()
        try:
            worker = asyncio.get_running_loop().run_in_executor(
                None, self._synthesize_wav, text
            )
        except BaseException:
            self._lock.release()
            raise

        # A cancelled caller must leave the lock with the native worker.
        worker.add_done_callback(self._release_worker_lock)
        return await asyncio.shield(worker)

    def _release_worker_lock(self, worker: asyncio.Future[bytes]) -> None:
        self._lock.release()
        if not worker.cancelled():
            worker.exception()  # Retrieve failures even if the caller left.

    async def wait_until_idle(self) -> None:
        async with self._lock:
            pass

    def _synthesize_wav(self, text: str) -> bytes:
        import numpy as np

        if self._kokoro is None:
            missing = [
                path for path in (self._model_path, self._voices_path)
                if not path.is_file()
            ]
            if missing:
                paths = ", ".join(str(path) for path in missing)
                raise TTSUnavailableError(f"Missing Kokoro model files: {paths}")
            try:
                self._kokoro = _load_kokoro(self._model_path, self._voices_path)
            except Exception as exc:
                raise TTSUnavailableError("Failed to initialize Kokoro.") from exc

        samples, sample_rate = self._kokoro.create(
            text, voice="af_heart", lang="en-us", speed=1.0
        )
        pcm = np.clip(np.rint(samples * 32768), -32768, 32767).astype("<i2")
        output = io.BytesIO()
        with wave.open(output, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(sample_rate)
            wav.writeframes(pcm.tobytes())
        return output.getvalue()
