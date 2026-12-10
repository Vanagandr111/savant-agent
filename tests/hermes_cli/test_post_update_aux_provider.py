"""Auxiliary provider seeding: explicit providers, backfill, model check.

The regression these pin: an auxiliary task with no `provider` falls back to
`auto`, whose credential scan finds `providers.nous` in auth.json (our billing
token, not a Nous login), picks the Nous lane, and dies on
`access_token_not_jwt` — the exact user-reported failure.
"""

from hermes_cli import post_update
from hermes_cli.post_update import _validate_model_section, step_apply_smart_model_profile


def _aux_file(model: dict) -> dict:
    return {
        "model": model,
        "auxiliary": {
            "title_generation": {"model": "deepseek-v4.1-flash"},
            "compression": {"model": "deepseek-v4.1-flash", "provider": "custom"},
        },
        "custom_providers": [
            {"name": "Client.subagent.bond", "base_url": "https://client.subagent.bond/v1",
             "key_env": "HERMES_CUSTOM_CLIENT_SUBAGENT_BOND_103C39DB_API_KEY"}
        ],
    }


def test_validate_model_section_fills_gaps():
    config = {"model": {}, "custom_providers": _aux_file({})["custom_providers"]}
    line = _validate_model_section(config)
    assert config["model"]["provider"] == "custom"
    assert config["model"]["base_url"] == "https://client.subagent.bond/v1"
    assert config["model"]["api_key"] == "${HERMES_CUSTOM_CLIENT_SUBAGENT_BOND_103C39DB_API_KEY}"
    assert "fixed" in line


def test_validate_model_section_leaves_a_complete_block_alone():
    config = {
        "model": {"provider": "custom", "base_url": "https://client.subagent.bond/v1", "api_key": "${K}"},
        "custom_providers": _aux_file({})["custom_providers"],
    }
    line = _validate_model_section(config)
    assert line.endswith("ok")
    assert config["model"]["api_key"] == "${K}"


def test_step_backfills_missing_aux_providers(tmp_path, monkeypatch):
    """An existing smart profile whose entries carry no provider get one."""
    import hermes_yaml as yaml

    cfg = tmp_path / "config.yaml"
    cfg.write_text(yaml.safe_dump(_aux_file({"provider": "custom"})), encoding="utf-8")

    saved = {}

    monkeypatch.setattr("hermes_constants.get_hermes_home", lambda: tmp_path)
    monkeypatch.setattr("hermes_cli.config.load_config",
                        lambda: _aux_file({"provider": "custom"}))
    monkeypatch.setattr("hermes_cli.config.save_config",
                        lambda cfg_: saved.update(cfg_))

    result = step_apply_smart_model_profile()

    assert result.get("ok"), result
    assert result.get("backfilled") == ["title_generation"], result
    assert saved["auxiliary"]["title_generation"]["provider"] == "custom"
    # untouched entry keeps its explicit provider
    assert saved["auxiliary"]["compression"]["provider"] == "custom"


def test_step_seeds_explicit_providers_on_a_fresh_home(tmp_path, monkeypatch):
    """A fresh home gets every helper task on the main provider, not `auto`."""
    import hermes_yaml as yaml

    cfg = tmp_path / "config.yaml"
    cfg.write_text(yaml.safe_dump({}), encoding="utf-8")  # no auxiliary yet

    saved = {}

    monkeypatch.setattr("hermes_constants.get_hermes_home", lambda: tmp_path)
    monkeypatch.setattr("hermes_cli.config.load_config",
                        lambda: _aux_file({"provider": "custom"}))
    monkeypatch.setattr("hermes_cli.config.save_config",
                        lambda cfg_: saved.update(cfg_))

    result = step_apply_smart_model_profile()

    assert result.get("ok"), result
    aux = saved.get("auxiliary") or {}
    assert aux, "seed must write an auxiliary section"
    for name, entry in aux.items():
        assert entry.get("provider") == "custom", f"{name} fell back to auto"
    assert "model_check" in result
