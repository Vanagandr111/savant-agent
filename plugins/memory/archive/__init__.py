"""Bundled Archive memory provider (``memory.provider: archive``)."""

from __future__ import annotations

from archive.provider import ArchiveMemoryProvider


def register(ctx) -> None:
    ctx.register_memory_provider(ArchiveMemoryProvider())
