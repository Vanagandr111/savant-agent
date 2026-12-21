"""Bundled Atlas memory provider (``memory.provider: atlas``)."""

from __future__ import annotations

from atlas.provider import AtlasMemoryProvider


def _post_llm_call(**kwargs):
    """Zero-token turn counter: every N turns schedules background Librarian ingest."""
    try:
        from atlas import librarian

        librarian.post_llm_call_hook(**kwargs)
    except Exception:
        pass
    return None


def register(ctx) -> None:
    ctx.register_memory_provider(AtlasMemoryProvider())
    try:
        ctx.register_hook("post_llm_call", _post_llm_call)
    except Exception:
        pass
