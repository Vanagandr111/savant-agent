"""Встроенные скиллы режимов (bundled_skills) и правила промптов советника/чтения [quasar:ref]."""

from __future__ import annotations

import importlib.util
import logging
import os
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN_DIR = os.path.dirname(HERE)
HERMES_SRC = os.path.abspath(os.path.join(PLUGIN_DIR, "..", "..", ".."))

for path in (PLUGIN_DIR, HERMES_SRC):
    if path not in sys.path:
        sys.path.insert(0, path)

_spec = importlib.util.spec_from_file_location("savant_core", os.path.join(PLUGIN_DIR, "savant_core.py"))
assert _spec is not None and _spec.loader is not None
lc = importlib.util.module_from_spec(_spec)
sys.modules["savant_core"] = lc
_spec.loader.exec_module(lc)

_SAVANT_CORE_PATH = os.path.abspath(os.path.join(PLUGIN_DIR, "savant_core.py"))


def _fresh():
    """Тестировать локальный savant_core, а не runtime-копию, которой подменяет ядро Hermes."""
    current = os.path.abspath(getattr(lc, "__file__", "") or "")
    if os.path.normcase(current) != os.path.normcase(_SAVANT_CORE_PATH):
        reload_spec = importlib.util.spec_from_file_location("savant_core", _SAVANT_CORE_PATH)
        assert reload_spec is not None and reload_spec.loader is not None
        lc.__file__ = _SAVANT_CORE_PATH
        reload_spec.loader.exec_module(lc)  # type: ignore[union-attr]
    return lc


def _planning(rel: str) -> str:
    with open(os.path.join(PLUGIN_DIR, "planning", rel), encoding="utf-8") as handle:
        return handle.read()


def test_bundled_skills_contain_plan_and_grill_me() -> None:
    core = _fresh()
    for name in ("plan", "grill-me"):
        skill = os.path.join(core.BUNDLED_SKILLS_DIR, name, "SKILL.md")
        assert os.path.isfile(skill), skill
        with open(skill, encoding="utf-8") as handle:
            assert handle.read().strip().startswith("---"), name


def test_ensure_bundled_skills_copies_missing(tmp_path) -> None:
    core = _fresh()
    target = tmp_path / "skills"

    copied = core.ensure_bundled_skills(str(target))

    assert sorted(copied) == ["grill-me", "plan"]
    assert (target / "plan" / "SKILL.md").is_file()
    assert (target / "grill-me" / "SKILL.md").is_file()


def test_ensure_bundled_skills_keeps_existing_user_copy(tmp_path) -> None:
    core = _fresh()
    target = tmp_path / "skills"
    existing = target / "plan"
    existing.mkdir(parents=True)
    (existing / "SKILL.md").write_text("---\nname: plan\n---\nUSER EDITED\n", encoding="utf-8")

    copied = core.ensure_bundled_skills(str(target))

    assert copied == ["grill-me"]
    assert "USER EDITED" in (existing / "SKILL.md").read_text(encoding="utf-8")
    # Повторный вызов ничего не копирует: раскладка идемпотентна.
    assert core.ensure_bundled_skills(str(target)) == []


def test_ensure_bundled_skills_detects_skill_in_category_subdirectory(tmp_path) -> None:
    core = _fresh()
    nested = tmp_path / "skills" / "software-development" / "grill-me"
    nested.mkdir(parents=True)
    (nested / "SKILL.md").write_text("custom", encoding="utf-8")

    copied = core.ensure_bundled_skills(str(tmp_path / "skills"))

    assert copied == ["plan"]
    assert (nested / "SKILL.md").read_text(encoding="utf-8") == "custom"


PROMPTS_WITH_RULES = (
    "dev/advisor_full.md",
    "dev/advisor_short.md",
    "general/advisor_full.md",
    "general/advisor_short.md",
)


@pytest.mark.parametrize("rel", PROMPTS_WITH_RULES)
def test_advisor_prompt_forbids_inventing_tool_facts(rel: str) -> None:
    text = _planning(rel)

    assert "NO terminal, NO filesystem and NO tools" in text
    assert "Verify:" in text
    assert "the command showed" in text
    lowered = text.lower()
    for word in ("verifier", "auditor", "верификатор", "аудитор"):
        assert word not in lowered, word


@pytest.mark.parametrize("rel", ("dev/advisor_full.md", "general/advisor_full.md"))
def test_full_advisor_recommends_sequential_thinking(rel: str) -> None:
    text = _planning(rel)

    assert "mcp__sequential_thinking__sequentialthinking" in text
    assert "Sequential Thinking" in text
    assert "Do not suggest it for simple or straightforward tasks" in text


def test_advisor_read_trust_boundary_and_sequential_rule() -> None:
    text = _planning("advisor_read.md")

    assert "NOT confirmed facts" in text
    assert "unverified" in text
    assert "Never argue with the advisor" in text
    assert "mcp__sequential_thinking__sequentialthinking" in text
    assert "silently ignore the recommendation" in text


def test_mode_directive_warns_when_mode_skill_missing(caplog) -> None:
    core = _fresh()
    core._skill_warned.discard("surely-missing-skill-xyz")
    cfg = {"mode_skills": {"plan": "surely-missing-skill-xyz"}}
    messages = [{"role": "user", "content": "/plan сделай план"}]
    tools = [{"function": {"name": "skill_view"}}]

    with caplog.at_level(logging.WARNING, logger=core.PLUGIN_NAME):
        directive = core.mode_directive(cfg, "plan", messages, tools)

    assert directive == ""
    assert "surely-missing-skill-xyz" in caplog.text
    assert "не найден" in caplog.text
