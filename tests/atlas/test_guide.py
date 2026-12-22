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


def test_guide_note_count_matches_graph_and_hud_predicate(tmp_path, monkeypatch):
    vault = _vault(tmp_path)
    captured: dict = {}

    def fake_aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        captured.update(json.loads(user_prompt))
        return json.dumps({"answer": "Привет", "focus": {"type": "none", "path": "", "core": ""}})

    monkeypatch.setattr(guide, "call_aux_model", fake_aux)
    guide.guide_answer(vault, "Привет, что умеешь?")
    graph = ops.get_graph(vault, scope="all")
    hud_notes = sum(
        1 for node in graph["nodes"] if not node.get("is_core_hub") and not node.get("unresolved")
    )
    assert captured["note_count"] == graph["stats"]["notes"] == hud_notes == ops.graph_stats(vault)["notes"]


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


def test_guide_actions_open_card_tab_and_crud(tmp_path):
    vault = _vault(tmp_path)
    path = "cores/alpha/wiki/concepts/guide.md"

    def aux_for(payload):
        def fake(system_prompt: str, user_prompt: str, **kwargs) -> str:
            return json.dumps(payload)

        return fake

    opened = guide.guide_answer(
        vault,
        "Открой мне Guide Note",
        aux_call=aux_for(
            {
                "answer": "Открываю заметку.",
                "focus": {"type": "node", "path": "Guide Note"},
                "actions": [{"type": "open_tab", "path": "Guide Note"}],
                "highlights": [path],
                "references": [{"path": path, "title": "Guide Note", "core": "alpha"}],
            }
        ),
    )
    assert opened["actions"] == [{"type": "open_tab", "path": path, "core": "alpha"}]
    assert opened["focus"]["path"] == path

    card = guide.guide_answer(
        vault,
        "Покажи карточку Guide Note",
        aux_call=aux_for(
            {
                "answer": "Показываю карточку.",
                "focus": {"type": "none"},
                "actions": [{"type": "open_card", "path": path}],
                "highlights": [],
                "references": [],
            }
        ),
    )
    assert card["actions"][0]["type"] == "open_card" and card["actions"][0]["path"] == path

    created_rel = "cores/alpha/wiki/concepts/agent-note.md"
    moved_rel = "cores/alpha/wiki/concepts/agent-note-moved.md"
    crud = guide.guide_answer(
        vault,
        "Создай заметку Agent Note, допиши абзац, переименуй и удали",
        aux_call=aux_for(
            {
                "answer": "Сделал.",
                "focus": {"type": "none"},
                "actions": [
                    {
                        "type": "create_note",
                        "core": "alpha",
                        "category": "concepts",
                        "slug": "agent-note",
                        "title": "Agent Note",
                        "body": "# Agent Note\n\nCreated by guide.",
                    },
                    {"type": "update_note", "path": created_rel, "mode": "append", "content": "Appended paragraph."},
                    {"type": "move_note", "path": created_rel, "new_path": moved_rel},
                    {"type": "delete_note", "path": moved_rel},
                ],
                "highlights": [],
                "references": [],
            }
        ),
    )
    assert created_rel not in [item["path"] for item in vault.index.all_note_meta()]
    assert crud["mutations"]["added"] == [created_rel, moved_rel]
    assert crud["mutations"]["updated"] == [created_rel]
    assert crud["mutations"]["deleted"] == [created_rel, moved_rel]
    trash = list((vault.root / ".trash").glob("*/meta.json"))
    assert len(trash) == 1


def test_guide_delegates_heavy_task_without_blocking(tmp_path, monkeypatch):
    vault = _vault(tmp_path)
    submitted: list[dict] = []

    class FakeRunner:
        def submit(self, kind, **kwargs):
            submitted.append({"kind": kind, **kwargs})
            return {"ok": True, "job_id": "job-123", "status": "queued"}

    from atlas import librarian

    monkeypatch.setattr(librarian, "get_runner", lambda: FakeRunner())
    result = guide.guide_answer(
        vault,
        "Проанализируй все доки в developer-guide и обнови теги",
        profile="default",
        aux_call=lambda system_prompt, user_prompt, **kwargs: json.dumps(
            {
                "answer": "Понял, запускаю.",
                "focus": {"type": "none"},
                "actions": [
                    {
                        "type": "delegate_task",
                        "title": "Обновить теги developer-guide",
                        "task": "Проанализируй все доки в developer-guide и обнови теги",
                    }
                ],
            }
        ),
    )
    assert submitted and submitted[0]["kind"] == "delegate"
    assert submitted[0]["params"]["title"] == "Обновить теги developer-guide"
    assert submitted[0]["profile"] == "default"
    assert result["delegated"][0]["job_id"] == "job-123"
    assert "#job-123" in result["answer"]


def test_guide_aux_timeout_follows_the_librarian_config(tmp_path, monkeypatch):
    """The guide must not hardcode its own budget: one knob (``aux_timeout_seconds``) for the task."""
    from atlas import librarian

    vault = _vault(tmp_path)
    seen: dict = {}

    def fake_aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        seen.update(kwargs)
        return json.dumps({"answer": "ok"})

    monkeypatch.setattr(guide, "call_aux_model", fake_aux)
    monkeypatch.setattr(
        librarian, "get_librarian_config",
        lambda hermes_home=None: dict(librarian.DEFAULT_LIBRARIAN_CONFIG))
    result = guide.guide_answer(vault, "Что такое Omega protocol?")
    assert result["ok"] is True, result
    assert seen.get("timeout") == 120.0, seen
