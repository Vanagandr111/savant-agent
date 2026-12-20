"""Dynamic ``generation`` overrides: merge order, live read, and transport compatibility."""

from types import SimpleNamespace

import pytest

from agent import fast_mode
from agent.request_compat import RequestCompat
from agent.transports import get_transport


def _agent(**kw):
    base = dict(
        service_tier=None,
        model="gpt-4o",
        provider="openai",
        base_url="https://proxy.example.com/v1",
        api_mode="chat_completions",
        request_overrides={},
    )
    base.update(kw)
    return SimpleNamespace(**base)


@pytest.fixture(autouse=True)
def _isolate_config(monkeypatch):
    """Every test controls load_config_readonly explicitly (never the machine's config.yaml)."""
    import hermes_cli.config as config_mod
    monkeypatch.setattr(config_mod, "load_config_readonly", lambda: {})


def test_effective_overrides_layer_base_generation_and_turn(monkeypatch):
    import hermes_cli.config as config_mod
    monkeypatch.setattr(config_mod, "load_config_readonly", lambda: {
        "generation": {"temperature": 0.7, "top_p": None, "max_tokens": 256}
    })
    agent = _agent(
        # agent.request_overrides already has this turn's layer merged over the provider base.
        request_overrides={"temperature": 0.1, "top_p": 0.5, "extra_body": {"provider": {"order": ["a"]}},
                           "top_p_turn_marker": "x"},
        _gateway_turn_request_overrides={"top_p": 0.9},
    )
    out = fast_mode.effective_request_overrides(agent)
    assert out["temperature"] == 0.7          # config generation beats provider base
    assert out["max_tokens"] == 256
    assert out["top_p"] == 0.9                # per-turn override beats config generation
    assert out["extra_body"] == {"provider": {"order": ["a"]}}
    assert "top_p_turn_marker" in out
    assert all(value is not None for value in out.values())
    # The live agent's dict is never mutated by the dynamic layer.
    assert agent.request_overrides["temperature"] == 0.1


def test_none_generation_fields_never_enter_the_request(monkeypatch):
    import hermes_cli.config as config_mod
    monkeypatch.setattr(config_mod, "load_config_readonly", lambda: {
        "generation": {"temperature": None, "top_p": None, "frequency_penalty": 0.0,
                       "presence_penalty": None, "max_tokens": None}
    })
    # 0.0 is a real value (not None) and must be sent; None fields stay absent.
    assert fast_mode.effective_request_overrides(_agent()) == {"frequency_penalty": 0.0}


def test_generation_change_applies_on_the_next_call_without_rebuilding(monkeypatch):
    import hermes_cli.config as config_mod
    live_cfg = {"generation": {"temperature": 0.4}}
    monkeypatch.setattr(config_mod, "load_config_readonly", lambda: live_cfg)
    agent = _agent()
    assert fast_mode.effective_request_overrides(agent)["temperature"] == 0.4

    live_cfg["generation"] = {"temperature": 1.1, "presence_penalty": 0.3}
    out = fast_mode.effective_request_overrides(agent)
    assert out == {"temperature": 1.1, "presence_penalty": 0.3}
    assert agent.request_overrides == {}


def test_config_generation_sits_between_base_and_fast_layer(monkeypatch):
    import hermes_cli.config as config_mod
    from hermes_cli.models import resolve_fast_mode_overrides
    monkeypatch.setattr(config_mod, "load_config_readonly", lambda: {"generation": {"temperature": 0.6}})
    agent = _agent(service_tier="auto", fast_auto_seconds=60, model="gpt-5.4",
                   base_url="https://api.openai.com/v1")
    fast_mode.begin_turn(agent, conversation_history=[])
    out = fast_mode.effective_request_overrides(agent)
    assert out["temperature"] == 0.6
    assert out["service_tier"] == "priority"  # fast window still layers on top


