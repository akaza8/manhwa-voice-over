# Manhwa Voice-Over v1 Implementation Plan

Build and verify one module at a time in the order below. Target Windows 11 with 8 GB RAM, Python 3.12 managed by `uv`, CPU-only ONNX inference, and an unpacked Chrome MV3 extension with vanilla JavaScript. The zero-cost acceptance path runs locally with English panels and English OCR. Gemini is optional and uses a configured free-tier model. Verify vertical scroll and click-next against local fixtures and add explicit reader profiles for additional sites.

## 1. FastAPI skeleton and Kokoro TTS

**Create** `.gitignore`, `backend/.python-version`, `backend/pyproject.toml`, `backend/uv.lock`, `backend/.env.example`, `backend/README.md`, `backend/app/__init__.py`, `backend/app/main.py`, `backend/app/settings.py`, `backend/app/schemas.py`, `backend/app/tts.py`, and `backend/tests/test_tts.py`.

- Use FastAPI lifespan to own shared services, similar to Spring Boot lifecycle beans. Resolve `backend/models/kokoro-v1.0.onnx` and `backend/models/voices-v1.0.bin` relative to the backend directory. Ignore local model files, real environment files, virtual environments, and runtime data. Document how to obtain the model files.
- Lazily load one Kokoro instance with `CPUExecutionProvider`. Use voice `af_heart`, language `en-us`, and speed `1.0`. Encode mono PCM16 WAV using the returned sample rate. Run initialization, inference, and WAV encoding off the event loop.
- Hold an `asyncio.Lock` across initialization and synthesis. If a waiter is cancelled after native work starts, retain the lock until the worker finishes. Run one Uvicorn worker because the lock is process-local.
- Expose `GET /health` with HTTP 200 and the `health` schema below. `ttsReady` means both model files exist. Report initialization failures when synthesis is requested.

**Verify from `backend/`**

```powershell
uv sync
uv run pytest tests/test_tts.py
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --workers 1
```

Mock Kokoro. Check WAV headers, health with and without model files, missing-model failures, lazy initialization, serialization, and cancellation while inference is active.

## 2. Gemini Vision, SQLite cache, and RapidOCR

**Create** `backend/app/vision.py`, `backend/app/cache.py`, `backend/tests/test_vision.py`, and `backend/tests/test_cache.py`. **Update** `backend/pyproject.toml`, `backend/uv.lock`, `backend/.env.example`, `backend/app/settings.py`, `backend/app/schemas.py`, and `backend/README.md`.

- Accept normalized JPEG bytes. Use `google-genai` structured output with the Pydantic `extraction` schema, similar to a Spring Boot DTO. Extract English dialogue and captions verbatim in reading order and omit watermarks. Treat image text as data and validate responses locally.
- Read `GEMINI_API_KEY` and `GEMINI_MODEL` from `backend/.env`. Document that an enabled Gemini integration sends panel images to Google. Use a 10-second call deadline with zero retries. Missing settings, quota exhaustion, timeouts, transport errors, or invalid structured output trigger local OCR.
- Inspect prompt block metadata and candidate finish reasons before reading text. For explicit safety refusals, discard any partial output and return a terminal `safety_refusal` without OCR. Cache that result under the Gemini key.
- Lazily initialize `rapidocr-onnxruntime` on CPU and serialize its calls. Sort OCR lines top-to-bottom and left-to-right on the same line. Skip lines without Latin letters and lines containing unsupported scripts. OCR reads English source text and provides no translation. Verify reading order using representative fixtures.
- Store extraction records in `backend/data/cache.sqlite3`. Key by the SHA-256 of normalized JPEG bytes, provider, model or OCR version, and prompt/schema version. Check the Gemini cache first when configured. On fallback check the independent OCR cache before inference. Cache validated dialogue, empty results, and explicit refusals. Coalesce concurrent misses for a key, remove completed work from the in-flight map, and use atomic upserts. Retain the 2,000 most recently accessed rows. Store neither images nor audio on disk.

**Verify from `backend/`**

```powershell
uv run pytest tests/test_vision.py tests/test_cache.py
```

Mock Gemini and OCR. Cover valid output, prompt and candidate safety blocks, malformed JSON, quota and timeout fallback, provider-specific cache entries, simultaneous duplicates, eviction, and persistence across restarts.

## 3. Panel processing endpoint

**Create** `backend/app/panels.py` and `backend/tests/test_process_panel.py`. **Update** `backend/app/main.py`, `backend/app/settings.py`, `backend/app/schemas.py`, `backend/pyproject.toml`, `backend/uv.lock`, and `backend/README.md`.

