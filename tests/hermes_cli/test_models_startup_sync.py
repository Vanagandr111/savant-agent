"""Startup model-catalog sync: conditional revalidation of ``provider_models_cache.json`` rows.

The desktop restarts its gateway on every app start, and a restart used to serve whatever the
one-hour disk TTL held — a provider that had just gained or lost models stayed invisible until
the TTL expired (the "models appeared 20 minutes later" report). These pin the contract added for
that: the catalog probe sends ``If-None-Match`` and understands ``304``, an unchanged row only
restarts its TTL, a changed row reloads through the canonical merge path and stores the new ETag,
and endpoints without ETag support stop being probed.
"""

from __future__ import annotations

import time
import urllib.error
from unittest.mock import patch


def _entry(models=("m1", "m2"), age_seconds=7200, fp="fp", **extra):
    return {"fp": fp, "at": time.time() - age_seconds, "models": list(models), **extra}


class _FakeResponse:
    def __init__(self, body: bytes, *, status: int = 200, headers=None):
        self._body = body
        self.status = status
        self.headers = dict(headers or {})

    def read(self) -> bytes:
        return self._body

    def getcode(self) -> int:
        return self.status

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class TestConditionalCatalogProbe:
    def test_sends_if_none_match_and_takes_304_as_unchanged(self):
        """A conditional probe must send the stored ETag and read a 304 as success (urlopen's
        error processor turns 304 into HTTPError, which the plain probe would treat as failure)."""
        import hermes_cli.models as mod

        seen = {}

        def opener(req, *, timeout, **kwargs):
            seen["if_none_match"] = req.get_header("If-none-match")
            raise urllib.error.HTTPError(req.full_url, 304, "Not Modified", {"ETag": 'W/"v1"'}, None)

        with patch.object(mod, "_urlopen_model_catalog_request", side_effect=opener):
            res = mod.probe_api_models("sk-x", "https://gw.example.com/v1", if_none_match='W/"v1"')

        assert seen["if_none_match"] == 'W/"v1"'
        assert res["not_modified"] is True
        assert res["etag"] == 'W/"v1"'
        assert res["models"] is None

    def test_200_returns_body_and_etag(self):
        """An answered conditional probe carries both the catalog and the fresh ETag, so the caller
        can store the new validator for the next sync."""
        import hermes_cli.models as mod

        def opener(req, *, timeout, **kwargs):
            assert req.get_header("If-none-match") == 'W/"v1"'
            return _FakeResponse(b'{"data": [{"id": "m1"}]}', headers={"ETag": 'W/"v2"'})

        with patch.object(mod, "_urlopen_model_catalog_request", side_effect=opener):
            res = mod.probe_api_models("sk-x", "https://gw.example.com/v1", if_none_match='W/"v1"')

        assert res["models"] == ["m1"]
        assert res["etag"] == 'W/"v2"'
        assert not res.get("not_modified")


