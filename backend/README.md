# Manhwa Voice-Over backend

## Setup

Run these PowerShell commands from the repository root.

```powershell
Set-Location backend
uv sync
New-Item -ItemType Directory -Force -Path models | Out-Null
$release = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1"
curl.exe --fail --location "$release/kokoro-v1.0.onnx" --output models/kokoro-v1.0.onnx
curl.exe --fail --location "$release/voices-v1.0.bin" --output models/voices-v1.0.bin
```

The model and voices are from the [Kokoro ONNX model release](https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.1). For custom paths, copy `.env.example` to `.env`. Relative paths are resolved from this directory.

## Run and verify

```powershell
uv run pytest tests/test_tts.py
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --workers 1
```

In a separate PowerShell window:

```powershell
curl.exe --fail http://127.0.0.1:8000/health
```

Expect `{"status":"ok","ttsReady":true}` when both files are present. Without them, the route still returns HTTP 200 with `ttsReady:false`. The readiness flag checks file presence. Kokoro loads during the first synthesis call.

FastAPI lifespan serves the same role as Spring Boot application lifecycle hooks. It creates one shared TTS service at startup and waits for active inference at shutdown. The `asyncio.Lock` acts like a JVM lock around a singleton inference engine. Keep one Uvicorn worker because each process creates its own service and lock.

## Panel dialogue extraction

`VisionService.extract()` takes normalized JPEG bytes. For optional Gemini extraction, copy `.env.example` to `backend/.env` and set `GEMINI_API_KEY` and `GEMINI_MODEL` to a key and a free-tier model that supports image input and structured output. **Enabling Gemini sends panel images to Google.** Leave either value blank for local-only extraction. Gemini gets one attempt with a 10-second deadline. Quota, timeouts, connection errors, and invalid responses fall back to RapidOCR. An explicit Gemini safety refusal ends extraction with `safety_refusal`.

RapidOCR loads on the first OCR request and runs one panel at a time on the CPU. It reads English source text without translating. Results are ordered from top to bottom, then left to right within each row. Local OCR can pick up visible text outside dialogue bubbles, including watermarks.

SQLite stores the 2,000 most recently accessed extraction results in `backend/data/cache.sqlite3`. Each record is keyed by the image hash, provider, model or OCR version, and prompt/schema version. The database stores recognized text and refusal status. Images and audio stay out of the database.

The Pydantic extraction schema works like a Spring Boot DTO with Bean Validation. The SQLite cache acts like a repository, with one transaction for each upsert and eviction. Concurrent requests for the same key await a shared task, similar to sharing one in-progress `CompletableFuture`.

```powershell
uv run pytest tests/test_vision.py tests/test_cache.py
```

## Process a panel

With the loopback server running, send one file in the multipart `image` field.

```powershell
curl.exe --fail-with-body -F "image=@C:\path\to\panel.png" http://127.0.0.1:8000/process-panel
```

The endpoint accepts static JPEG, PNG, and WebP images up to 8 MiB and 16 megapixels. It reads at most 8 MiB plus 64 KiB of multipart overhead, then orients the image, composites transparency onto white, and sends a metadata-free JPEG to extraction. Normalized images fit inside 2,048 by 2,048 pixels. Speech uses at most 600 characters. A successful response has `status: audio`, `mimeType: audio/wav`, and `audioBase64`, or `status: skipped` with `silent` or `safety_refusal` as the reason.

Keep the server on `127.0.0.1` with one worker. The endpoint accepts Chrome extension origins and requests without an `Origin` header, such as the `curl.exe` example. Browser origin checks provide no authentication for local callers.

The FastAPI `APIRouter` is like a Spring `@RestController`. The endpoint counts streamed request bytes before parsing the multipart form, similar to a servlet upload guard. Like a singleton worker pool with a single thread, the shared CPU slot serializes image normalization, local OCR, and Kokoro. Up to three panel requests can be active together, with one separate slot for Gemini calls.

```powershell
uv run pytest tests/test_process_panel.py
uv run pytest
```
