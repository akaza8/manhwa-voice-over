from contextlib import asynccontextmanager

from fastapi import FastAPI, Request

from .panels import PanelProcessor, router as panels_router
from .schemas import HealthResponse
from .settings import Settings
from .tts import TTSService


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = Settings.load()
    tts = TTSService(settings.kokoro_model_path, settings.kokoro_voices_path)
    panels = PanelProcessor(settings, tts)
    app.state.tts = tts
    app.state.panels = panels
    try:
        yield
    finally:
        await panels.wait_until_idle()
        await tts.wait_until_idle()
        del app.state.panels
        del app.state.tts


app = FastAPI(title="Manhwa Voice-Over", lifespan=lifespan)
app.include_router(panels_router)


@app.get("/health")
def health(request: Request) -> HealthResponse:
    tts: TTSService = request.app.state.tts
    return HealthResponse(status="ok", ttsReady=tts.model_files_present())
