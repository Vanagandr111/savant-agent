"""Native Archive tools (always available, independent of memory.provider).

Five model tools with static schemas over the local vault:
``archive_map``, ``archive_search``, ``archive_read``, ``archive_links`` and
``archive_generate_architecture``.  They operate on ``$HERMES_HOME/archive``;
results are JSON strings, as every core tool handler returns.
"""

from __future__ import annotations

import json
from typing import Any

from archive import service
from tools.registry import registry


def _json(data: dict[str, Any]) -> str:
    return json.dumps(data, ensure_ascii=False)


def _handle_map(args: dict[str, Any], **kw: Any) -> str:
    return _json(service.archive_map(session_id=kw.get("session_id")))


def _handle_search(args: dict[str, Any], **kw: Any) -> str:
    result = service.archive_search(
        query=str(args.get("query") or ""),
        core=args.get("core") or None,
        mode=str(args.get("mode") or "hybrid"),
        limit=args.get("limit", 8),
        include_system=bool(args.get("include_system", False)),
        session_id=kw.get("session_id"),
    )
    return _json(result)


def _handle_read(args: dict[str, Any], **kw: Any) -> str:
    result = service.archive_read(
        path=str(args.get("path") or ""),
        start_line=args.get("start_line"),
        end_line=args.get("end_line"),
    )
    return _json(result)


def _handle_links(args: dict[str, Any], **kw: Any) -> str:
    result = service.archive_links(path=str(args.get("path") or ""))
    return _json(result)


def _handle_upsert(args: dict[str, Any], **kw: Any) -> str:
    result = service.archive_upsert_note(
        core=str(args.get("core") or ""),
        category=str(args.get("category") or ""),
        slug=str(args.get("slug") or ""),
        title=str(args.get("title") or ""),
        body=str(args.get("body") or ""),
        tags=args.get("tags"),
        links=args.get("links"),
        source_session=args.get("source_session") or kw.get("session_id"),
        reviewed=bool(args.get("reviewed", False)),
        force=bool(args.get("force", False)),
    )
    return _json(result)


def _handle_file_back(args: dict[str, Any], **kw: Any) -> str:
    result = service.archive_file_back(
        title=str(args.get("title") or ""),
        content=str(args.get("content") or ""),
        core=args.get("core") or None,
        category=str(args.get("category") or "concepts"),
        links=args.get("links"),
        tags=args.get("tags"),
        source_session=args.get("source_session") or kw.get("session_id"),
    )
    return _json(result)


def _handle_generate(args: dict[str, Any], **kw: Any) -> str:
    exclude_git = args.get("exclude_git", True)
    result = service.archive_generate_architecture(
        root_path=args.get("root_path") or None,
        exclude_git=bool(exclude_git),
        session_id=kw.get("session_id"),
    )
    return _json(result)


registry.register(
    name="archive_map",
    toolset="archive",
    schema={
        "name": "archive_map",
        "description": (
            "Show the local Archive master index (_core/INDEX.md) and the active sub-core "
            "status (slug, root, architecture freshness, scan hint). Read this first to "
            "orient before searching notes."
        ),
        "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    handler=_handle_map,
    requires_env=[],
)

registry.register(
    name="archive_search",
    toolset="archive",
    schema={
        "name": "archive_search",
        "description": (
            "Search Archive notes. mode=tree walks _core and sub-core INDEX.md files; "
            "mode=fts runs SQLite FTS5 BM25 (boosting the active sub-core and _core); "
            "mode=hybrid adds a degree-capped 1-hop wikilink graph expansion. Returns "
            "path, title, snippet and reason (tree-index / fts / graph-1hop)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search text."},
                "core": {"type": "string", "description": "Optional sub-core slug filter."},
                "mode": {
                    "type": "string",
                    "enum": ["tree", "fts", "hybrid"],
                    "description": "Search mode (default hybrid).",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 20,
                    "description": "Maximum results (default 8).",
                },
                "include_system": {
                    "type": "boolean",
                    "description": "Include LOG.md/SCHEMA.md journal entries in results (default false).",
                },
            },
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    handler=_handle_search,
    requires_env=[],
)

registry.register(
    name="archive_read",
    toolset="archive",
    schema={
        "name": "archive_read",
        "description": (
            "Read one Archive Markdown note by vault-relative path (optionally within a "
            "line range). Large notes are bounded: an unspecified range returns at most "
            "400 lines and marks truncated=true."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Vault-relative note path."},
                "start_line": {"type": "integer", "minimum": 1, "description": "First line (1-based)."},
                "end_line": {"type": "integer", "minimum": 1, "description": "Last line (inclusive)."},
            },
            "required": ["path"],
            "additionalProperties": False,
        },
    },
    handler=_handle_read,
    requires_env=[],
)

