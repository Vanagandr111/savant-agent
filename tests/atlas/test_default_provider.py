"""New installs get the Atlas memory provider, so a fresh client reads and writes by default."""
from __future__ import annotations

from hermes_cli.config_defaults import DEFAULT_CONFIG


def test_new_install_defaults_to_the_atlas_memory_provider():
    assert DEFAULT_CONFIG["memory"]["provider"] == "atlas"


def test_atlas_provider_is_a_bundled_memory_provider():
    from pathlib import Path

    from plugins.memory import find_provider_dir

    found = find_provider_dir("atlas")
    assert found is not None, "bundled plugins/memory/atlas must be discoverable"
    assert Path(found).is_dir()
