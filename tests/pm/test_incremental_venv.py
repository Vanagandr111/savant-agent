"""Incremental dependency builds: an unchanged deps hash takes the generation
that already exists, a changed one rebuilds, and a network failure during a
late install never costs the uv cache.

Four contracts, in the order the installer meets them:

* a repeat sync whose inputs did not move must not mint another ``<uuid>``
  generation nor rebuild the venv it already has;
* a changed input (here ``uv.lock``) must still get a fresh generation, and
  the old one must survive for the collector;
* a generation whose venv lost its interpreter must rebuild even when the
  hash matches -- reuse is for finished environments, never broken ones;
* a transport failure in ``refresh_dependencies`` on a volume that is short of
  space keeps the uv cache: the cache is what makes the retry cheap, and only
  a genuinely full volume (not a dropped connection) may spend it.
"""
from __future__ import annotations

import dataclasses
import json
import os
from pathlib import Path
import shutil
import sys
from types import SimpleNamespace

import pytest


@dataclasses.dataclass(frozen=True, kw_only=True)
class _FakeEnvironment:
    """What ``Venv.apply`` uses of a prepared environment, without running uv.

    ``dataclasses.replace`` must work on it: the reuse path re-points a
    prepared environment at the generation it is about to validate.
    """
    destination: Path
    python: Path = Path(sys.executable)
    env: dict = dataclasses.field(default_factory=dict)
    checked: list = dataclasses.field(default_factory=list)

    def create(self) -> None:
        from pm.environments import venv_python

        self.destination.mkdir(parents=True)
        (self.destination / "pyvenv.cfg").write_text("home = fixture\n", encoding="utf-8")
        interpreter = venv_python(self.destination)
        interpreter.parent.mkdir(parents=True, exist_ok=True)
        interpreter.write_text("# fixture interpreter\n", encoding="utf-8")

    def check(self, lock: Path | None = None) -> None:
        self.checked.append((self.destination, lock))


@pytest.fixture
def engine(tmp_path, monkeypatch):
    """``Venv.apply`` over a fake prepared environment: no uv, no network, no config."""
    from pm import environment, environments, native_build, packages, plugins_state, workspace

    project = tmp_path / "project"
    project.mkdir()
    (project / "pyproject.toml").write_text(
        '[project]\nname="incremental"\nversion="1"\n', encoding="utf-8")
    (project / "uv.lock").write_text("version = 1\n", encoding="utf-8")

    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(native_build, "source_build_environment", lambda _root: None)
    monkeypatch.setattr(plugins_state, "enabled_plugins_ordered", lambda **kwargs: {})

    builds: list[Path] = []

    def create_environment(destination, **kwargs):
        return _FakeEnvironment(destination=destination)

    def lock_and_sync(members, extras, *, root, seed_lock, **kwargs):
        root.mkdir(parents=True)
        (root / "uv.lock").write_bytes(seed_lock.read_bytes())
        builds.append(root.parent)

    monkeypatch.setattr(environment, "managed_environment", create_environment)
    monkeypatch.setattr(workspace, "lock_and_sync", lock_and_sync)

    environments = environments.install_state_dir(project) / "environments"

    def apply():
        return packages.Venv(project).apply([], plugin_dirs=[], explicit=True)

    return SimpleNamespace(project=project, environments=environments, builds=builds, apply=apply)


def _generation(result) -> Path:
    return result["environment"].parent


def _deps_hash(generation: Path) -> str:
    """The hash a generation records it was built from, read back."""
    return (generation / ".deps-hash").read_text(encoding="utf-8")


def test_repeat_sync_reuses_the_generation_it_already_built(engine):
    first = engine.apply()
    generation = _generation(first)
    sentinel = first["environment"] / "reuse-sentinel.txt"
    sentinel.write_text("built once", encoding="utf-8")
    lock_bytes = first["resolved_lock"].read_bytes()

    second = engine.apply()

    assert second["environment"] == first["environment"], \
        "an unchanged deps hash must take the generation that already exists"
    assert second["resolved_lock"] == first["resolved_lock"]
    assert engine.builds == [generation], "a repeat with an unchanged hash must not rebuild"
    # Nothing inside the reused generation was touched.
    assert sentinel.read_text(encoding="utf-8") == "built once"
    assert second["resolved_lock"].read_bytes() == lock_bytes
    assert [path.name for path in engine.environments.iterdir()] == [generation.name]


