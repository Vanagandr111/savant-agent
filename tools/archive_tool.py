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
