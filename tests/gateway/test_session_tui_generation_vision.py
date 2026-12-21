"""Canonical owner ``config.set`` for generation/vision_mode and session.info projection."""

import asyncio
from types import SimpleNamespace

import pytest
import hermes_yaml as yaml

from gateway.session_contract import SessionRef
from gateway import session_tui_config
from persistence.core.errors import AuthorityRefusal


def _fake_owner(home):
    authority = SimpleNamespace(profile_id=str(home), sessions={})
    actor = SimpleNamespace(profile_id=str(home), capabilities={"session:read", "session:control"})
    connection = SimpleNamespace(authority=authority, actor=actor)
    ref = SessionRef(str(home), "")
    return connection, ref


def test_canonical_generation_and_vision_mode_write_and_validate(tmp_path, monkeypatch):
    home = tmp_path / "profile"
    home.mkdir()
    (home / "config.yaml").write_text("{}")
    connection, ref = _fake_owner(home)
    published = []
    monkeypatch.setattr(session_tui_config, "_publish_profile_session_info", lambda conn: published.append(conn))

    result = asyncio.run(session_tui_config.config_set(
        connection, ref, {"key": "generation", "value": {"temperature": 0.8, "max_tokens": 300}}))
    assert result == {
        "key": "generation",
        "value": {"temperature": 0.8, "top_p": None, "frequency_penalty": None,
                  "presence_penalty": None, "max_tokens": 300},
    }
    saved = yaml.safe_load((home / "config.yaml").read_text())["generation"]
    assert saved["temperature"] == 0.8 and saved["max_tokens"] == 300

    # Partial dict merges; reset nulls every field.
    result = asyncio.run(session_tui_config.config_set(
        connection, ref, {"key": "generation", "value": {"presence_penalty": 0.5}}))
    assert result["value"]["temperature"] == 0.8 and result["value"]["presence_penalty"] == 0.5
    result = asyncio.run(session_tui_config.config_set(connection, ref, {"key": "generation", "value": "reset"}))
    assert all(value is None for value in result["value"].values())
    assert published == [connection, connection, connection]

    for bad in ({"temperature": 9}, {"max_tokens": -1}, {"unknown": 1}, "oops"):
        with pytest.raises(AuthorityRefusal) as exc:
            asyncio.run(session_tui_config.config_set(connection, ref, {"key": "generation", "value": bad}))
        assert exc.value.reason == "invalid_params"

    result = asyncio.run(session_tui_config.config_set(
        connection, ref, {"key": "vision_mode", "value": "aux_detailed"}))
    assert result == {"key": "vision_mode", "value": "aux_detailed"}
    saved = yaml.safe_load((home / "config.yaml").read_text())
    assert saved["agent"]["image_input_mode"] == "text"
    assert saved["auxiliary"]["vision"]["prompt_mode"] == "detailed"

    asyncio.run(session_tui_config.config_set(connection, ref, {"key": "vision_mode", "value": "native"}))
    saved = yaml.safe_load((home / "config.yaml").read_text())
    assert saved["agent"]["image_input_mode"] == "native"
    assert saved["auxiliary"]["vision"]["prompt_mode"] == "detailed"

    result = asyncio.run(session_tui_config.config_set(
        connection, ref, {"key": "vision_mode", "value": "off"}))
    assert result == {"key": "vision_mode", "value": "off"}
    saved = yaml.safe_load((home / "config.yaml").read_text())
    assert saved["vision"]["enabled"] is False
    assert saved["agent"]["image_input_mode"] == "native"

    asyncio.run(session_tui_config.config_set(connection, ref, {"key": "vision_mode", "value": "native"}))
    saved = yaml.safe_load((home / "config.yaml").read_text())
    assert saved["vision"]["enabled"] is True

    with pytest.raises(AuthorityRefusal) as exc:
        asyncio.run(session_tui_config.config_set(connection, ref, {"key": "vision_mode", "value": "auto"}))
    assert exc.value.reason == "invalid_params"


def test_canonical_session_info_projects_generation_and_vision_mode(tmp_path, monkeypatch):
    from gateway.session_local import local_session_info
    from tests.gateway.test_surface_admission import _authority
    from tui_gateway.contracts.canonical import CanonicalSessionInfo

    async def answer(event):
        return "ok"

    async def probe():
        authority = await _authority(tmp_path, monkeypatch, answer)
        agent = SimpleNamespace(model="gpt-4o", provider="openai", api_mode="chat_completions")
        authority.runner._cached_agent_for = lambda route: agent
        cfg = {
            "generation": {"temperature": 0.6, "top_p": 0.95, "frequency_penalty": None,
                           "presence_penalty": 0.2, "max_tokens": 1024},
            "agent": {"image_input_mode": "text"},
            "auxiliary": {"vision": {"prompt_mode": "fast"}},
        }
        import hermes_cli.config as config_mod
        monkeypatch.setattr(config_mod, "load_config_readonly", lambda: cfg)
        return local_session_info(authority, SessionRef(authority.profile_id, "s")), cfg

    info, cfg = asyncio.run(probe())
    assert info["generation"] == cfg["generation"]
    assert info["vision_mode"] == "aux_fast"
    CanonicalSessionInfo.model_validate({**info, "desktop_protocol": "hermes-gateway-v1"})