registry.register(
    name="archive_links",
    toolset="archive",
    schema={
        "name": "archive_links",
        "description": (
            "Return outgoing and incoming wikilinks for one Archive note, unresolved "
            "outgoing links, and the node's graph degree."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Vault-relative note path."},
            },
            "required": ["path"],
            "additionalProperties": False,
        },
    },
    handler=_handle_links,
    requires_env=[],
)

registry.register(
    name="archive_upsert_note",
    toolset="archive",
    schema={
        "name": "archive_upsert_note",
        "description": (
            "Validated Search-Before-Write write of one Archive note (Markdown card). "
            "Creates or updates cores/<core>/wiki/<category>/<slug>.md, returns "
            "similar_existing candidates (FTS + same slug), refuses to overwrite a "
            "reviewed: true note unless force=true, then refreshes INDEX.md, LOG.md "
            "and the FTS5/link index atomically."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "core": {"type": "string", "description": "Target core slug, or _core for global notes."},
                "category": {
                    "type": "string",
                    "enum": ["entities", "decisions", "gotchas", "concepts", "patterns", "identity"],
                    "description": "Wiki category; _core accepts patterns/identity only.",
                },
                "slug": {"type": "string", "description": "Note slug: [a-z0-9][a-z0-9_-]{0,80}."},
                "title": {"type": "string", "description": "Human title stored in frontmatter and INDEX."},
                "body": {"type": "string", "description": "Markdown body, may contain [[wikilinks]]."},
                "tags": {"type": "array", "items": {"type": "string"}, "description": "Optional tags."},
                "links": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional wikilink targets to record in frontmatter/body.",
                },
                "source_session": {"type": "string", "description": "Optional session provenance id."},
                "reviewed": {"type": "boolean", "description": "Mark the written note reviewed (default false)."},
                "force": {
                    "type": "boolean",
                    "description": "Allow overwriting an existing reviewed: true note (default false).",
                },
            },
            "required": ["core", "category", "slug", "title", "body"],
            "additionalProperties": False,
        },
    },
    handler=_handle_upsert,
    requires_env=[],
)

registry.register(
    name="archive_file_back",
    toolset="archive",
    schema={
        "name": "archive_file_back",
        "description": (
            "Pin a valuable answer, architectural analysis or decision into the Archive "
            "(Search-Before-Write, secret-guard, INDEX.md, LOG.md and FTS5). Resolves the "
            "active sub-core when core is omitted; category defaults to concepts."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Note title (also used to build the slug)."},
                "content": {"type": "string", "description": "Valuable Markdown content to preserve."},
                "core": {
                    "type": "string",
                    "description": "Optional target core slug; defaults to the active Archive sub-core.",
                },
                "category": {
                    "type": "string",
                    "enum": ["entities", "decisions", "gotchas", "concepts", "patterns", "identity"],
                    "description": "Wiki category (default concepts).",
                },
                "links": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional wikilink targets to record in body/frontmatter.",
                },
                "tags": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional tags.",
                },
                "source_session": {"type": "string", "description": "Optional session provenance id."},
            },
            "required": ["title", "content"],
            "additionalProperties": False,
        },
    },
    handler=_handle_file_back,
    requires_env=[],
)

registry.register(
    name="archive_generate_architecture",
    toolset="archive",
    schema={
        "name": "archive_generate_architecture",
        "description": (
            "Generate or refresh a project's deterministic ARCHITECTURE.md via the bundled "
            "any_txt_parser (map/symbols JSON; Python fallback when unavailable), store "
            "scan hashes in the core's .scan_cache.json, and optionally add ARCHITECTURE.md "
            "to .git/info/exclude (never .gitignore)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "root_path": {
                    "type": "string",
                    "description": "Project root; defaults to the active session's project root.",
                },
                "exclude_git": {
                    "type": "boolean",
                    "description": "Add ARCHITECTURE.md to .git/info/exclude when .git exists (default true).",
                },
            },
            "additionalProperties": False,
        },
    },
    handler=_handle_generate,
    requires_env=[],
)
