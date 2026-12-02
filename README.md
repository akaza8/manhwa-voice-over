# Manhwa Voice-Over

A Chrome extension that reads English dialogue aloud on desktop WEBTOON. It uses a local FastAPI backend, RapidOCR, and Kokoro ONNX. Gemini is optional.

## Quick Start (Windows 11)

### Option 1: Download the v1.0.0 release (recommended for users)

1. Open the [Manhwa Voice-Over v1.0.0 release page](https://github.com/akaza8/manhwa-voice-over/releases/tag/v1.0.0).
2. Under **Assets**, download `manhwa-voice-over-extension-v1.0.0.zip` and **Source code (zip)**, then extract both archives. The source archive contains the backend.
3. Follow [Start the backend and load the extension](#start-the-backend-and-load-the-extension). Use the extracted source folder for the backend and the extracted extension folder containing `manifest.json` for Chrome.

### Option 2: Run from source (for developers)

1. Clone the repository and open it in PowerShell.

   ```powershell
   git clone https://github.com/akaza8/manhwa-voice-over.git
   Set-Location manhwa-voice-over
   ```

2. Follow [Start the backend and load the extension](#start-the-backend-and-load-the-extension). Use the cloned repository's `extension` folder for Chrome.

### Start the backend and load the extension

1. Install Python 3.12 via `uv`, sync dependencies, and download both Kokoro model files by following the [backend setup](backend/README.md#setup).
2. From the extracted source folder or cloned repository root, start the backend in PowerShell and leave it running.

   ```powershell
   Set-Location backend
   uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --workers 1
   ```

3. Open [the health check](http://127.0.0.1:8000/health) and confirm `ttsReady` is `true`.
4. In Chrome, open `chrome://extensions`, turn on **Developer mode**, and click **Load unpacked**. Select the extension folder you identified above. After an update, click **Reload** on the extension card and refresh the chapter tab.
5. Open an English desktop WEBTOON episode and scroll to the artwork. Click **Play / Resume** if Chrome asks for a playback gesture. Click **Pause** to hold the current clip and **Auto-scroll** to follow the audio hands-free.

Leave the Gemini settings blank for local English OCR. Set `GEMINI_API_KEY` and `GEMINI_MODEL` in `backend/.env` to use Gemini and restart the backend. With Gemini enabled, panel images are sent to Google for text extraction. [Backend configuration](backend/README.md#panel-dialogue-extraction)

The [extension README](extension/README.md) has the controls, fixture server commands, and browser test steps. The [backend README](backend/README.md) has setup and API details.
