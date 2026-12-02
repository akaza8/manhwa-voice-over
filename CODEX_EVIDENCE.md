# 1. Overview & Models Used

Manhwa Voice-Over v1 reads English dialogue aloud on desktop WEBTOON through a Chrome extension and a local FastAPI backend. The Git remote is [akaza8/manhwa-voice-over](https://github.com/akaza8/manhwa-voice-over).

- **Codex setup.** VS Code with the Codex CLI and extension, with Plan Mode for planning and `AGENTS.md` for repository instructions. Historical Codex model IDs are **[add model IDs from Codex session history]**. [AGENTS.md](AGENTS.md) · [PLANS.md](PLANS.md)
- **Application models.** Kokoro v1.0 ONNX with the `af_heart` voice runs speech synthesis on CPU. RapidOCR handles local English OCR. Optional Gemini vision uses the model configured via `GEMINI_MODEL` in `backend/.env`. [TTS implementation](backend/app/tts.py) · [Vision configuration](backend/README.md#panel-dialogue-extraction)

## 2. The 8 Lifecycle Stages

### Understand

- Targeted Windows 11 with 8 GB RAM, a 4 GB RTX GPU, and a $0 budget. CPU-only ONNX and one inference slot limit hardware demands. [Hardware constraints](AGENTS.md#hardware--budget-constraints) · [Implementation plan](PLANS.md)
- Accounted for page CORS, lazy-loaded images, and readers that reuse DOM elements on page flips. Reader profiles define selectors and hosts, and the MV3 service worker fetches the panel images. [Reader profiles](extension/readers.js) · [Background worker](extension/background.js) · [DOM detection](extension/content.js)
- Chose RapidOCR for a zero-cost, local English path that can pick up watermarks and other visible text. Optional Gemini extracts dialogue with structured output, sends panels to Google, and falls back to OCR on quota or transport failures. [Extraction trade-offs](backend/README.md#panel-dialogue-extraction)

### Plan

- Created `AGENTS.md` and `PLANS.md` in Codex Plan Mode. The first commit records both files. [AGENTS.md](AGENTS.md) · [PLANS.md](PLANS.md) · [Initial commit](https://github.com/akaza8/manhwa-voice-over/commit/c8cb6e8cf0aaadacf8799cb4a7c161b9cddd188c)
- Split the work into five modules with a verification step for each. Defined JSON schemas for health, extraction, panel responses, and MV3 port messages, with Pydantic models for backend contracts. [API and message contracts](PLANS.md#api-and-message-contracts) · [Pydantic schemas](backend/app/schemas.py)

### Build

- Modules 1–2 added FastAPI and serialized Kokoro TTS, then Gemini extraction, RapidOCR fallback, and a SQLite extraction cache. [Module 1 commit](https://github.com/akaza8/manhwa-voice-over/commit/c8cb6e8cf0aaadacf8799cb4a7c161b9cddd188c) · [Module 2 commit](https://github.com/akaza8/manhwa-voice-over/commit/f7fc918c245ad2c8ecebda6d0863cea215fe98c5)
- Modules 3–4 added `POST /process-panel` and Chrome MV3 panel detection and background fetching for scroll and click-next readers. [Module 3 commit](https://github.com/akaza8/manhwa-voice-over/commit/390c8c86195aea247dbb31709e3d67991668be40) · [Module 4 commit](https://github.com/akaza8/manhwa-voice-over/commit/293a0b06ec5fbc343808d4c933d0ae172dbd93aa)
- Module 5 added ordered playback, bounded prefetch, and cancellation on page flips. The follow-up added WEBTOON support, pause/resume, and Auto-scroll. [Playback commit](https://github.com/akaza8/manhwa-voice-over/commit/9c68b4e539a8e62c640ed2fc5b9eda3d61030d67) · [WEBTOON and Auto-scroll commit](https://github.com/akaza8/manhwa-voice-over/commit/8672c51c2066f0a16417e69ef9690661a373d26d)

### Test

- Verified **52 backend pytest tests passed** with `uv run pytest`, including mocked Gemini responses, cache behavior, panel processing, and TTS serialization. [Backend tests](backend/tests/) · [Gemini tests](backend/tests/test_vision.py)
- Verified **29 extension tests passed** with `node --test`, covering image fetches, DOM changes, playback ordering, cancellation, and Auto-scroll. [Extension tests](extension/tests/)
- Reported browser validation included headless Chrome fixture checks and a live desktop WEBTOON episode. The repo documents the test flows. **[Add browser test logs or screenshots]**. [Chrome fixture steps](extension/README.md#reload-and-test-in-chrome) · [Live WEBTOON steps](extension/README.md#read-on-webtoon)

### Review

- PR #1 added GitHub Actions CI. Its `[P2]` runner fix moved backend pytest from `ubuntu-latest` to `windows-latest`. [PR #1](https://github.com/akaza8/manhwa-voice-over/pull/1) · [Merge commit](https://github.com/akaza8/manhwa-voice-over/commit/086dfd693e5bcc66d544fe9a0b9e2ef4a7dcdf27) · [Windows runner fix](https://github.com/akaza8/manhwa-voice-over/commit/566e5cc8f690b3a15996108940797c29e0b66491)
- Cancellation locking keeps native Kokoro inference serialized even when the caller cancels. The fix and regression test are recorded in Module 1. [TTS lock](backend/app/tts.py#L46) · [Cancellation regression test](backend/tests/test_tts.py#L135)
- Manual-scroll takeover stops Auto-scroll on user input while audio continues. The behavior and regression test are recorded in the Module 5 follow-up. [Manual input handlers](extension/content.js#L332) · [Takeover regression test](extension/tests/content.test.mjs#L263)

### Document

- The root README walks through Windows setup, backend startup, and loading the unpacked extension. [Root README](README.md)
- The backend README covers model files, health checks, extraction and cache behavior, and the panel API. [Backend README](backend/README.md)
- The extension README covers fixture testing, WEBTOON setup, and playback controls. [Extension README](extension/README.md)

### Ship

- The v1 completion commit includes the unpacked MV3 extension, WEBTOON playback, and Windows setup instructions. [v1 completion commit](https://github.com/akaza8/manhwa-voice-over/commit/8672c51c2066f0a16417e69ef9690661a373d26d) · [Windows setup](README.md#run-on-windows)
- GitHub Release `v1.0.0` (**[[paste verified GitHub Release URL](https://github.com/akaza8/manhwa-voice-over/releases/tag/v1.0.0)]**). [Repository releases](https://github.com/akaza8/manhwa-voice-over/releases)

### Automate

- Pushes and pull requests trigger backend pytest on Windows with Python 3.12 and extension `node --test` on Ubuntu with Node 22. [CI workflow](.github/workflows/ci.yml)
- Successful CI run covering both jobs (**[paste verified green GitHub Actions run URL]**). [CI run history](https://github.com/akaza8/manhwa-voice-over/actions/workflows/ci.yml)
