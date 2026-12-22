"""A launch pick names a provider that only APPEARS to serve the picked model.

Desktop's picker lists the panel's models under a slug whose credential is an API key in an
OAuth slot (``nous`` carrying an sk- token). ``/model`` normalises that pick to the configured
provider that actually declares the model, so the click worked in an existing chat; the launch
route froze the raw slug and the first turn of a NEW chat died with the provider's auth error
until the model was picked again.
"""
import json

import pytest

from gateway.session_policy import build_policy


@pytest.fixture
def config():
    return {
        'model': {
            'provider': 'savant', 'default': 'quasar-v0.2',
            'base_url': 'https://client.subagent.bond/v1', 'api_mode': 'chat_completions',
            'api_key': 'sk-profile-route-key',
        },
        'custom_providers': [
            {
                'name': 'Client.subagent.bond',
                'base_url': 'https://client.subagent.bond/v1',
                'key_env': 'HERMES_CUSTOM_CLIENT_SUBAGENT_BOND_KEY',
                'model': 'pulsar-v0.2',
                'models': {'pulsar-v0.2': {}, 'deepseek-v4.1-flash': {}},
                'models_discovered': True,
            },
        ],
    }


def _frozen(cfg, **params):
    policy = build_policy({'source': 'gui', **params}, json.loads(json.dumps(cfg)), private_secrets={})
    return json.loads(policy.config_json)['model']


def test_a_pick_of_a_provider_that_does_not_declare_the_model_goes_to_the_declaring_one(config, monkeypatch):
    monkeypatch.setattr('hermes_cli.model_switch.list_provider_models', lambda _provider: [])
    model = _frozen(config, model='pulsar-v0.2', provider='nous')
    assert model['provider'] == 'custom:Client.subagent.bond', model


def test_the_declaring_pick_drops_the_replaced_routes_credential_pointers(config, monkeypatch):
    monkeypatch.setattr('hermes_cli.model_switch.list_provider_models', lambda _provider: [])
    model = _frozen(config, model='pulsar-v0.2', provider='nous')
    # The profile route's endpoint, wire protocol and key belong to the provider being replaced.
    for stale in ('base_url', 'api_mode', 'api_key', 'key_env'):
        assert not model.get(stale), (stale, model)


def test_a_pick_of_a_provider_whose_own_catalog_lists_the_model_keeps_the_pick(config, monkeypatch):
    monkeypatch.setattr('hermes_cli.model_switch.list_provider_models', lambda _provider: ['pulsar-v0.2'])
    model = _frozen(config, model='pulsar-v0.2', provider='nous')
    assert model['provider'] == 'nous', model


def test_a_pick_nobody_configured_declares_keeps_the_pick(config, monkeypatch):
    monkeypatch.setattr('hermes_cli.model_switch.list_provider_models', lambda _provider: [])
    model = _frozen(config, model='unlisted-model-x', provider='nous')
    assert model['provider'] == 'nous', model


def test_the_profile_route_stands_when_no_provider_is_picked(config):
    model = _frozen(config)
    assert model['provider'] == 'savant', model
    assert model['base_url'] == 'https://client.subagent.bond/v1', model


def test_a_same_route_pick_keeps_the_profile_routes_endpoint(config):
    model = _frozen(config, model='quasar-v0.2', provider='savant')
    assert model['provider'] == 'savant', model
    assert model['base_url'] == 'https://client.subagent.bond/v1', model


def test_the_switch_path_and_the_launch_path_normalise_the_same_pick(config):
    from hermes_cli.model_switch import normalize_picked_provider
    from hermes_cli.config import get_compatible_custom_providers

    compat = get_compatible_custom_providers(json.loads(json.dumps(config)))
    assert normalize_picked_provider('nous', 'pulsar-v0.2', {}, compat) == 'custom:Client.subagent.bond'
    assert normalize_picked_provider('moa', 'pulsar-v0.2', {}, compat) == 'moa'
    assert normalize_picked_provider('auto', 'pulsar-v0.2', {}, compat) == ''
