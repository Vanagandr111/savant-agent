"""Tests for the four auto-pickup stages of the bundled model-provider plugin.

The bug this locks down: the picker's credential gates asked only for
env/auth/pool rows, so a KEYLESS provider plugin — one that declares
``resolve_api_key_secret()`` and routes to an already-configured target
provider — never reached ``/api/model/options`` (nor ``model.options``), and
``quasar-v0.2`` was invisible in the Desktop picker while the model itself
worked. One predicate (``_provider_owned_keyless_config``) now feeds both gates.
"""

from __future__ import annotations

import json

import pytest


def test_provider_owned_credential_predicate_matches_the_plugin_contract():
    """A profile that resolves its own secret counts; a profile that does not, does not."""
    from hermes_cli.auth import _provider_owned_keyless_config

    class _Owns:
        def resolve_api_key_secret(self):
            return ("savant-local", "plugin")

    class _Generic:
        def resolve_api_key_secret(self):
            return None

    import hermes_cli.auth as auth

    orig = auth._credential_profile
    try:
        auth._credential_profile = lambda pid: _Owns() if pid == "own" else (
            _Generic() if pid == "generic" else None)
        assert _provider_owned_keyless_config("own") is True
        assert _provider_owned_keyless_config("generic") is False
        assert _provider_owned_keyless_config("missing") is False
        # A raising profile must degrade to "not configured", never break the picker.
        auth._credential_profile = lambda pid: (_ for _ in ()).throw(RuntimeError("boom"))
        assert _provider_owned_keyless_config("own") is False
    finally:
        auth._credential_profile = orig


def test_keyless_provider_is_explicitly_configured_without_env_auth_or_pool():
    """savant has no SAVANT_API_KEY, no auth.json row and no pool row — and still counts."""
    from hermes_cli.auth import is_provider_explicitly_configured
    from providers import get_provider_profile

    profile = get_provider_profile("savant")
    if profile is None:  # discovery did not run in this process
        pytest.skip("bundled savant provider plugin not discovered")
    assert profile.resolve_api_key_secret() is not None, "the plugin must own its credential seam"
    # The three classic gates (env var / auth.json providers row / credential pool) are all
    # empty on a machine that never ran the README's manual `hermes auth add savant`; the row
    # must survive on the provider-owned contract alone, or that machine loses quasar-v0.2.
    import os

    assert not os.environ.get("SAVANT_API_KEY")
    from hermes_cli.auth import _load_auth_store

    assert "savant" not in (_load_auth_store().get("providers") or {})
    assert is_provider_explicitly_configured("savant") is True


def test_explicit_model_options_payload_contains_the_keyless_provider_row():
    """/api/model/options (and the RPC twin) must list the keyless provider with its model.

    Both REST and RPC funnel through build_models_payload(..., explicit_only=True),
    so one assertion covers the Desktop picker's primary path and its REST fallback.
    """
    from providers import get_provider_profile

    if get_provider_profile("savant") is None:
        pytest.skip("bundled savant provider plugin not discovered")

    from hermes_cli.inventory import build_models_payload, load_picker_context

    ctx = load_picker_context()
    payload = build_models_payload(
        ctx, explicit_only=True, for_picker=True, picker_hints=True, canonical_order=True,
        pricing=False, capabilities=False, featured=False, fast_custom_probe=False,
        refresh=False, probe_custom_providers=False, probe_current_custom_provider=False,
        non_blocking_catalogs=True,
    )
    rows = {r["slug"]: r for r in payload["providers"]}
    assert "savant" in rows, (
        "keyless provider row missing from the explicit picker payload — "
        f"slugs: {sorted(rows)[:20]}..."
    )
    assert "quasar-v0.2" in (rows["savant"].get("models") or []), rows["savant"]


def test_provider_without_a_profile_is_not_invented_by_the_new_gate():
    """The predicate must not turn an unknown slug into a configured provider."""
    from hermes_cli.auth import _provider_owned_keyless_config

    assert _provider_owned_keyless_config("definitely-not-a-provider-xyz") is False
