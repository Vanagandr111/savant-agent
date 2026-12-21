"""`config.set` for dynamic ``generation`` and ``vision_mode`` plus session.info projection."""

import pytest
import hermes_yaml as yaml

from tui_gateway import server


@pytest.fixture
def config_home(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "_hermes_home", tmp_path)
    server._cfg_cache = server._cfg_sig = server._cfg_path = None
    yield tmp_path / "config.yaml"
    server._cfg_cache = server._cfg_sig = server._cfg_path = None


def _set(key, value):
    return server._methods["config.set"](1, {"key": key, "value": value})


def _yaml(path):
    return yaml.safe_load(path.read_text()) if path.exists() else {}


def test_generation_set_partial_merge_reset_and_validation(config_home, monkeypatch):
    emitted = []
    monkeypatch.setattr(server, "_emit_session_info", lambda sid, sess: emitted.append(sid))
    monkeypatch.setitem(server._sessions, "s1", {"agent": object()})

    answer = _set("generation", {"temperature": 0.7, "top_p": None, "max_tokens": 256})
    assert answer["result"] == {
        "key": "generation",
        "value": {"temperature": 0.7, "top_p": None, "frequency_penalty": None,
                  "presence_penalty": None, "max_tokens": 256},
    }
    assert _yaml(config_home)["generation"] == {
        "temperature": 0.7, "top_p": None, "frequency_penalty": None,
        "presence_penalty": None, "max_tokens": 256,
    }
    assert emitted == ["s1"]

    # JSON string input and partial merge keep the other fields.
    answer = _set("generation", '{"presence_penalty": 0.4}')
    assert answer["result"]["value"]["temperature"] == 0.7
    assert answer["result"]["value"]["presence_penalty"] == 0.4

    answer = _set("generation", "reset")
    assert answer["result"]["value"] == {
        "temperature": None, "top_p": None, "frequency_penalty": None,
        "presence_penalty": None, "max_tokens": None,
    }

    before = config_home.read_text()
    for bad in ({"temperature": 2.5}, {"top_p": -0.1}, {"temperature": 1.0, "bogus": 1},
                {"max_tokens": 0}, {"max_tokens": 1.5}, "not-json", [1, 2]):
        answer = _set("generation", bad)
        assert answer["error"]["code"] == 4002, (bad, answer)
    assert config_home.read_text() == before


def test_vision_mode_writes_explicit_image_input_mode_and_prompt_mode(config_home, monkeypatch):
    emitted = []
    monkeypatch.setattr(server, "_emit_session_info", lambda sid, sess: emitted.append(sid))
    monkeypatch.setitem(server._sessions, "s1", {"agent": object()})

    answer = _set("vision_mode", "aux_fast")
    assert answer["result"] == {"key": "vision_mode", "value": "aux_fast"}
    raw = _yaml(config_home)
    assert raw["agent"]["image_input_mode"] == "text"
    assert raw["auxiliary"]["vision"]["prompt_mode"] == "fast"
    assert emitted == ["s1"]

    answer = _set("vision_mode", "aux_detailed")
    assert answer["result"]["value"] == "aux_detailed"
    raw = _yaml(config_home)
    assert raw["agent"]["image_input_mode"] == "text"
    assert raw["auxiliary"]["vision"]["prompt_mode"] == "detailed"

    answer = _set("vision_mode", "native")
    assert answer["result"] == {"key": "vision_mode", "value": "native"}
    raw = _yaml(config_home)
    assert raw["agent"]["image_input_mode"] == "native"
    # native does not overwrite the prompt preference
    assert raw["auxiliary"]["vision"]["prompt_mode"] == "detailed"

    answer = _set("vision_mode", "off")
    assert answer["result"] == {"key": "vision_mode", "value": "off"}
    raw = _yaml(config_home)
    assert raw["vision"]["enabled"] is False
    # Turning eyes off preserves the routing preference for the next on toggle.
    assert raw["agent"]["image_input_mode"] == "native"
    assert raw["auxiliary"]["vision"]["prompt_mode"] == "detailed"

    answer = _set("vision_mode", "aux_fast")
    assert answer["result"] == {"key": "vision_mode", "value": "aux_fast"}
    raw = _yaml(config_home)
    assert raw["vision"]["enabled"] is True
    assert raw["agent"]["image_input_mode"] == "text"

    before = config_home.read_text()
    assert _set("vision_mode", "auto")["error"]["code"] == 4002
    assert _set("vision_mode", "")["error"]["code"] == 4002
    assert config_home.read_text() == before


def test_legacy_session_info_projects_generation_and_vision_mode(config_home, monkeypatch):
    config_home.write_text(yaml.safe_dump({
        "generation": {"temperature": 0.7, "top_p": None, "frequency_penalty": None,
                       "presence_penalty": None, "max_tokens": 512},
        "agent": {"image_input_mode": "text"},
        "auxiliary": {"vision": {"prompt_mode": "fast"}},
    }))
    server._cfg_cache = server._cfg_sig = server._cfg_path = None
    info = server._session_info(None, {"session_key": "k"})

    assert info["generation"] == {"temperature": 0.7, "top_p": None, "frequency_penalty": None,
                                  "presence_penalty": None, "max_tokens": 512}
    assert info["vision_mode"] == "aux_fast"
    from tui_gateway.contracts.common import SessionLiveInfo
    SessionLiveInfo.model_validate(info)

    config_home.write_text(yaml.safe_dump({
        "vision": {"enabled": False},
        "agent": {"image_input_mode": "native"},
    }))
    server._cfg_cache = server._cfg_sig = server._cfg_path = None
    info = server._session_info(None, {"session_key": "k"})
    assert info["vision_mode"] == "off"
    SessionLiveInfo.model_validate(info)
