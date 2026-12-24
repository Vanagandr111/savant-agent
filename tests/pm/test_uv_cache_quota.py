"""A cache that outgrows its budget is trimmed oldest-first, never wholesale.

The cache is what makes a retry cheap after a dropped connection, so deleting it
was never the answer -- but it also had no ceiling, and two failures in a row on
a slow link could leave hundreds of MB behind until some later volume-pressure
decision spent the whole thing at once. Trimming by mtime keeps the recent
entries (the ones a retry actually needs) and bounds the damage.
"""

from __future__ import annotations

import time
from pathlib import Path

from pm import recovery

# Small numbers so the test never needs a real cache on disk.
LIMIT = 1000


def _entry(root: Path, name: str, age_seconds: int, size: int) -> Path:
    """Create one cache entry of `size` bytes, last touched `age_seconds` ago."""
    target = root / name
    target.mkdir(parents=True, exist_ok=True)
    payload = target / "payload.bin"
    payload.write_bytes(b"x" * size)
    stamp = time.time() - age_seconds
    import os

    os.utime(payload, (stamp, stamp))
    os.utime(target, (stamp, stamp))
    return target


def test_entries_over_the_limit_are_trimmed_oldest_first(tmp_path: Path, monkeypatch) -> None:
    cache = tmp_path / "cache" / "uv"
    monkeypatch.setattr(recovery, "uv_cache_path", lambda: cache)
    # 3 x 400 = 1200 over a 1000 budget: exactly one entry has to go, and it is
    # the oldest one -- the freshest two are what a retry reuses.
    _entry(cache, "oldest", age_seconds=3_600, size=400)
    _entry(cache, "middle", age_seconds=1_800, size=400)
    _entry(cache, "freshest", age_seconds=10, size=400)

    removed = recovery.enforce_uv_cache_quota(LIMIT, cache=cache)

    assert removed == 1, removed
    assert not (cache / "oldest").exists(), "the oldest entry should be spent first"
    assert (cache / "middle").exists()
    assert (cache / "freshest").exists()


def test_a_cache_within_budget_is_left_alone(tmp_path: Path, monkeypatch) -> None:
    cache = tmp_path / "cache" / "uv"
    monkeypatch.setattr(recovery, "uv_cache_path", lambda: cache)
    _entry(cache, "only", age_seconds=100, size=600)

    recovery.enforce_uv_cache_quota(LIMIT, cache=cache)

    assert (cache / "only").exists()


def test_trimming_stops_as_soon_as_the_cache_fits(tmp_path: Path, monkeypatch) -> None:
    """Not a full sweep: the point is a budget, not an emptied cache."""
    cache = tmp_path / "cache" / "uv"
    monkeypatch.setattr(recovery, "uv_cache_path", lambda: cache)
    for index in range(6):
        _entry(cache, f"e{index}", age_seconds=3_600 - index, size=300)

    removed = recovery.enforce_uv_cache_quota(LIMIT, cache=cache)

    # 6 x 300 = 1800 over a 1000 budget: 800 has to go, so three entries (the
    # three oldest) are spent and the rest stay -- it stops at the budget.
    assert removed == 3, removed
    remaining = sorted(p.name for p in cache.iterdir() if p.is_dir())
    assert remaining == ["e3", "e4", "e5"], remaining


def test_a_missing_cache_is_not_an_error(tmp_path: Path) -> None:
    recovery.enforce_uv_cache_quota(LIMIT, cache=tmp_path / "absent")


def test_the_network_failure_rule_is_untouched(tmp_path: Path, monkeypatch) -> None:
    """Regression: a transport failure must still keep the cache."""
    cache = tmp_path / "cache" / "uv"
    monkeypatch.setattr(recovery, "uv_cache_path", lambda: cache)
    entry = _entry(cache, "kept", age_seconds=10, size=600)

    # A tiny free-space reading plus a transport failure: the cache survives.
    monkeypatch.setattr(
        recovery.shutil, "disk_usage", lambda _p: type("U", (), {"free": 0})()
    )
    recovery._free_a_full_volume(network=True)

    assert entry.exists()
