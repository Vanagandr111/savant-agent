"""``model.options`` capability rows carry a boolean ``supports_vision``."""

from types import SimpleNamespace

import hermes_cli.inventory as inv
from hermes_cli import models_reasoning_caps


def test_catalog_supports_vision_is_propagated(monkeypatch):
    monkeypatch.setattr(models_reasoning_caps, "warm_nous_reasoning_caps_async", lambda: None)
    monkeypatch.setattr(
        models_reasoning_caps, "nous_model_reasoning_capabilities",
        lambda model, **kw: {"supports_reasoning": True, "supports_vision": True}
        if model == "vision-model" else {"supports_reasoning": True, "supports_vision": False},
    )
    rows = [{"slug": "nous", "models": ["vision-model", "text-model"]}]
    inv._apply_capabilities(rows)

    caps = rows[0]["capabilities"]
    assert caps["vision-model"]["supports_vision"] is True
    assert caps["text-model"]["supports_vision"] is False


def test_models_dev_supports_vision_is_used_when_catalog_has_no_detail(monkeypatch):
    import agent.models_dev as models_dev

    monkeypatch.setattr(
        models_dev, "get_model_capabilities",
        lambda provider, model, **kw: SimpleNamespace(supports_reasoning=True, supports_vision=True)
        if model == "vision-model" else None,
    )
    rows = [{"slug": "custom", "models": ["vision-model", "unknown-model"]}]
    inv._apply_capabilities(rows)

    caps = rows[0]["capabilities"]
    assert caps["vision-model"]["supports_vision"] is True
    assert caps["unknown-model"]["supports_vision"] is None


def test_model_overrides_supports_vision_wins_for_custom_and_unknown_stays_null(monkeypatch):
    import agent.models_dev as models_dev

    calls = []

    def fake_caps(provider, model, **kw):
        calls.append((provider, model))
        return None

    monkeypatch.setattr(models_dev, "get_model_capabilities", fake_caps)
    rows = [{"slug": "custom", "models": ["pulsar-v0.2", "mystery-model"]}]
    inv._apply_capabilities(
        rows,
        metadata_config={"model_overrides": {"custom": {"pulsar-v0.2": {"supports_vision": True}}}},
    )

    caps = rows[0]["capabilities"]
    assert caps["pulsar-v0.2"]["supports_vision"] is True
    assert caps["mystery-model"]["supports_vision"] is None


def test_model_overrides_vision_beats_aggregator_detail(monkeypatch):
    import agent.models_dev as models_dev

    monkeypatch.setattr(models_dev, "get_model_capabilities", lambda *a, **kw: None)
    monkeypatch.setattr(
        inv,
        "_reasoning_catalog_reader",
        lambda slug: (lambda model: {"supports_reasoning": True, "supports_vision": False}),
    )
    rows = [{"slug": "nous", "models": ["pulsar-v0.2"]}]
    inv._apply_capabilities(
        rows,
        metadata_config={"model_overrides": {"nous": {"pulsar-v0.2": {"supports_vision": True}}}},
    )

    assert rows[0]["capabilities"]["pulsar-v0.2"]["supports_vision"] is True


def test_build_model_options_payload_exposes_supports_vision(monkeypatch):
    def fake_build(ctx, **kw):
        assert kw["capabilities"] is True
        return {"providers": [{"slug": "p", "models": ["m"],
                               "capabilities": {"m": {"fast": False, "reasoning": True,
                                                      "supports_vision": True}}}]}

    monkeypatch.setattr(inv, "build_models_payload", fake_build)
    monkeypatch.setattr(inv, "_apply_limits", lambda rows: None)
    monkeypatch.setattr(inv, "_apply_usage", lambda rows: None)
    monkeypatch.setattr(inv, "_prewarm_pricing_async", lambda *a, **k: None)
    ctx = SimpleNamespace(current_provider="", current_base_url="")
    payload = inv.build_model_options_payload(ctx)
    assert payload["providers"][0]["capabilities"]["m"]["supports_vision"] is True
