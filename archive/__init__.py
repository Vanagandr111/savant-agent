"""Hermes Archive: local wiki/graph vault, index and architecture tooling.

Stage 1 modules:
- ``archive.vault``: archive layout (``_core`` + ``cores/<slug>``), safe paths,
  atomic writes, locking, frontmatter and wikilinks.
- ``archive.index``: SQLite FTS5 + graph index with incremental updates.
- ``archive.arch_tool``: deterministic ``ARCHITECTURE.md`` generation via the
  bundled ``any_txt_parser`` binary (with a pure-Python fallback).
- ``archive.resolve``: read-only session/project -> active core resolution.
- ``archive.provider``: ``ArchiveMemoryProvider`` for KV-safe prefetch.
- ``archive.prefetch_fallback``: opt-in ``pre_llm_call`` fallback hook.
- ``archive.service``: high-level functions behind the native tools.
"""

from __future__ import annotations

__all__ = ["ARCHIVE_SCHEMA_VERSION"]

ARCHIVE_SCHEMA_VERSION = "1"
