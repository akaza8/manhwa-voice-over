# Manhwa Voice-Over extension

The unpacked Chrome Manifest V3 extension runs on the two local reader fixtures. The status badge shows the generation, panel number, and processing result. An `audio` result means the backend returned WAV data.

## Run locally

In PowerShell, start the fixture server from the repository root.

```powershell
uv run --python 3.12 python -m http.server 8765 --bind 127.0.0.1 --directory extension/tests/fixtures
```

In a second PowerShell window, start the backend. See the backend setup for the local Kokoro files and English OCR path. [Backend setup](../backend/README.md)

```powershell
Set-Location C:\ManhwaVoiceOver\backend
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --workers 1
```

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `C:\ManhwaVoiceOver\extension`.
3. Open `http://127.0.0.1:8765/scroll.html`. Once the badge shows panel 1, click **Load panel B and append two panels** within 10 seconds of loading the page. The button replaces the lazy placeholder with panel B. Scroll to panel B and pause while the badge catches up. Continue toward the repeated panel A if needed. Expect **Generation 0 · Panel 4 · audio** with local OCR and Kokoro ready. Both occurrences of panel A have their own position.
4. Open `http://127.0.0.1:8765/click-next.html` and wait for **Generation 0 · Panel 1 · audio**. Click **Change reader note** and confirm the generation stays the same. Click **Next page**, wait for the replacement image and result, then repeat. Expect generations 1 and 2 in order, each with **Panel 1 · audio**. The fixture reuses its image element.

Both fixtures send a multipart `POST /process-panel` to the loopback backend. Chrome's service worker is like a Spring controller that validates the caller and delegates to a server-side HTTP client. A runtime port is like a dedicated messaging channel between the reader and that controller. When it disconnects, the worker aborts the pending fetch. [Chrome cross-origin requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)

Each reader profile specifies its supported route and image origins. Adding a reader requires its own selectors, route match, and explicit reader and CDN host permissions in the manifest. The worker fetches public HTTP(S) images without cookies or redirects. CDNs that require either or special request headers may reject the fetch.

## Unit tests

Run from the repository root.

```powershell
node --test extension/tests/content.test.mjs extension/tests/background.test.mjs
```
