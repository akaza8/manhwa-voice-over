import asyncio
import sqlite3
from collections.abc import Awaitable, Callable
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from app.schemas import ExtractionResult, extraction_result_adapter
from app.settings import DEFAULT_CACHE_PATH


@dataclass(frozen=True)
class CacheKey:
    image_sha256: str
    provider: Literal["gemini", "ocr"]
    model_version: str
    prompt_schema_version: str

    def parameters(self) -> tuple[str, str, str, str]:
        return self.image_sha256, self.provider, self.model_version, self.prompt_schema_version


class ExtractionCache:
    def __init__(self, path: Path = DEFAULT_CACHE_PATH, capacity: int = 2000):
        self._path = path
        self._capacity = capacity
        self._in_flight: dict[CacheKey, asyncio.Task[ExtractionResult | None]] = {}

    @contextmanager
    def _transaction(self):
        self._path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self._path)) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("""
                CREATE TABLE IF NOT EXISTS extractions (
                    image_sha256 TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    model_version TEXT NOT NULL,
                    prompt_schema_version TEXT NOT NULL,
                    result TEXT NOT NULL,
                    accessed INTEGER NOT NULL,
                    PRIMARY KEY (image_sha256, provider, model_version, prompt_schema_version)
                )
            """)
            connection.execute("""
                CREATE INDEX IF NOT EXISTS extractions_accessed ON extractions (accessed)
            """)
            yield connection

    def get(self, key: CacheKey) -> ExtractionResult | None:
        with self._transaction() as connection:
            row = connection.execute("""
                UPDATE extractions
                SET accessed = (SELECT MAX(accessed) + 1 FROM extractions)
                WHERE (image_sha256, provider, model_version, prompt_schema_version) = (?, ?, ?, ?)
                RETURNING result
            """, key.parameters()).fetchone()
        return extraction_result_adapter.validate_json(row[0]) if row else None

    def put(self, key: CacheKey, result: ExtractionResult) -> None:
        with self._transaction() as connection:
            connection.execute("""
                INSERT INTO extractions (image_sha256, provider, model_version,
                                         prompt_schema_version, result, accessed)
                VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(accessed), 0) + 1 FROM extractions))
                ON CONFLICT (image_sha256, provider, model_version, prompt_schema_version)
                DO UPDATE SET result = excluded.result, accessed = excluded.accessed
            """, (*key.parameters(), result.model_dump_json()))
            connection.execute("""
                DELETE FROM extractions WHERE rowid IN (
                    SELECT rowid FROM extractions ORDER BY accessed DESC LIMIT -1 OFFSET ?
                )
            """, (self._capacity,))

    async def get_or_compute(
        self, key: CacheKey, compute: Callable[[], Awaitable[ExtractionResult | None]]
    ) -> ExtractionResult | None:
        task = self._in_flight.get(key)
        if task is None:
            task = asyncio.create_task(self._get_or_compute(key, compute))
            self._in_flight[key] = task
            task.add_done_callback(lambda finished: self._finish(key, finished))
        result = await asyncio.shield(task)
        return result.model_copy(deep=True) if result is not None else None

    def _finish(self, key: CacheKey, task: asyncio.Task[ExtractionResult | None]) -> None:
        del self._in_flight[key]
        if not task.cancelled():
            task.exception()  # Retrieve failures even if all callers left.

    async def _get_or_compute(
        self, key: CacheKey, compute: Callable[[], Awaitable[ExtractionResult | None]]
    ) -> ExtractionResult | None:
        result = await asyncio.to_thread(self.get, key)
        if result is None:
            result = await compute()
            if result is not None:
                await asyncio.to_thread(self.put, key, result)
        return result
