"""Eyes master switch (``vision.enabled``) and native-mode routing gates."""

import asyncio
import json

from agent.image_routing import build_native_content_parts, decide_image_input_mode
from hermes_cli.vision_config import (
    normalize_vision_mode,
    resolve_vision_mode,
    vision_enabled,
    vision_mode_updates,
)


def test_mode_off_toggles_master_switch_and_keeps_last_route():
    assert vision_mode_updates("off") == {"vision.enabled": False}
    assert vision_mode_updates("native") == {
        "vision.enabled": True,
        "agent.image_input_mode": "native",
    }
    assert vision_mode_updates("aux_fast") == {
        "vision.enabled": True,
        "agent.image_input_mode": "text",
        "auxiliary.vision.prompt_mode": "fast",
    }
    assert normalize_vision_mode(" OFF ") == "off"


def test_master_switch_defaults_on_and_overrides_route_resolution():
    assert vision_enabled({}) is True
    assert vision_enabled({"vision": {"enabled": "off"}}) is False
    assert vision_enabled({"vision": {"enabled": 0}}) is False
    off_cfg = {"vision": {"enabled": False}, "agent": {"image_input_mode": "native"}}
    assert resolve_vision_mode(off_cfg) == "off"
    assert decide_image_input_mode("openai", "gpt-6", off_cfg) == "off"


def test_build_native_content_parts_drops_images_when_eyes_off(monkeypatch):
    import hermes_cli.config as config_mod

    monkeypatch.setattr(config_mod, "load_config_readonly", lambda: {"vision": {"enabled": False}})
    parts, skipped = build_native_content_parts("look", ["C:/missing.png"], ["https://x/a.png"])
    assert parts == [{"type": "text", "text": "look"}]
    assert skipped == []


def test_vision_tools_refuse_when_eyes_off(monkeypatch):
    import hermes_cli.config as config_mod
    import tools.vision_tools as vt

    monkeypatch.setattr(config_mod, "load_config_readonly", lambda: {"vision": {"enabled": False}})
    assert vt._vision_viewing_enabled() is False
    assert vt._native_tool_result_images("openai", "gpt-6", {}) is False
    assert vt._should_use_native_vision_fast_path() is False
    assert vt.check_vision_requirements() is False
    assert vt.check_video_requirements() is False

    for coro in (
        vt.vision_analyze_tool("https://example.com/a.png", "what?"),
        vt.video_analyze_tool("https://example.com/a.mp4", "what?"),
    ):
        result = json.loads(asyncio.run(coro))
        assert result["success"] is False
        assert result["analysis"] == "Image viewing is disabled."


def test_vision_availability_is_not_ttl_cached_and_busts_cached_agent():
    import tools.registry as registry
    import tools.vision_tools as vt
    from gateway.run import GatewayRunner

    assert vt.check_vision_requirements in registry._NO_CACHE_CHECK_FNS
    assert vt.check_video_requirements in registry._NO_CACHE_CHECK_FNS
    assert ("vision", "enabled") in GatewayRunner._CACHE_BUSTING_CONFIG_KEYS
