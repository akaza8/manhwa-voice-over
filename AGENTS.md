# AGENTS.md — Manhwa Voice-Over Prototype (v1)

## Hardware & Budget Constraints
- OS: Windows 11, 8 GB RAM, 4 GB RTX GPU.
- Budget: $0 only. No Docker Desktop, no heavy PyTorch installs, no paid APIs.
- Keep RAM usage low: serialize local TTS inference (concurrency = 1).

## Repo Layout
- `backend/` — Native Python 3.12 + FastAPI (`uv` managed)
  - `app/main.py`, `app/vision.py`, `app/tts.py`, `app/cache.py`, `app/schemas.py`
  - `models/` — Local `kokoro-v1.0.onnx` and `voices-v1.0.bin` (gitignored)
- `extension/` — Chrome Extension (Manifest V3, Vanilla JS, no build step)
  - `manifest.json`, `content.js`, `background.js`, `styles.css`

## Commands
- Backend setup: `cd backend && uv sync`
- Run backend: `cd backend && uv run uvicorn app.main:app --reload --port 8000`
- Run tests: `cd backend && uv run pytest`

## Engineering Rules
- Never hardcode Gemini model names or API keys; read from `backend/.env`.
- Use Pydantic models for all API request/response contracts and Gemini structured output.
- Extension must fetch images via `background.js` to avoid page CORS issues.
- Always filter punctuation-only dialogue before calling Kokoro TTS.
- Do not touch multiple modules in one turn; complete and verify one module at a time.

## Done Criteria
- Backend changes must include runnable `pytest` unit tests (mocking Gemini API calls) and pass `uv run pytest`.
- Explain any new Python/FastAPI/MV3 concept briefly using Java/Spring Boot analogies.