"""ATLAS_GUIDANCE must teach autonomous read/write/delete, not a user-asks-first rule.

The vault exists for the agent, not for the user: with the old wording the model never called
``atlas_upsert_note`` on its own across dozens of sessions.
"""
from __future__ import annotations

from agent.prompt_builder import ATLAS_GUIDANCE


def test_guidance_does_not_gate_writes_on_a_user_request():
    assert "only when the user explicitly asks" not in ATLAS_GUIDANCE
    assert "explicitly asks" not in ATLAS_GUIDANCE


def test_guidance_teaches_autonomous_read():
    low = ATLAS_GUIDANCE.lower()
    assert "atlas_search" in low
    assert "atlas_read" in low
    assert "before grepping" in low or "before answering" in low


def test_guidance_teaches_autonomous_write():
    low = ATLAS_GUIDANCE.lower()
    assert "atlas_upsert_note" in low
    # The contract must say the agent writes on its own initiative.
    assert "without being asked" in low or "on your own" in low


def test_guidance_teaches_autonomous_delete():
    low = ATLAS_GUIDANCE.lower()
    assert "atlas_delete_note" in low
    assert "trash" in low


def test_guidance_protects_reviewed_notes_and_secrets():
    low = ATLAS_GUIDANCE.lower()
    assert "reviewed" in low


def test_guidance_separates_personal_memory_from_shared_atlas():
    from agent.prompt_builder import build_memory_guidance

    memory = build_memory_guidance(True, True)
    assert "MEMORY.md" in memory and "USER.md" in memory
    assert "preferences" in memory.lower() and "without being asked" in memory.lower()
    assert "narrow exception" not in memory.lower()
    atlas = ATLAS_GUIDANCE
    assert "shared" in atlas.lower() and "project" in atlas.lower()
    assert "MEMORY.md" in atlas and "personal memory" in atlas.lower()
    assert "personal preferences" in atlas.lower()
    assert "atlas_upsert_note" in atlas and "memory tool" in atlas.lower()
