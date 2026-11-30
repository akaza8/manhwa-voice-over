# Manhwa Voice-Over extension

The unpacked Chrome Manifest V3 extension reads the two local reader fixtures aloud. The status badge shows the generation, panel number, and playback state.

## Run locally

In PowerShell, start the fixture server from the repository root.

```powershell
uv run --python 3.12 python -m http.server 8765 --bind 127.0.0.1 --directory extension/tests/fixtures
```

In a second PowerShell window, start the backend. Install the local Kokoro files using the backend setup first. Blank Gemini settings select local English OCR. [Backend setup](../backend/README.md)

```powershell
Set-Location C:\ManhwaVoiceOver\backend
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --workers 1
```

Run `curl.exe --fail http://127.0.0.1:8000/health` in another window and check for `"ttsReady":true`.

## Reload and test in Chrome

1. Open `chrome://extensions` and turn on **Developer mode**. Click **Reload** on the **Manhwa Voice-Over** card. For a first install, click **Load unpacked** and select `C:\ManhwaVoiceOver\extension`. Refresh any open fixture tabs after reloading the extension.
2. Open `http://127.0.0.1:8765/scroll.html`. Click **Load panel B and append two panels** within 10 seconds of opening the page. Click **Play / Resume** if it appears. Scroll down through B, C, and the repeated A, pausing as needed for the panel audio. Expect to hear A, B, C, then A again in generation 0. Keep the tab open until **Panel 4 · Finished**.
3. Open `http://127.0.0.1:8765/click-next.html` and wait for panel 1. If Chrome blocks autoplay, click the extension's **Play / Resume** button. Click **Change reader note** and verify the generation stays at 0. Click **Next page** while a clip is playing and confirm it stops immediately. Wait for the replacement clip and click **Play / Resume** if it appears. Click **Next page** again and verify generation 2 also starts at panel 1. To test cancellation during processing, click **Next page** while the badge says **Processing** and verify only the newest page plays.
4. Repeat both fixture flows in a fresh Chrome profile. Use Chrome's profile menu to add a profile, then load the unpacked extension there. To observe autoplay before interacting with the scroll fixture, first open it and wait for either **Playing** or **Play / Resume**. Then refresh and run the full four-panel flow.

Both fixtures send a multipart `POST /process-panel` to the loopback backend. Chrome's service worker is like a Spring controller that validates the caller and delegates to a server-side HTTP client. The reader's ordered buffer is like a bounded Java queue fed by asynchronous `CompletableFuture` results. The queue holds up to three unconsumed positions, including the clip on the tab's single audio element. Each request has one 30-second deadline for image download and backend processing. A page flip cancels outstanding requests from the old generation and clears its audio and buffered results. A runtime port is like a dedicated messaging channel between the reader and the worker. When it disconnects, the worker aborts its outstanding fetches. [Chrome cross-origin requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)

Each reader profile specifies its supported route and image origins. Adding a reader requires its own selectors, route match, and explicit reader and CDN host permissions in the manifest. The worker fetches public HTTP(S) images without cookies or redirects. CDNs that require either or special request headers may reject the fetch.

## Unit tests

Run from the repository root.

```powershell
node --test extension/tests/player.test.mjs
node --test extension/tests/content.test.mjs extension/tests/background.test.mjs extension/tests/player.test.mjs
```