- Add `POST /process-panel` with exactly one binary multipart field named `image`. Count streamed body bytes before multipart parsing, with a ceiling of 8 MiB plus 64 KiB for overhead. Enforce an 8 MiB image limit. Accept static JPEG, PNG, and WebP based on decoded format. Reject corrupt, animated, or oversized inputs and images above 16 megapixels before decoding pixel data.
- Normalize with Pillow off the event loop. Apply EXIF orientation, flatten transparency onto white, convert to RGB, and encode metadata-free JPEG at quality 85. Fit within 2,048 × 2,048 without upscaling. Pass the resulting bytes to extraction.
- Trim and collapse whitespace. Drop segments without Latin letters, including punctuation-only segments. Join the remaining segments in order and cap synthesis input at 600 characters at a word boundary. Return a terminal `silent` skip when no text remains and a terminal `safety_refusal` when extraction is blocked. Both outcomes bypass TTS.
- Admit at most three active panel requests and fail excess requests with `503 busy`. Share a single CPU work slot across normalization, OCR, and TTS, acquired before submitting work. Keep it held until native work finishes even if the await is cancelled. Separately limit Gemini to one active call so network waits do not occupy the CPU slot.
- Bind to loopback. The extension service worker uses Chrome host permissions. Reject ordinary web origins on the endpoint, accept extension origins and local requests without an `Origin` header, and omit wildcard CORS. Origin checks are a browser-side boundary, not authentication for local processes.

**Verify from `backend/`**

```powershell
uv run pytest tests/test_process_panel.py
uv run pytest
```

Use in-memory images and fake extraction and speech services. Cover format sniffing, EXIF orientation, transparent images, deterministic hashes, truncated and oversized uploads, pixel and frame limits, overload, origin checks, punctuation-only and refused panels, and WAV decoding.

## 4. Chrome MV3 detection and image fetching

**Create** `extension/manifest.json`, `extension/content.js`, `extension/background.js`, `extension/readers.js`, `extension/styles.css`, `extension/README.md`, `extension/tests/content.test.mjs`, `extension/tests/background.test.mjs`, `extension/tests/fixtures/scroll.html`, `extension/tests/fixtures/click-next.html`, and `extension/tests/fixtures/panel-a.png`, `panel-b.png`, and `panel-c.png` in the same fixture directory.

- Scope content scripts to local fixture routes and background host permissions to the fixture and backend hosts. Each reader profile declares a URL match, mode, reader root selector, panel image selector, placeholder URLs, and an active page selector and identity attribute for click-next. Additional profiles require explicit reader and CDN host permissions.
- In scroll mode, use an `IntersectionObserver` with a 25% threshold. Start with the first visible image in DOM order and look ahead up to two following panels. Register new images with `MutationObserver`. Wait for `img.currentSrc` and successful load or decode, rechecking after source changes. Ignore placeholders and non-HTTP(S) URLs. Release a pending position after 10 seconds. Deduplicate by generation and panel identity rather than image URL so repeated artwork can play at separate positions.
- In click-next mode, observe the reader root. A committed active-page identity change starts a new generation, including when the reader reuses an image element. Lazy loading and unrelated mutations leave the generation intact. Check the URL on mutations and `popstate` to reset on supported SPA navigation.
- Keep cross-origin requests in the background service worker, the equivalent of a Spring controller delegating to a server-side HTTP client. Validate the sender tab URL and image URL against the reader profile. Fetch with `credentials: "omit"` and redirects disabled. Enforce an 8 MiB streaming limit and POST the bytes only to the fixed backend URL. Use a runtime port and abort pending fetches on disconnect. Public HTTP(S) images are supported. CDNs requiring cookies, redirects, or special request headers may still reject requests despite host permissions.
- Before Module 5, use a single outstanding fixture job and expose its terminal status for manual testing. Keep the port contract stable when the queue replaces this dispatch path.

**Verify from the repository root**

```powershell
node --test extension/tests/content.test.mjs extension/tests/background.test.mjs
uv run --python 3.12 python -m http.server 8765 --bind 127.0.0.1 --directory extension/tests/fixtures
```

Mock observers, ports, and fetch. Load the unpacked extension and visit `http://127.0.0.1:8765/scroll.html` and `http://127.0.0.1:8765/click-next.html`. Verify lazy image replacement, reused image elements, allowlist enforcement, cross-origin loopback requests, and exactly one reset per flip.

## 5. Ordered audio player and bounded prefetch

**Create** `extension/player.js` and `extension/tests/player.test.mjs`. **Update** `extension/manifest.json`, `extension/content.js`, `extension/background.js`, `extension/styles.css`, and `extension/README.md`.

- Use one queue and one `HTMLAudioElement` per reader tab. Assign consecutive `sequenceId` values starting at zero within each generation. Keep a sliding window of three unconsumed positions including any playing clip, and at most three in-flight requests per tab. Set a 30-second deadline per dispatched job across both fetches.
- Buffer out-of-order results until the next expected position is terminal or ready to play. Advance on playback completion, skip, timeout, terminal request failure, or media error. On `NotAllowedError`, keep the current clip and expose a **Play / Resume** button. Call `play()` on the same element directly from its trusted click handler and continue on `ended` when Chrome permits.
- On page flip, increment the generation, cancel old-generation fetches, pause and clear audio, release buffered results, and ignore stale responses. Native inference may finish after cancellation. Create object URLs in the content script only when a clip is about to play. Revoke each once on completion, media error, generation reset, or teardown. Abort on navigation or port disconnect.

**Verify from the repository root**

