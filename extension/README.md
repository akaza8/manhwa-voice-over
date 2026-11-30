# Manhwa Voice-Over extension

The unpacked Chrome Manifest V3 extension reads the two local reader fixtures and English desktop WEBTOON episodes aloud. The status badge shows the generation, panel number, and playback state.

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
2. Open `http://127.0.0.1:8765/scroll.html`. Click **Load panel B and append two panels** within 10 seconds. Turn on **Auto-scroll** and click **Play / Resume** if prompted. Pause during a clip and verify both audio and automatic movement wait. Resume and listen for A, B, C, then A again in generation 0. Keep the tab open until **Panel 4 · Finished**.
3. Open `http://127.0.0.1:8765/click-next.html` and wait for panel 1. If Chrome blocks autoplay, click the extension's **Play / Resume** button. Click **Change reader note** and verify the generation stays at 0. Click **Next page** while a clip is playing and confirm it stops immediately. Wait for the replacement clip and click **Play / Resume** if it appears. Click **Next page** again and verify generation 2 also starts at panel 1. To test cancellation during processing, click **Next page** while the badge says **Processing** and verify only the newest page plays.
4. Repeat both fixture flows in a fresh Chrome profile. Use Chrome's profile menu to add a profile, then load the unpacked extension there. To observe autoplay first, open the scroll fixture and wait for **Playing** or **Waiting for playback permission**. Then refresh and run the full four-panel flow.

Both fixtures send a multipart `POST /process-panel` to the loopback backend. Chrome's service worker is like a Spring controller that validates the caller and delegates to a server-side HTTP client. The reader's ordered buffer is like a bounded Java queue fed by asynchronous `CompletableFuture` results. The queue holds up to three unconsumed positions, including the clip on the tab's single audio element. Each request has one 30-second deadline for image download and backend processing. A page flip cancels outstanding requests from the old generation and clears its audio and buffered results. A runtime port is like a dedicated messaging channel between the reader and the worker. When it disconnects, the worker aborts its outstanding fetches. [Chrome cross-origin requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)

## Read on WEBTOON

1. Start the backend and reload the extension. Accept Chrome's updated site access prompt if shown.
2. Open [Trapped in a Soap Opera, Episode 1](https://www.webtoons.com/en/drama/trapped-in-a-soap-opera/episode-1/viewer?title_no=6751&episode_no=1) in desktop Chrome. Scroll until the episode artwork is visible. Click **Play / Resume** if it appears.
3. Continue scrolling as each clip finishes. A position with no usable English text may show **skipped (silent)**. The local fixture server is only needed for the two test pages.

- **Pause / Play / Resume** holds the current audio position and automatic scrolling. Playback picks up from the same spot. Up to three panel results can queue while paused.
- **Auto-scroll** follows the audio through the current episode, passing over silent or failed positions. It moves smoothly and respects your system's reduced-motion preference. Toggle it off, use the mouse wheel, swipe, or press a scroll key outside the controls to take over manually while audio continues. Turn it on again when you open a new episode. The same control is available on `scroll.html`.

The WEBTOON profile covers English desktop episode URLs across series that use the standard image reader. It uses the images the episode makes available in its page markup. Other websites need their own reader profile and CDN permissions.

Each reader profile declares its routes, selectors, and image hosts. While a WEBTOON image still displays the transparent placeholder, its markup supplies the panel URL. The worker fetches public HTTP(S) images without cookies or redirects. WEBTOON's panel CDN requires the WEBTOON page origin as the HTTP referrer. Chrome's `declarativeNetRequest` session rule works like a Spring HTTP client interceptor. It adds that header only to this extension's GET requests to the panel CDN. [Chrome request rules](https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest)

## Unit tests

Run from the repository root.

```powershell
node --test extension/tests/player.test.mjs
node --test extension/tests/content.test.mjs extension/tests/background.test.mjs extension/tests/player.test.mjs
```
