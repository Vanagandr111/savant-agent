from __future__ import annotations

import json
from pathlib import Path

from atlas import guide, ops
from atlas.vault import AtlasVault


def _vault(tmp_path: Path) -> AtlasVault:
    vault = AtlasVault(tmp_path / "atlas")
    vault.init()
    vault.ensure_core("alpha", name="Alpha Core")
    vault.write_note(
        "cores/alpha/wiki/concepts/guide.md",
        "---\nid: alpha/guide\ntitle: Guide Note\ntype: concept\ncore: alpha\ntags: [guide]\n---\n\n# Guide Note\n\nOmega protocol explains the Atlas graph.\n",
    )
    vault.write_note(
        "cores/alpha/wiki/concepts/other.md",
        "---\nid: alpha/other\ntitle: Other Note\ntype: concept\ncore: alpha\ntags: [other]\n---\n\n# Other Note\n\nOmega links to [[alpha/wiki/concepts/guide]].\n",
    )
    vault.index.sync()
    return vault


def test_guide_returns_focus_highlights_and_references_without_state_db(tmp_path, monkeypatch):
    vault = _vault(tmp_path)
    payload = {
        "answer": "Omega protocol is described in Guide Note.",
        "focus": {"type": "node", "path": "cores/alpha/wiki/concepts/guide.md", "core": "alpha"},
        "highlights": ["cores/alpha/wiki/concepts/guide.md"],
        "references": [{"path": "cores/alpha/wiki/concepts/guide.md", "title": "Guide Note", "core": "alpha"}],
    }

    def fake_aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        assert "Omega" in user_prompt
        return json.dumps(payload)

    monkeypatch.setattr(guide, "call_aux_model", fake_aux)
    result = guide.guide_answer(vault, "Что такое Omega protocol?", history=[{"role": "user", "content": "hi"}])
    assert result["ok"] is True
    assert result["focus"] == payload["focus"]
    assert result["highlights"] == payload["highlights"]
    assert result["references"][0]["title"] == "Guide Note"
    assert not (tmp_path / "state.db").exists()
    assert not any((tmp_path / "atlas").rglob("*.tmp"))


def test_guide_navigation_focus_on_core_and_invalid_paths_are_filtered(tmp_path, monkeypatch):
    vault = _vault(tmp_path)

    def fake_aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        return json.dumps(
            {
                "answer": "Bad paths",
                "focus": {"type": "node", "path": "cores/alpha/wiki/concepts/missing.md", "core": "alpha"},
                "highlights": ["missing.md", "cores/alpha/wiki/concepts/guide.md"],
                "references": [{"path": "missing.md"}],
            }
        )

    monkeypatch.setattr(guide, "call_aux_model", fake_aux)
    result = guide.guide_answer(vault, "покажи ядро Alpha Core")
    assert result["focus"] == {"type": "core", "path": "", "core": "alpha"}
    assert "missing.md" not in result["highlights"]
    assert result["references"]
    assert all(item["path"] != "missing.md" for item in result["references"])


def test_guide_fallback_without_aux_model(tmp_path, monkeypatch):
    import pytest

    vault = _vault(tmp_path)

    def boom(*args, **kwargs):
        raise RuntimeError("aux offline")

    monkeypatch.setattr(guide, "call_aux_model", boom)
    with pytest.raises(guide.GuideError):
        guide.guide_answer(vault, "Omega protocol")
    assert ops.get_graph(vault, scope="all")["ok"] is True


def test_guide_conversation_mode_skips_search_and_returns_no_cards(tmp_path):
    vault = _vault(tmp_path)

    def fake_aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        payload = json.loads(user_prompt)
        assert payload["mode"] == "conversation"
        assert payload["hits"] == []
        return json.dumps(
            {
                "answer": "Привет! Я ИИ-гид Атласа и могу помочь искать заметки.",
                "focus": {"type": "node", "path": "cores/alpha/wiki/concepts/guide.md", "core": "alpha"},
                "highlights": ["cores/alpha/wiki/concepts/guide.md"],
                "references": [{"path": "cores/alpha/wiki/concepts/guide.md"}],
            }
        )

    result = guide.guide_answer(vault, "Привет, как ты работаешь и чем можешь помочь в Атласе?", aux_call=fake_aux)
    assert result["ok"] is True
    assert result["conversational"] is True
    assert result["focus"] == {"type": "none", "path": "", "core": ""}
    assert result["highlights"] == [] and result["references"] == []
    assert "ИИ-гид" in result["answer"]


def test_search_expands_russian_terms_and_returns_en_notes(tmp_path):
    vault = _vault(tmp_path)
    vault.write_note(
        "cores/alpha/wiki/concepts/loop.md",
        "---\nid: alpha/loop\ntitle: Agent Loop Internals\ntype: concept\ncore: alpha\ntags: [agent, compression]\n---\n\n# Agent Loop Internals\n\nContext compression keeps the agent loop bounded.\n",
    )
    vault.write_note(
        "cores/alpha/wiki/concepts/config.md",
        "---\nid: alpha/config\ntitle: Provider Settings\ntype: concept\ncore: alpha\ntags: [provider, api key]\n---\n\n# Provider Settings\n\nConfigure provider API keys in the settings page.\n",
    )
    vault.index.sync()
    result = guide.guide_answer(
        vault,
        "Как работает сжатие контекста и цикл агента?",
        aux_call=lambda system_prompt, user_prompt, **kwargs: json.dumps(
            {"answer": "Сжатие контекста ограничивает цикл агента.", "focus": {"type": "none"}, "highlights": [], "references": []}
        ),
    )
    assert result["conversational"] is False
    assert "compression" in result["expanded_query"]
    assert any(item["path"].endswith("/loop.md") for item in result["references"])
    result2 = guide.guide_answer(
        vault,
        "Где настроить провайдера и API-ключи?",
        aux_call=lambda system_prompt, user_prompt, **kwargs: json.dumps(
            {"answer": "В настройках провайдера.", "focus": {"type": "none"}, "highlights": [], "references": []}
        ),
    )
    assert any(item["path"].endswith("/config.md") for item in result2["references"])
