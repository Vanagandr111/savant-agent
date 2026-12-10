"""The auto chain must skip the Nous lane instead of dying on it.

Regression: `_resolve_nous_runtime_api` raises `access_token_not_jwt` when
`providers.nous.access_token` holds our billing token instead of a real Nous
inference JWT. The raise escaped `_try_nous`, aborted `_try_discovery_chain`
mid-loop, and every `auto` helper task failed with the user-visible
"Savant agent Portal access token is not a usable inference JWT".
"""

from agent import auxiliary_client as ac


def _raising(**_kwargs):
    raise RuntimeError("access_token_not_jwt")


def test_try_nous_returns_none_when_runtime_raises(monkeypatch):
    monkeypatch.setattr(ac, "_resolve_nous_runtime_api", _raising)
    monkeypatch.setattr(ac, "_read_nous_auth", lambda: {"access_token": "not-a-jwt"})

    assert ac._try_nous() == (None, None)


def test_discovery_chain_survives_a_raising_lane(monkeypatch):
    def chain():
        return [
            ("nous", _raising),
            ("custom", lambda: ("client", "model")),
        ]

    monkeypatch.setattr(ac, "_get_provider_chain", chain)
    monkeypatch.setattr(ac, "_is_provider_unhealthy", lambda *a, **k: False)
    monkeypatch.setattr(ac, "_custom_health_base_url", lambda *a, **k: "")

    client, model, label = ac._try_discovery_chain()

    assert (client, model, label) == ("client", "model", "custom")
