from contextlib import asynccontextmanager

from fastapi import FastAPI, Request

from .schemas import HealthResponse
from .settings import Settings
from .tts import TTSService


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = Settings.load()
    tts = TTSService(settings.kokoro_model_path, settings.kokoro_voices_path)
    app.state.tts = tts
    try:
        yield
    finally:
        await tts.wait_until_idle()
        del app.state.tts


app = FastAPI(title="Manhwa Voice-Over", lifespan=lifespan)


@app.get("/health")
def health(request: Request) -> HealthResponse:
    tts: TTSService = request.app.state.tts
    return HealthResponse(status="ok", ttsReady=tts.model_files_present())
