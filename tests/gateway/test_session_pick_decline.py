"""The viewer's decline clears a pending guarded-model ask, and a stale target never re-asks.

The loop these tests pin down: the desktop's "keep the current model" used to be client-only, so
``reask_on_attach`` re-armed the same ``confirmation_required`` ask on every open of that chat —
the dialog that followed the user across chat switches.
"""
import asyncio

import pytest

from gateway import session_deferred_pick
from gateway.session_contract import SessionRef
from gateway.session_deferred_pick import apply_deferred_pick, decline_pick, reask_on_attach
from persistence.authority.runtime import StoredDeferredPick
from persistence.core.errors import AuthorityRefusal
from tui_gateway.contracts.canonical import SessionPickDeclineParams, SessionPickDeclineResult


class _Runtime:
    """Only the slot API these functions touch, keeping the compare-token contract."""

    def __init__(self, slot):
        self.slot, self.forgot = slot, []

    def deferred_pick(self, session_id):
        return self.slot

    def forget_deferred_pick(self, session_id, *, stored):
        assert self.slot is not None and self.slot.stored == stored, 'compare-token mismatch'
        self.forgot.append(session_id)
        self.slot = None

    def mark_deferred_pick_asked(self, session_id, *, stored, confirm):
        assert self.slot is not None and self.slot.stored == stored, 'compare-token mismatch'
        self.slot = StoredDeferredPick(pick={**self.slot.pick, 'awaiting_confirm': confirm}, stored=stored)


class _Row:
    def __init__(self, model):
        self.model = model
        self.model_config = {}


class _Sessions:
    def __init__(self, row):
        self.row = row

    def get(self, session_id):
        return self.row


class _Store:
    def __init__(self, slot, model):
        self.runtime, self.sessions = _Runtime(slot), _Sessions(_Row(model))


class _Stream:
    def __init__(self):
        self.published = []

    def publish(self, session_id, payload, *, event_type=None):
        self.published.append((session_id, payload, event_type))


def _world(monkeypatch, *, target='quasar-v0.2', confirm='tok-1', model='quasar-v0.2', asked=True):
    slot = StoredDeferredPick(
        pick={'application_id': 'deferred-pick:req-1', 'payload': {'model': target},
              'principal_id': 'viewer-1', 'request_id': 'req-1',
              **({'awaiting_confirm': confirm} if asked else {})},
        stored='raw-slot-1')
    store = _Store(slot, model)
    monkeypatch.setattr('gateway.session_persistence.authority_persistence', lambda authority: store)
    authority = type('Authority', (), {'_schedule_calls': []})()
    authority._schedule = authority._schedule_calls.append
    live = type('Live', (), {'reask_pick': False, 'event_stream': _Stream()})()
    ref = SessionRef('profile', 'local-decline-test')
    return store, authority, live, ref


@pytest.mark.asyncio
async def test_decline_clears_the_asked_slot_and_the_next_attach_never_reasks(monkeypatch):
    store, authority, live, ref = _world(monkeypatch, asked=True)

    result = await decline_pick(authority, ref, {'session_id': ref.session_id, 'confirm': 'tok-1'})

    assert result == {'session_id': ref.session_id, 'status': 'declined'}
    assert store.runtime.forgot == [ref.session_id]
    assert store.runtime.slot is None

    # The attach that used to re-arm the same question finds nothing to ask.
    live.reask_pick = False
    await reask_on_attach(authority, ref, live)
    assert live.reask_pick is False
    assert authority._schedule_calls == []


@pytest.mark.asyncio
async def test_a_decline_for_a_superseded_ask_is_stale_and_clears_nothing(monkeypatch):
    store, authority, live, ref = _world(monkeypatch, confirm='tok-2')

    result = await decline_pick(authority, ref, {'session_id': ref.session_id, 'confirm': 'tok-1'})

    assert result == {'session_id': ref.session_id, 'status': 'stale'}
    assert store.runtime.forgot == []
    assert store.runtime.slot is not None
    # The newer ask is still the one pending: re-attach still arms it.
    await reask_on_attach(authority, ref, live)
    assert live.reask_pick is True


@pytest.mark.asyncio
async def test_decline_without_a_slot_reports_absent(monkeypatch):
    store, authority, _live, ref = _world(monkeypatch)
    store.runtime.slot = None

    result = await decline_pick(authority, ref, {'session_id': ref.session_id, 'confirm': 'tok-1'})

    assert result == {'session_id': ref.session_id, 'status': 'absent'}
    assert store.runtime.forgot == []


def test_decline_refuses_a_missing_or_blank_token():
    async def call(params):
        return await decline_pick(object(), SessionRef('profile', 's'), params)

    for params in ({'session_id': 's'}, {'session_id': 's', 'confirm': '   '}):
        with pytest.raises(AuthorityRefusal) as excinfo:
            asyncio.run(call(params))
        assert excinfo.value.reason == 'invalid_params'


def test_the_decline_contract_round_trips():
    params = SessionPickDeclineParams.model_validate({'confirm': 'tok', 'session_id': 's'})
    assert (params.session_id, params.confirm) == ('s', 'tok')
    assert SessionPickDeclineResult.model_validate({'session_id': 's', 'status': 'declined'}).status == 'declined'
    with pytest.raises(Exception):
        SessionPickDeclineResult.model_validate({'session_id': 's', 'status': 'whatever'})


@pytest.mark.asyncio
async def test_a_slot_targeting_the_current_model_clears_itself_instead_of_asking(monkeypatch):
    """A stale ask whose target IS the session's model is a question with no answer to give:
    re-attach must clear it, not re-ask it (the quasar dialog that never went away)."""
    store, authority, live, ref = _world(monkeypatch, target='quasar-v0.2', model='quasar-v0.2', asked=True)
    live.reask_pick = True  # what reask_on_attach arms on the next open of that chat

    committed = []

    async def _no_commit(a, r, entry, operation):
        committed.append(entry)

    monkeypatch.setattr(session_deferred_pick, '_commit', _no_commit)

    await apply_deferred_pick(authority, ref, live)

    assert committed == [], 'the stale slot was committed instead of cleared'
    assert store.runtime.forgot == [ref.session_id]
    assert store.runtime.slot is None
    assert live.event_stream.published == [], 'no ask for a target the session already runs'
    assert live.reask_pick is False


@pytest.mark.asyncio
async def test_a_slot_targeting_another_model_keeps_its_ask(monkeypatch):
    store, authority, live, ref = _world(monkeypatch, target='quasar-v0.2', model='mimo-v2.6-flash', asked=True)
    live.reask_pick = True

    committed = []

    async def _commit(a, r, entry, operation):
        committed.append(entry)
        return {'confirm': 'fresh-token', 'status': 'confirmation_required',
                'guards': ['context_cache'], 'target_model': 'quasar-v0.2'}

    monkeypatch.setattr(session_deferred_pick, '_commit', _commit)

    await apply_deferred_pick(authority, ref, live)

    assert committed, 'a real target must still be committed (and guarded)'
    # The ask was published for the viewer, and the slot stays pending under the fresh token.
    assert [payload.get('confirm') for _sid, payload, _kind in live.event_stream.published] == ['fresh-token']
    assert store.runtime.slot is not None
    assert store.runtime.slot.pick['awaiting_confirm'] == 'fresh-token'