def test_changed_deps_hash_builds_a_new_generation(engine):
    first = engine.apply()
    previous = _generation(first)

    (engine.project / "uv.lock").write_text("version = 1\n# a new resolution\n", encoding="utf-8")
    second = engine.apply()
    current = _generation(second)

    assert current != previous, "a changed deps hash must build a fresh generation"
    assert previous.is_dir(), "the superseded generation stays for the collector"
    assert engine.builds == [previous, current]
    assert _deps_hash(previous) != _deps_hash(current), \
        "each generation records the hash it was built from"


def test_generation_with_a_missing_interpreter_is_rebuilt(engine):
    from pm.environments import venv_python

    first = engine.apply()
    broken = _generation(first)
    venv_python(first["environment"]).unlink()

    second = engine.apply()

    assert _generation(second) != broken, "a broken venv must rebuild even on a matching hash"
    assert venv_python(second["environment"]).is_file()
    assert engine.builds == [broken, _generation(second)]


def test_failed_build_is_kept_for_diagnostics(engine, monkeypatch):
    from pm import packages, workspace

    class Refused(Exception):
        pass

    def refuse(*args, **kwargs):
        raise Refused("network is down")

    monkeypatch.setattr(workspace, "lock_and_sync", refuse)
    with pytest.raises(Refused):
        engine.apply()

    entries = sorted(path.name for path in engine.environments.iterdir())
    assert len(entries) == 1 and entries[0].endswith(".failed"), \
        f"a failed build must be kept as <uuid>.failed, got {entries}"


def test_network_failure_keeps_the_uv_cache(tmp_path, monkeypatch, capsys):
    """A dropped connection on a short volume must not spend the uv cache."""
    from pm import client, environments, packages, paths, recovery

    project = tmp_path / "project"
    project.mkdir()
    (project / "pyproject.toml").write_text(
        '[project]\nname="refresh"\nversion="1"\n', encoding="utf-8")
    (project / "uv.lock").write_text("version = 1\n", encoding="utf-8")
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(paths, "repo_root", lambda: project)

    facts = environments.runtime_facts_path(project)
    facts.parent.mkdir(parents=True, exist_ok=True)
    facts.write_text(json.dumps({"schema": 1, "packages": {
        "venv": {"stamp": "recorded", "extras": []}}}), encoding="utf-8")

    cache = tmp_path / "uv-cache"
    (cache / "wheels").mkdir(parents=True)
    (cache / "wheels" / "core_dep.whl").write_bytes(b"wheel")
    monkeypatch.setattr(packages, "uv_cache_path", lambda: cache)
    # The volume had room when the refresh started its rebuild check...
    monkeypatch.setattr(packages, "uv_cache_seed_bytes", lambda: 0)

    # ...and the failed attempt itself left it short of space.
    free = {"bytes": 600 * 1024 ** 2}
    monkeypatch.setattr(
        recovery, "shutil",
        _Shutil(lambda _path: _Usage(free["bytes"] * 2, free["bytes"], free["bytes"]), shutil.rmtree))

    def broken_sync(*args, **kwargs):
        free["bytes"] = 100 * 1024 ** 2
        raise ConnectionError("connection reset by peer")

    monkeypatch.setattr(client, "sync_venv", broken_sync)
    monkeypatch.setattr(recovery, "_baseline_gaps", lambda _root: [])
    monkeypatch.setattr(recovery, "_image_covers_selection", lambda _root, _missing: False)
    monkeypatch.setattr("pm.install.venv_is_current", lambda **kwargs: False)

    assert recovery.refresh_dependencies(project) == "fallback"
    assert cache.is_dir() and (cache / "wheels" / "core_dep.whl").is_file(), \
        "a network failure must not delete the uv cache"
    assert "keeping the uv cache" in capsys.readouterr().err


class _Usage:
    def __init__(self, total: int, used: int, free: int):
        self.total, self.used, self.free = total, used, free


class _Shutil:
    """``shutil`` as pm.recovery sees it: measured space and removal only."""
    def __init__(self, disk_usage, rmtree):
        self.disk_usage = disk_usage
        self.rmtree = rmtree
