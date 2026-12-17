"""Optional ``pre_llm_call`` fallback when another memory provider is selected.

The built-in Archive provider injects context through ``MemoryProvider.prefetch``.
When a profile selects a different ``memory.provider``, the lightweight
``archive-memory-hook`` bundled plugin (opt-in via ``plugins.enabled``) can
register :func:`pre_llm_call_fallback`.  The callback stays silent when the
active provider is already ``archive`` (no double injection), and skips trivial
prompts exactly like the host prefetch gate.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Optional

from agent.memory_provider import is_trivial_prompt
from archive.provider import build_prefetch_context


def _configured_memory_provider() -> str:
    try:
        from hermes_cli.config import cfg_get, load_config_readonly

        cfg = load_config_readonly()
        value = cfg_get(cfg, "memory", "provider", default="")
        return str(value or "").strip().lower()
    except Exception:
        return ""


def build_fallback_context(
    user_message: str,
    session_id: str = "",
    *,
    hermes_home: Optional[str | Path] = None,
    active_provider: Optional[str] = None,
) -> str:
    """Context text for the fallback hook; empty when injection is not allowed."""
    if is_trivial_prompt(user_message):
        return ""
    provider = active_provider if active_provider is not None else _configured_memory_provider()
    if str(provider or "").strip().lower() == "archive":
        return ""
    data = build_prefetch_context(user_message, session_id, hermes_home=hermes_home)
    return str(data.get("text") or "")


def pre_llm_call_fallback(
    user_message: str = "",
    session_id: str = "",
    **kwargs: Any,
) -> Optional[dict[str, str]]:
    """``pre_llm_call`` hook callback: ``{"context": text}`` or ``None``."""
    text = build_fallback_context(user_message, session_id)
    if not text:
        return None
    return {"context": text}