class TestRevalidateProviderModelsRow:
    def _revalidate(self, mod, entry, *, probe_result, live_models):
        """Run one row through the revalidator with the network seams stubbed; returns
        ``(probe_mock, live_mock, stored_row)``."""
        with patch.object(mod, "_credential_fingerprint", return_value=entry.get("fp", "fp")), \
             patch.object(mod, "_api_key_credentials", return_value=("sk-x", "https://gw.example.com/v1")), \
             patch.object(mod, "probe_api_models", return_value=probe_result) as probe, \
             patch.object(mod, "provider_model_ids", return_value=live_models) as live, \
             patch.object(mod, "_store_cache_entry") as store:
            mod._revalidate_provider_models_row("nous", entry)
        stored = store.call_args.args[1] if store.call_args else None
        return probe, live, stored

    def test_unchanged_catalog_only_restarts_the_ttl(self):
        """304 = the cheap path: no refetch, no model churn, just a fresh `at` so the next picker
        open is served as fresh instead of falling into the stale window."""
        import hermes_cli.models as mod

        entry = _entry(etag='W/"v1"')
        old_at = entry["at"]
        probe, live, stored = self._revalidate(
            mod, entry, probe_result={"not_modified": True, "etag": 'W/"v1"'}, live_models=["m1", "m2"])

        probe.assert_called_once()
        assert probe.call_args.kwargs.get("if_none_match") == 'W/"v1"'
        live.assert_not_called()
        assert stored["models"] == ["m1", "m2"]
        assert stored["at"] > old_at
        assert stored["etag"] == 'W/"v1"'

    def test_changed_catalog_reloads_through_the_merge_path_and_stores_new_etag(self):
        """200 with a new validator = the catalog moved: re-fetch through provider_model_ids so
        curated/account-gated rows merge exactly as a picker open would, then keep the new ETag."""
        import hermes_cli.models as mod

        entry = _entry(etag='W/"v1"')
        probe, live, stored = self._revalidate(
            mod, entry, probe_result={"models": ["m2", "m3"], "etag": 'W/"v2"'},
            live_models=["m2", "m3", "m4"])

        probe.assert_called_once()
        live.assert_called_once_with("nous", force_refresh=True)
        assert stored["models"] == ["m2", "m3", "m4"]
        assert stored["etag"] == 'W/"v2"'
        assert stored["at"] > entry["at"]

    def test_endpoint_without_etag_is_probed_once_then_flagged(self):
        """No ETag in the answer → one plain probe learns nothing useful, so the row is flagged
        and later syncs skip the probe and pay a single normal refresh."""
        import hermes_cli.models as mod

        entry = _entry()
        probe, live, stored = self._revalidate(
            mod, entry, probe_result={"models": ["m1", "m2"]}, live_models=["m1", "m2", "m3"])

        probe.assert_called_once()
        live.assert_called_once()
        assert stored["no_etag"] is True
        assert "etag" not in stored

        # Flagged row: no probe, straight to the canonical refresh. Age it first — a row written
        # seconds ago is skipped by the restart-loop guard on purpose.
        aged = {**stored, "at": time.time() - 7200}
        probe2, live2, stored2 = self._revalidate(
            mod, aged, probe_result={"models": ["m1", "m2"]}, live_models=["m1", "m2", "m3"])

        probe2.assert_not_called()
        live2.assert_called_once()
        assert stored2["no_etag"] is True

    def test_failed_probe_keeps_the_stored_validator(self):
        """A transient probe failure (models None, no ETag) must not clear a working ETag: the next
        sync still gets the cheap 304 path."""
        import hermes_cli.models as mod

        entry = _entry(etag='W/"v1"')
        probe, live, stored = self._revalidate(
            mod, entry, probe_result={"models": None, "etag": ""}, live_models=["m1", "m2"])

        live.assert_called_once()
        assert stored["etag"] == 'W/"v1"'
        assert "no_etag" not in stored

    def test_fresh_row_is_left_alone(self):
        """A row refreshed seconds ago (restart loop) costs nothing: no probe, no write."""
        import hermes_cli.models as mod

        entry = _entry(age_seconds=5)
        probe, live, stored = self._revalidate(
            mod, entry, probe_result={"not_modified": True, "etag": 'W/"v1"'}, live_models=["m1"])

        probe.assert_not_called()
        live.assert_not_called()
        assert stored is None

    def test_rotated_credentials_are_left_alone(self):
        """A row whose fingerprint no longer matches the live credentials is already a reader-side
        miss; revalidating it would store a row the readers refuse."""
        import hermes_cli.models as mod

        entry = _entry(fp="old-fp")
        with patch.object(mod, "_credential_fingerprint", return_value="new-fp"), \
             patch.object(mod, "_api_key_credentials", return_value=("sk-x", "https://gw.example.com/v1")), \
             patch.object(mod, "probe_api_models") as probe, \
             patch.object(mod, "provider_model_ids") as live:
            mod._revalidate_provider_models_row("nous", entry)

        probe.assert_not_called()
        live.assert_not_called()


class TestRevalidateProviderModelsCacheAsync:
    def test_walks_cached_rows_once_per_process(self):
        """Startup sync is idempotent and touches only provider rows (custom endpoint rows keep
        their own fingerprint-keyed refresh path)."""
        import hermes_cli.models as mod

        cache = {
            "nous": _entry(),
            "openai": _entry(),
            "custom:https://gw.example.com/v1#fp": _entry(),
        }
        seen = []

        class _SyncThread:
            def __init__(self, target=None, args=(), name=None, daemon=None):
                self._target, self._args = target, args

            def start(self):
                self._target(*self._args)

        mod._models_startup_sync_started = False
        try:
            with patch.object(mod, "_load_provider_models_cache", return_value=cache), \
                 patch.object(mod, "_revalidate_provider_models_row",
                              side_effect=lambda slug, row: seen.append(slug)), \
                 patch.object(mod.threading, "Thread", _SyncThread):
                mod.revalidate_provider_models_cache_async()
                mod.revalidate_provider_models_cache_async()  # second call must be a no-op
        finally:
            mod._models_startup_sync_started = False

        assert sorted(seen) == ["nous", "openai"]

    def test_never_raises_on_an_unreadable_cache(self):
        import hermes_cli.models as mod

        mod._models_startup_sync_started = False
        try:
            with patch.object(mod, "_load_provider_models_cache", side_effect=OSError("boom")):
                mod.revalidate_provider_models_cache_async()  # must not raise
        finally:
            mod._models_startup_sync_started = False
