"""A 401 on the Savant inference gateway is a route fact, not a provider-name fact.

The gateway behind ``provider: nous`` is also reached as a named ``custom`` provider
(``model.provider: custom`` + ``https://client.subagent.bond/v1``) carrying a panel-issued
static key. Gating the "one forced refresh, then back off on a still-valid key" policy on
``agent.provider == "nous"`` left that deployment with no recovery at all:

* ``try_refresh_matching`` on an ``auth_type: api_key`` row has no grant to redeem, so it only
  benched the sole row (401 → ``EXHAUSTED_TTL_401_SECONDS`` = 5 min) and returned None;
* ``rotate_and_swap`` then found no second entry, the reason stayed ``auth``/not-retryable, and
  the turn ended on the "your API key is invalid or was revoked" card for a transient refusal.

Pinned here: the Savant ROUTE (by host) backs off and retries with the key in hand, never benches
it, and adopts a re-issued key (``.env`` edit) without waiting; a non-Savant custom route keeps
the old fail-fast behaviour.
"""

from __future__ import annotations

import json

import pytest

from agent import credential_auth_recovery as car


BASE = "https://client.subagent.bond/v1"


def _custom_pool(tmp_path, monkeypatch, entries: list[dict], *, host: str = "client.subagent.bond"):
    """A ``custom:<host>`` pool seeded the way production seeds it: ``model.api_key`` on a custom route."""
    hermes_home = tmp_path / "hermes"
    hermes_home.mkdir(parents=True, exist_ok=True)
    base = f"https://{host}/v1"
    (hermes_home / "config.yaml").write_text(
        "model:\n"
        "  default: pulsar-v0.2\n"
        "  provider: custom\n"
        f"  base_url: {base}\n"
        "  api_mode: chat_completions\n"
        f"  api_key: {entries[0]['access_token']}\n"
        "custom_providers:\n"
        f"  - name: {host}\n"
        f"    base_url: {base}\n"
    )
    monkeypatch.setenv("HERMES_HOME", str(hermes_home))
    from agent.credential_pool import load_pool
    return load_pool(f"custom:{host}")



def _api_key_row(key: str) -> dict:
    return {
        "id": "cust-1", "label": "model_config", "auth_type": "api_key", "priority": 0,
        "source": "model_config", "base_url": BASE, "access_token": key,
    }


class _Agent:
    provider = "custom"
    api_mode = "chat_completions"
    log_prefix = ""
    model = "pulsar-v0.2"
    _interrupt_requested = False

    def __init__(self, api_key: str, *, base_url: str = BASE, env_edit: str | None = None) -> None:
        self.api_key = api_key
        self.base_url = base_url
        self.swapped: list[str] = []
        self._env_edit = env_edit

    def _is_entitlement_failure(self, *_a) -> bool:
        return False

    def _try_refresh_env_client_credentials(self) -> bool:
        if self._env_edit is None:
            return False
        self.api_key = self._env_edit
        return True

    def _swap_credential(self, entry) -> bool:
        self.api_key = entry.runtime_api_key
        self.swapped.append(entry.runtime_api_key)
        return True

    def _vprint(self, *_a, **_k) -> None:
        pass

    def _touch_activity(self, *_a) -> None:
        pass


@pytest.fixture
def fast_backoff(monkeypatch):
    monkeypatch.setattr(car, "TRANSIENT_AUTH_BACKOFF_S", (0.01, 0.02, 0.03))


def _on_401(agent, pool, entry, *, calls=None):
    def _rotate(*_a, **_k):
        if calls is not None:
            calls.append("rotate")
        return False

    return car.recover_auth_failure(
        agent, pool, status_code=401, has_retried_429=False,
        error_context={"message": "authentication required"}, api_key_hint=agent.api_key,
        credential_id=entry.id, rotate_and_swap=_rotate)


def test_route_detection_follows_the_host_not_the_provider_name():
    assert car._is_savant_inference_route(_Agent("sk-x")) is True
    assert car._is_savant_inference_route(_Agent("sk-x", base_url="https://api.example.com/v1")) is False

    nous = _Agent("sk-x")
    nous.provider = "nous"
    assert car._is_savant_inference_route(nous) is True
    # A lookalike host must not be taken for the gateway.
    spoof = _Agent("sk-x", base_url="https://client.subagent.bond.evil.test/v1")
    assert car._is_savant_inference_route(spoof) is False


def test_static_key_401_on_the_custom_savant_route_backs_off_without_benching(
    tmp_path, monkeypatch, fast_backoff,
):
    pool = _custom_pool(tmp_path, monkeypatch, [_api_key_row("sk-panel-issued")])
    (entry,) = pool.entries()
    agent = _Agent(entry.runtime_api_key)
    calls: list[str] = []

    recovered, _ = _on_401(agent, pool, entry, calls=calls)
    assert recovered is True, "a transient Savant 401 must retry, not surface the auth card"
    assert "rotate" not in calls, "the sole panel-issued key must not be benched/rotated"
    assert pool.entries()[0].last_status is None, "the still-valid key was benched"

    # The ladder is bounded: a key that really is dead stops after the three waits.
    outcomes = [_on_401(agent, pool, entry, calls=calls)[0] for _ in range(3)]
    assert outcomes == [True, True, False], outcomes
    assert "rotate" not in calls
    assert pool.entries()[0].last_status is None


def test_context_owned_pool_bench_is_not_used_for_the_savant_route(tmp_path, monkeypatch, fast_backoff):
    """Even a caller that would bench gets the backoff path: the route decides, not the callback."""
    pool = _custom_pool(tmp_path, monkeypatch, [_api_key_row("sk-panel-issued")])
    (entry,) = pool.entries()
    agent = _Agent(entry.runtime_api_key)

    recovered, _ = car.recover_auth_failure(
        agent, pool, status_code=401, has_retried_429=False,
        error_context={"message": "authentication required"}, api_key_hint=agent.api_key,
        credential_id=None, rotate_and_swap=lambda *_a, **_k: True,
    )
    assert recovered is True
    assert pool.entries()[0].last_status is None


def test_reissued_key_is_adopted_and_retried_at_once(tmp_path, monkeypatch, fast_backoff):
    """A Portal/settings write to .env is the key re-issue: no wait, no card, no user action."""
    pool = _custom_pool(tmp_path, monkeypatch, [_api_key_row("sk-old")])
    (entry,) = pool.entries()
    agent = _Agent("sk-old", env_edit="sk-reissued")
    waits: list[float] = []
    monkeypatch.setattr(car, "_interruptible_wait", lambda a, s: waits.append(s) or True)

    recovered, _ = _on_401(agent, pool, entry)
    assert recovered is True
    assert agent.api_key == "sk-reissued"
    assert waits == [], "a re-issued key must be sent immediately, not waited out"


def test_non_savant_custom_route_keeps_fail_fast_rotation(tmp_path, monkeypatch, fast_backoff):
    """Regression guard: an ordinary OpenAI-compatible endpoint is not the Savant gateway."""
    pool = _custom_pool(tmp_path, monkeypatch, [_api_key_row("sk-other")], host="api.example.com")
    (entry,) = pool.entries()
    agent = _Agent(entry.runtime_api_key, base_url="https://api.example.com/v1")
    calls: list[str] = []

    recovered, _ = _on_401(agent, pool, entry, calls=calls)
    assert recovered is False
    assert calls == ["rotate"], "a non-Savant 401 still rotates/benches through the pool"
    assert pool.entries()[0].last_status == "exhausted"