def test_chat_completions_max_tokens_uses_compat_hook_and_profile_temperature_guard():
    from agent.transports.chat_completions import _prepare_request_overrides
    from providers.base import OMIT_TEMPERATURE

    transport = get_transport("chat_completions")
    kw = transport.build_kwargs(
        model="gpt-4o",
        messages=[{"role": "user", "content": "Hi"}],
        tools=[],
        request_overrides={"temperature": 0.6, "top_p": 0.8, "max_tokens": 256,
                           "frequency_penalty": 0.2, "presence_penalty": 0.1},
        max_tokens_param_fn=lambda value: {"max_completion_tokens": value},
    )
    assert kw["max_completion_tokens"] == 256
    assert "max_tokens" not in kw
    assert kw["temperature"] == 0.6 and kw["top_p"] == 0.8
    assert kw["frequency_penalty"] == 0.2 and kw["presence_penalty"] == 0.1

    compat = RequestCompat(None, "system", False, frozenset())
    params = {"request_overrides": {"temperature": 0.4, "top_p": 0.9}}
    omit = _prepare_request_overrides(params, SimpleNamespace(fixed_temperature=OMIT_TEMPERATURE), compat)
    assert "temperature" not in omit["request_overrides"] and omit["request_overrides"]["top_p"] == 0.9
    fixed = _prepare_request_overrides(params, SimpleNamespace(fixed_temperature=1.0), compat)
    assert "temperature" not in fixed["request_overrides"]


def test_anthropic_build_kwargs_accepts_only_supported_generation_fields(monkeypatch):
    from agent.anthropic_adapter import build_anthropic_kwargs
    from agent import chat_completion_helpers

    kw = build_anthropic_kwargs(
        model="claude-sonnet-4-5",
        messages=[{"role": "user", "content": "Hi"}],
        tools=None,
        max_tokens=512,
        reasoning_config=None,
        temperature=0.4,
        top_p=0.9,
    )
    assert kw["max_tokens"] == 512 and kw["temperature"] == 0.4 and kw["top_p"] == 0.9

    captured = {}

    def fake_build(**kwargs):
        captured.update(kwargs)
        return {"model": kwargs["model"], "max_tokens": kwargs["max_tokens"]}

    agent = SimpleNamespace(
        model="claude-sonnet-4-5", provider="anthropic", session_id="s1", max_tokens=1024,
        context_compressor=None, _anthropic_base_url=None, _is_anthropic_oauth=False,
        _oauth_1m_beta_disabled=False,
        _anthropic_preserve_dots=lambda: False,
        _prepare_anthropic_messages_for_api=lambda m: m,
        _get_transport=lambda: SimpleNamespace(build_kwargs=fake_build),
    )
    out = chat_completion_helpers._build_anthropic_kwargs(
        agent, [], [], None,
        {"temperature": 0.5, "top_p": 0.7, "max_tokens": 321,
         "frequency_penalty": 0.6, "presence_penalty": 0.4},
    )
    assert captured["temperature"] == 0.5 and captured["top_p"] == 0.7 and captured["max_tokens"] == 321
    assert set(out) <= {"model", "max_tokens", "temperature", "top_p"}
    assert "frequency_penalty" not in out and "presence_penalty" not in out


def test_codex_responses_filters_unsupported_generation_fields():
    transport = get_transport("codex_responses")
    kw = transport.build_kwargs(
        model="gpt-5.4",
        messages=[{"role": "user", "content": "Hi"}],
        tools=[],
        base_url="https://responses.example.com/v1",
        request_overrides={
            "temperature": 0.4,
            "top_p": 0.9,
            "frequency_penalty": 0.5,
            "presence_penalty": 0.3,
            "max_tokens": 321,
            "extra_body": {"keep": True},
        },
    )
    assert kw["temperature"] == 0.4 and kw["top_p"] == 0.9
    assert kw["extra_body"] == {"keep": True}
    for key in ("frequency_penalty", "presence_penalty", "max_tokens"):
        assert key not in kw
    assert "max_output_tokens" not in kw
