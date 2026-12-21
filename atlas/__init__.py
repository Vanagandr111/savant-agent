"""Hermes Atlas: local wiki/graph vault, index and architecture tooling.

Stage 1 modules:
- ``atlas.vault``: atlas layout (``_core`` + ``cores/<slug>``), safe paths,
  atomic writes, locking, frontmatter and wikilinks.
- ``atlas.index``: SQLite FTS5 + graph index with incremental updates.
- ``atlas.arch_tool``: deterministic ``ARCHITECTURE.md`` generation via the
  bundled ``any_txt_parser`` binary (with a pure-Python fallback).
- ``atlas.resolve``: read-only session/project -> active core resolution.
- ``atlas.provider``: ``AtlasMemoryProvider`` for KV-safe prefetch.
- ``atlas.prefetch_fallback``: opt-in ``pre_llm_call`` fallback hook.
- ``atlas.service``: high-level functions behind the native tools.
"""

from __future__ import annotations

__all__ = ["ATLAS_SCHEMA_VERSION"]

ATLAS_SCHEMA_VERSION = "1"
