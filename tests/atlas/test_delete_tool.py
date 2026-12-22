"""``atlas_delete_note`` — the model's delete: trash-backed, confirmed, never a hard unlink."""
from __future__ import annotations

import json

import pytest

from atlas import service
from atlas.vault import AtlasVault
from tools.registry import registry
import tools.atlas_tool  # noqa: F401  (registers the atlas toolset)
from tools.toolsets import TOOLSETS, _HERMES_CORE_TOOLS


def _vault_with_note(tmp_path):
    vault = AtlasVault(tmp_path / "atlas")
    vault.init()
    vault.ensure_core("demo", name="Demo Project", root=str(tmp_path / "demo-project"))
    created = service.atlas_upsert_note(
        "demo", "gotchas", "temp-note", "Temp", "Body", vault=vault)
    assert created.get("ok"), created
    return vault, created["path"]


def test_delete_moves_to_trash_and_logs(tmp_path):
    vault, rel = _vault_with_note(tmp_path)
    deleted = service.delete_note(rel, confirmed=True, vault=vault)
    assert deleted.get("ok"), deleted
    assert not (vault.root / rel).exists()
    assert deleted.get("trash_id")
    trash_entry = vault.root / ".trash" / deleted["trash_id"]
    assert (trash_entry / "content.md").is_file()
    log = (vault.root / "cores" / "demo" / "LOG.md").read_text(encoding="utf-8")
    assert "action=delete" in log


def test_delete_refuses_without_confirmation(tmp_path):
    vault, rel = _vault_with_note(tmp_path)
    with pytest.raises(Exception):
        service.delete_note(rel, confirmed=False, vault=vault)
    assert (vault.root / rel).exists()


def test_delete_refuses_a_path_outside_the_vault(tmp_path):
    vault, _rel = _vault_with_note(tmp_path)
    with pytest.raises(Exception):
        service.delete_note("../../escape.md", confirmed=True, vault=vault)


def test_delete_tool_is_registered_in_the_atlas_toolset():
    entry = registry.get_entry("atlas_delete_note")
    assert entry is not None
    assert entry.toolset == "atlas"
    assert entry.schema["name"] == "atlas_delete_note"
    assert entry.schema.get("description")
    assert "atlas_delete_note" in _HERMES_CORE_TOOLS
    assert "atlas_delete_note" in TOOLSETS["atlas"]["tools"]


def test_delete_tool_handler_deletes_the_note(tmp_path, monkeypatch):
    vault, rel = _vault_with_note(tmp_path)
    vault_target = vault

    def _fake_vault(hermes_home=None, vault=None):  # noqa: ARG001 — the handler has no vault arg
        return vault_target

    monkeypatch.setattr(service, "_vault", _fake_vault)

    entry = registry.get_entry("atlas_delete_note")
    out = json.loads(entry.handler({"path": rel, "confirmed": True}))
    assert out.get("ok"), out
    assert not (vault.root / rel).exists()
    assert out.get("trash_id")
