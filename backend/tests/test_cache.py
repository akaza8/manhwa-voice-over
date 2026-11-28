import asyncio
from dataclasses import replace
from hashlib import sha256

import pytest

from app.cache import CacheKey, ExtractionCache
from app.schemas import Extraction


def cache_key(image: bytes) -> CacheKey:
    return CacheKey(sha256(image).hexdigest(), "gemini", "test-model", "1")


def test_cache_persists_and_partitions_by_every_key_field(tmp_path):
    path = tmp_path / "data" / "cache.sqlite3"
    original = cache_key(b"first panel")
    entries = {
        original: Extraction(segments=["Gemini dialogue"]),
        replace(original, provider="ocr"): Extraction(segments=["OCR dialogue"]),
        replace(original, model_version="other-model"): Extraction(segments=[]),
        replace(original, prompt_schema_version="2"): Extraction(segments=["Updated prompt"]),
        cache_key(b"second panel"): Extraction(segments=["Second panel"]),
    }
    cache = ExtractionCache(path)
    for key, result in entries.items():
        cache.put(key, result)

    reopened = ExtractionCache(path)
    assert {key: reopened.get(key) for key in entries} == entries
    assert reopened.get(cache_key(b"never cached")) is None


def test_eviction_uses_reads_and_upserts_as_accesses(tmp_path):
    path = tmp_path / "cache.sqlite3"
    cache = ExtractionCache(path, capacity=3)
    first, second, third, fourth, fifth = [cache_key(bytes([index])) for index in range(5)]
    empty = Extraction(segments=[])
    for key in (first, second, third):
        cache.put(key, empty)

    assert cache.get(first) == empty
    reopened = ExtractionCache(path, capacity=3)
    reopened.put(fourth, empty)
    assert reopened.get(second) is None

    updated = Extraction(segments=["Updated"])
    reopened.put(third, updated)
    reopened.put(fifth, empty)
    assert reopened.get(first) is None
    assert reopened.get(third) == updated
    assert reopened.get(fourth) == empty
    assert reopened.get(fifth) == empty


def test_simultaneous_misses_share_work_and_cancellation_keeps_other_waiters(tmp_path):
    cache = ExtractionCache(tmp_path / "cache.sqlite3")
    key = cache_key(b"duplicate")
    expected = Extraction(segments=["Shared"])

    async def scenario():
        started = asyncio.Event()
        release = asyncio.Event()
        calls = 0

        async def compute():
            nonlocal calls
            calls += 1
            started.set()
            await release.wait()
            return expected

        first = asyncio.create_task(cache.get_or_compute(key, compute))
        await started.wait()
        duplicates = [asyncio.create_task(cache.get_or_compute(key, compute)) for _ in range(5)]
        await asyncio.sleep(0)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        release.set()
        results = await asyncio.gather(*duplicates)
        assert results == [expected] * 5
        assert calls == 1
        results[0].segments.clear()
        assert results[1] == expected
        assert await cache.get_or_compute(key, compute) == expected
        assert calls == 1
        assert not cache._in_flight

    asyncio.run(scenario())


def test_failed_computations_are_removed_and_can_be_retried(tmp_path):
    cache = ExtractionCache(tmp_path / "cache.sqlite3")
    key = cache_key(b"retry")

    async def unavailable():
        raise RuntimeError("provider unavailable")

    async def available():
        return Extraction(segments=[])

    async def scenario():
        with pytest.raises(RuntimeError, match="provider unavailable"):
            await cache.get_or_compute(key, unavailable)
        assert not cache._in_flight
        assert await cache.get_or_compute(key, available) == Extraction(segments=[])

    asyncio.run(scenario())
