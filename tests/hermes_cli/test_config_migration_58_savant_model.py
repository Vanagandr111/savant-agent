"""Migration 57→58: retired Savant portal model pulsar-v0.2 becomes savant:quasar-v0.2."""

import os
from unittest.mock import patch

import hermes_yaml as yaml


def _run(home, model, version=57):
    from hermes_cli.config_migrations import run_migrations

    home.mkdir()
    payload = {"model": model}
    if version is not None:
        payload["_config_version"] = version
    (home / "config.yaml").write_text(yaml.safe_dump(payload), encoding="utf-8")
    with patch.dict(os.environ, {"HERMES_HOME": str(home)}, clear=False):
        run_migrations(57 if version is not None else 0, {"env_added": [], "config_added": [], "warnings": []},
                       quiet=True, unversioned=version is None)
    return yaml.safe_load((home / "config.yaml").read_text(encoding="utf-8"))["model"]


def test_old_portal_pulsar_moves_to_savant_quasar(tmp_path):
    model = _run(tmp_path / "old", {"provider": "nous", "default": "pulsar-v0.2"})
    assert model["provider"] == "savant" and model["default"] == "quasar-v0.2"


def test_other_chosen_model_survives(tmp_path):
    model = _run(tmp_path / "other", {"provider": "nous", "default": "deepseek-v4.1-flash"})
    assert model == {"provider": "nous", "default": "deepseek-v4.1-flash"}


def test_unversioned_old_config_still_migrates(tmp_path):
    model = _run(tmp_path / "unversioned", {"provider": "custom", "default": "pulsar-v0.2"}, version=None)
    assert model["provider"] == "savant" and model["default"] == "quasar-v0.2"
