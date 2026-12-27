"""Provider-gated plugin tools: only the matching main provider sees them."""

from __future__ import annotations

from types import SimpleNamespace

from tools.registry import provider_gate_drops, register_provider_gate, unregister_provider_gate
from tools.toolsets import agent_tool_drops

TOOL = "test_provider_gated_tool_demo"


def test_gate_marks_tool_for_other_providers() -> None:
    register_provider_gate(TOOL, "savant")
    try:
        assert TOOL not in provider_gate_drops("savant")
        assert TOOL in provider_gate_drops("opencode-go")
        assert TOOL in provider_gate_drops(None)
    finally:
        unregister_provider_gate(TOOL)


def test_agent_tool_drops_applies_provider_gate() -> None:
    register_provider_gate(TOOL, "savant")
    try:
        savant = SimpleNamespace(provider="savant", platform="telegram", side_agent=False)
        other = SimpleNamespace(provider="opencode-go", platform="telegram", side_agent=False)
        assert TOOL not in agent_tool_drops(savant)
        assert TOOL in agent_tool_drops(other)
    finally:
        unregister_provider_gate(TOOL)


def test_unregister_removes_gate() -> None:
    register_provider_gate(TOOL, "savant")
    unregister_provider_gate(TOOL)
    assert TOOL not in provider_gate_drops("opencode-go")
