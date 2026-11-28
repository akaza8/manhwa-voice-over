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
