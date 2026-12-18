"""Bundled Archive memory provider (``memory.provider: archive``)."""

from __future__ import annotations

from archive.provider import ArchiveMemoryProvider


def _post_llm_call(**kwargs):
    """Zero-token turn counter: every N turns schedules background Librarian ingest."""
    try:
        from archive import librarian

        librarian.post_llm_call_hook(**kwargs)
    except Exception:
        pass
    return None


def register(ctx) -> None:
    ctx.register_memory_provider(ArchiveMemoryProvider())
    try:
        ctx.register_hook("post_llm_call", _post_llm_call)
    except Exception:
        pass
