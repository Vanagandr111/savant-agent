"""A configured custom provider's catalog owns the route (no vendor guessing).

Regression: `switch_model('deepseek-v4.1-flash', explicit_provider='nous')` — the picker
groups the panel's models under `nous` (its portal URL points at our panel) — resolved the
built-in provider, found no usable inference JWT, and the gateway answered
`model_resolution_failed` for every switch, while `Client.subagent.bond` declares the exact
model in `custom_providers[].models`.
"""
import pytest

from hermes_cli.model_switch import switch_model

PANEL_HOME_CONFIG = """model:
  default: pulsar-v0.2
  provider: custom
  base_url: https://client.subagent.bond/v1
custom_providers:
  - name: Client.subagent.bond
    base_url: https://client.subagent.bond/v1
    key_env: HERMES_TEST_PANEL_KEY
    models:
      pulsar-v0.2: {}
      deepseek-v4.1-flash: {}
"""


@pytest.fixture(autouse=True)
def panel_home(tmp_path, monkeypatch):
    """Point HERMES_HOME at a home that declares the panel provider.

    The credential resolver reads `custom_providers` from the config FILE, not from
    the list passed to switch_model — without this it answers
    `Unknown provider 'custom:client.subagent.bond'` against the machine's real
    ~/.hermes, which has no such entry.
    """
    home = tmp_path / "hermes-home"
    home.mkdir()
    (home / "config.yaml").write_text(PANEL_HOME_CONFIG, encoding="utf-8")
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setenv("HERMES_TEST_PANEL_KEY", "sk-test")

CUSTOM = [{
    "name": "Client.subagent.bond",
    "base_url": "https://client.subagent.bond/v1",
    "key_env": "HERMES_TEST_PANEL_KEY",  # the panel entry's credential shape
    "models": {"pulsar-v0.2": {}, "deepseek-v4.1-flash": {}},
}]


def _sw(raw_input, explicit_provider="", custom=None, user=None):
    return switch_model(
        raw_input=raw_input,
        current_provider="custom",
        current_model="pulsar-v0.2",
        current_base_url="https://client.subagent.bond/v1",
        current_api_key="",
        explicit_provider=explicit_provider,
        is_global=False,
        user_providers=user,
        custom_providers=CUSTOM if custom is None else custom,
    )


def test_vendor_shaped_model_routes_to_declaring_custom_provider():
    r = _sw("deepseek-v4.1-flash")
    assert r.success is True, r.error_message
    assert r.target_provider == "custom:Client.subagent.bond"


def test_explicit_custom_resolves_to_declaring_provider_not_first_entry():
    r = _sw("deepseek-v4.1-flash", explicit_provider="custom")
    assert r.success is True, r.error_message
    # PATH A normalizes the id via overlay_profile_id (lowercase); PATH B keeps the
    # config's spelling — same provider either way.
    assert r.target_provider.lower() == "custom:client.subagent.bond"


def test_picker_bogus_nous_slug_is_redirected_to_declaring_provider():
    # The panel's models sit under `nous` in the picker catalog, but nous has no usable
    # inference JWT — without normalization this fails with model_resolution_failed.
    r = _sw("deepseek-v4.1-flash", explicit_provider="nous")
    assert r.success is True, r.error_message
    assert r.target_provider.lower() == "custom:client.subagent.bond"


def test_pulsar_still_routes_to_declaring_provider():
    r = _sw("pulsar-v0.2")
    assert r.success is True, r.error_message
    assert r.target_provider == "custom:Client.subagent.bond"


def test_unknown_vendor_shaped_model_keeps_old_detect_behavior():
    # Not declared anywhere configured: the legacy ladder (vendor detect) must stay intact.
    r = _sw("deepseek-some-unknown-model-xyz")
    assert r.target_provider != "custom:Client.subagent.bond"


def test_no_custom_catalog_leaves_explicit_choice_untouched():
    r = _sw("deepseek-v4.1-flash", explicit_provider="nous", custom=[])
    assert r.target_provider == "nous"
