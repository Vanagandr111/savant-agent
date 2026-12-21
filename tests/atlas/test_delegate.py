from __future__ import annotations

import inspect
import json
from pathlib import Path

from atlas import delegate, guide, ops
from atlas.vault import AtlasVault


def _vault(tmp_path: Path) -> AtlasVault:
    vault = AtlasVault(tmp_path / "atlas")
    vault.init()
    vault.ensure_core("demo")
    return vault


def test_delegate_tool_loop_reports_mutations_and_report(tmp_path, monkeypatch):
    vault = _vault(tmp_path)
    replies = iter(
        [
            json.dumps(
                {
                    "tool": "atlas_upsert_note",
                    "args": {
                        "core": "demo",
                        "category": "concepts",
                        "slug": "bg-note",
                        "title": "BG Note",
                        "body": "# BG Note\n\nCreated by background subagent.",
                    },
                }
            ),
            json.dumps({"final": "Создал заметку BG Note в ядре demo."}),
        ]
    )
    monkeypatch.setattr(
        guide,
        "call_aux_model",
        lambda system_prompt, user_prompt, **kwargs: next(replies),
    )

    def fake_tool(name: str, args: dict) -> str:
        assert name == "atlas_upsert_note"
        created = ops.create_note(vault, source="agent", **args)
        return json.dumps({"ok": True, "path": created["path"]})

    monkeypatch.setattr(
        delegate,
        "_handle_tool",
        fake_tool,
    )
    result = delegate.run_guide_delegate(
        "Создай заметку BG Note", "Background task", vault=vault
    )
    rel = "cores/demo/wiki/concepts/bg-note.md"
    assert result["ok"] is True
    assert "BG Note" in result["report"]
    assert result["steps"] == 1 and result["tool_calls"] == ["atlas_upsert_note"]
    assert result["mutations"] == {"added": [rel], "updated": [], "deleted": []}


def test_delegate_uses_batch_core_digest_and_large_step_budget(tmp_path, monkeypatch):
    vault = _vault(tmp_path)
    assert inspect.signature(delegate.run_guide_delegate).parameters["max_steps"].default == 18
    replies = iter(
        [
            json.dumps({"tool": "atlas_core_digest", "args": {"core": "demo"}}),
            json.dumps({"final": "Ядро demo проверено через пакетную сводку."}),
        ]
    )
    monkeypatch.setattr(
        guide,
        "call_aux_model",
        lambda system_prompt, user_prompt, **kwargs: next(replies),
    )
    result = delegate.run_guide_delegate("Сделай аудит ядра demo", "Audit", vault=vault)
    assert result["ok"] is True
    assert result["steps"] == 1
    assert result["tool_calls"] == ["atlas_core_digest"]
    assert "пакетную сводку" in result["report"]


def test_delegate_diff_snapshots():
    before = {"a.md": ("A", "h1"), "b.md": ("B", "h2"), "c.md": ("C", "h3")}
    after = {"a.md": ("A", "h1"), "b.md": ("B changed", "h2"), "d.md": ("D", "h4")}
    assert delegate.diff_snapshots(before, after) == {
        "added": ["d.md"],
        "updated": ["b.md"],
        "deleted": ["c.md"],
    }
