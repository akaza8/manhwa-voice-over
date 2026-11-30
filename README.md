# Manhwa Voice-Over

A Chrome extension that reads English dialogue aloud on desktop WEBTOON. It uses a local FastAPI backend, RapidOCR, and Kokoro ONNX. Gemini is optional.

## Run on Windows

1. Install Python 3.12 via `uv`, sync dependencies, and download both Kokoro model files by following the [backend setup](backend/README.md#setup).
2. From the repository root, start the backend in PowerShell and leave it running.

   ```powershell
   Set-Location backend
   uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --workers 1
   ```

3. Open [the health check](http://127.0.0.1:8000/health) and confirm `ttsReady` is `true`.
4. In Chrome, open `chrome://extensions`, turn on **Developer mode**, and click **Load unpacked**. Select the repository's `extension` folder. After an update, click **Reload** on the extension card and refresh the chapter tab.
5. Open an English desktop WEBTOON episode and scroll to the artwork. Click **Play / Resume** if Chrome asks for a playback gesture. Click **Pause** to hold the current clip and **Auto-scroll** to follow the audio hands-free.

Leave the Gemini settings blank for local English OCR. Set `GEMINI_API_KEY` and `GEMINI_MODEL` in `backend/.env` to use Gemini and restart the backend. With Gemini enabled, panel images are sent to Google for text extraction. [Backend configuration](backend/README.md#panel-dialogue-extraction)

The [extension README](extension/README.md) has the controls, fixture server commands, and browser test steps. The [backend README](backend/README.md) has setup and API details.
