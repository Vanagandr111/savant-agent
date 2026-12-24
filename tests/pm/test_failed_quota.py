"""A failed build must not accumulate: one diagnostic tree per parent.

`quarantine()` replaces a target of the SAME name, but every attempt builds a
fresh ``<uuid>`` generation, so two consecutive failures used to leave two
different ``<uuid>.failed`` trees — and a slow link could leave hundreds of MB
sitting until the daily GC reclaimed them. The diagnosis value is in the LAST
failure; older ones are noise that costs disk.
"""

from __future__ import annotations

import shutil
from pathlib import Path

from pm.filesystem import FAILED_SUFFIX, quarantine


def _failed_siblings(parent: Path) -> list[Path]:
    return sorted(p for p in parent.iterdir() if p.is_dir() and p.name.endswith(FAILED_SUFFIX))


def test_a_new_failure_keeps_only_the_latest_diagnostic_tree(tmp_path: Path) -> None:
    parent = tmp_path / "environments"
    parent.mkdir(parents=True)
    for n in range(4):
        old = parent / f"gen-{n}{FAILED_SUFFIX}"
        old.mkdir()
        (old / "leftover.py").write_text(f"# {n}\n", encoding="utf-8")

    failing = parent / "gen-4"
    failing.mkdir()
    (failing / "partial.py").write_text("# partial\n", encoding="utf-8")

    kept = quarantine(failing)

    assert kept is not None
    assert kept.name == f"gen-4{FAILED_SUFFIX}"
    survivors = _failed_siblings(parent)
    # Exactly one tree survives: the one that just failed.
    assert [p.name for p in survivors] == [f"gen-4{FAILED_SUFFIX}"]
    assert (kept / "partial.py").read_text(encoding="utf-8") == "# partial\n"


def test_failed_trees_outside_the_parents_directory_are_left_alone(tmp_path: Path) -> None:
    parent = tmp_path / "environments"
    parent.mkdir(parents=True)
    other = tmp_path / "elsewhere"
    other.mkdir()
    stranger = other / f"unrelated{FAILED_SUFFIX}"
    stranger.mkdir()

    failing = parent / "gen-1"
    failing.mkdir()

    quarantine(failing)

    assert stranger.is_dir(), "a .failed in another parent must not be swept"
    assert _failed_siblings(parent) == [parent / f"gen-1{FAILED_SUFFIX}"]


def test_replacing_the_same_target_does_not_leave_two_trees(tmp_path: Path) -> None:
    parent = tmp_path / "environments"
    parent.mkdir(parents=True)
    first = parent / f"gen-0{FAILED_SUFFIX}"
    first.mkdir()

    failing = parent / "gen-0"
    failing.mkdir()

    quarantine(failing)

    assert _failed_siblings(parent) == [first]