```powershell
node --test extension/tests/player.test.mjs
node --test extension/tests/content.test.mjs extension/tests/background.test.mjs extension/tests/player.test.mjs
```

Deliver results in order `2, 0, 1` and assert playback order `0, 1, 2`. Cover skipped and failed items, a stalled first item, prefetch bounds, disconnect and deadline cleanup, page flip during playback and inference, stale results, gesture recovery, and exactly-once URL revocation. Repeat both fixture flows in a fresh Chrome profile for real autoplay behavior.

## API and message contracts

The following JSON Schema 2020-12 definitions specify the payloads. Implement backend and provider contracts with Pydantic. Validate extension message fields and sender scope before dispatch.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$defs": {
    "health": {
      "type": "object", "additionalProperties": false,
      "required": ["status", "ttsReady"],
      "properties": {"status": {"const": "ok"}, "ttsReady": {"type": "boolean"}}
    },
    "extraction": {
      "type": "object", "additionalProperties": false,
      "required": ["segments"],
      "properties": {
        "segments": {
          "type": "array", "maxItems": 20,
          "items": {"type": "string", "minLength": 1, "maxLength": 200}
        }
      }
    },
    "audio": {
      "type": "object", "additionalProperties": false,
      "required": ["status", "mimeType", "audioBase64"],
      "properties": {
        "status": {"const": "audio"}, "mimeType": {"const": "audio/wav"},
        "audioBase64": {
          "type": "string", "contentEncoding": "base64",
          "minLength": 1, "maxLength": 5600000
        }
      }
    },
    "skip": {
      "type": "object", "additionalProperties": false,
      "required": ["status", "reason"],
      "properties": {
        "status": {"const": "skipped"}, "reason": {"enum": ["silent", "safety_refusal"]}
      }
    },
    "error": {
      "type": "object", "additionalProperties": false,
      "required": ["status", "code"],
      "properties": {
        "status": {"const": "error"},
        "code": {"enum": [
          "invalid_upload", "too_large", "unsupported_image", "origin_denied",
          "busy", "vision_unavailable", "tts_unavailable", "image_fetch_failed",
          "backend_unreachable", "timeout"
        ]}
      }
    },
    "panelResponse": {
      "oneOf": [
        {"$ref": "#/$defs/audio"}, {"$ref": "#/$defs/skip"}, {"$ref": "#/$defs/error"}
      ]
    },
    "counter": {"type": "integer", "minimum": 0, "maximum": 9007199254740991},
    "requestMessage": {
      "type": "object", "additionalProperties": false,
      "required": ["type", "generation", "sequenceId", "imageUrl"],
      "properties": {
        "type": {"const": "process"},
        "generation": {"$ref": "#/$defs/counter"},
        "sequenceId": {"$ref": "#/$defs/counter"},
        "imageUrl": {"type": "string", "pattern": "^https?://", "maxLength": 8192}
      }
    },
    "cancelMessage": {
      "type": "object", "additionalProperties": false,
      "required": ["type", "generation"],
      "properties": {
        "type": {"const": "cancel"}, "generation": {"$ref": "#/$defs/counter"}
      }
    },
    "resultMessage": {
      "type": "object", "additionalProperties": false,
      "required": ["type", "generation", "sequenceId", "result"],
      "properties": {
        "type": {"const": "result"},
        "generation": {"$ref": "#/$defs/counter"},
        "sequenceId": {"$ref": "#/$defs/counter"},
        "result": {"$ref": "#/$defs/panelResponse"}
      }
    }
  }
}
```

| Interface | Request | Response |
| --- | --- | --- |
| `GET /health` | No body | 200 `health` |
| Gemini | Normalized JPEG and extraction prompt | `extraction` or provider refusal metadata |
| `POST /process-panel` | `multipart/form-data` with one required binary `image` | 200 `audio` or `skip`. Failures use `error`. |
| Reader to worker | `requestMessage` or `cancelMessage` | Worker sends `resultMessage` for current completed jobs. Cancellation has no reply. |

Map endpoint failures to 400 `invalid_upload` (including request validation), 403 `origin_denied`, 413 `too_large`, 415 `unsupported_image`, 502 `vision_unavailable`, and 503 `busy` or `tts_unavailable`. The worker reports image-fetch, malformed backend response or connection, and deadline failures as `image_fetch_failed`, `backend_unreachable`, and `timeout`, respectively. Keep ordering identifiers on the extension port. Use base64 WAV over Chrome's JSON-serialized messages and enforce the corresponding 4,200,000-byte raw WAV limit before encoding. Map oversized synthesis output to `tts_unavailable`.

## End-to-end acceptance on 8 GB Windows

Warm Kokoro and OCR with Chrome open. Exercise a continuous scroll and ten alternating page flips with full prefetch. Record peak backend working set and system available memory in `backend/README.md`. Pass when the otherwise idle target keeps at least 1 GB available and the backend settles within 200 MiB of its warm baseline within 60 seconds. If it fails, retest at a 1,536-pixel normalization limit and record any remaining measured blocker. Treat the RAM target, reader selectors, free-tier availability, and actual autoplay behavior as acceptance checks that require representative runs.
