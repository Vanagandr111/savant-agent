"""High-level Archive operations behind the native agent tools."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Optional

from archive.arch_tool import generate_architecture
from archive.resolve import resolve_active_core
from archive.vault import ArchiveVault, note_rel_from_archive, resolve_inside, validate_slug

MAX_READ_LINES = 400
MAX_READ_BYTES = 5_000_000
MAX_MAP_CHARS = 4000


def _vault(hermes_home: Optional[str | Path] = None, vault: Optional[ArchiveVault] = None) -> ArchiveVault:
    instance = vault or ArchiveVault(hermes_home=hermes_home)
    instance.init()
    return instance


def _active_core_summary(active: Optional[dict[str, Any]]) -> Optional[dict[str, Any]]:
    if not active:
        return None
    return {
        "slug": active.get("slug"),
        "name": active.get("name"),
        "root": active.get("root"),
        "project_id": active.get("project_id"),
        "source": active.get("source"),
        "core_exists": bool(active.get("core_exists")),
        "core_index": active.get("core_index"),
        "architecture_path": active.get("architecture_path"),
        "architecture_status": active.get("architecture_status"),
        "hint": active.get("hint") or "",
    }


def archive_map(
    session_id: Optional[str] = None,
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> dict[str, Any]:
    """Compact ``_core/INDEX.md`` plus active-core status."""
    instance = _vault(hermes_home, vault)
    active = resolve_active_core(session_id=session_id, hermes_home=hermes_home, vault=instance)
    index_text = instance.read_note("_core/INDEX.md")
    compact_lines = [line.rstrip() for line in index_text.splitlines() if line.strip()]
    compact = "\n".join(compact_lines)
    truncated = len(compact) > MAX_MAP_CHARS
    if truncated:
        compact = compact[:MAX_MAP_CHARS].rstrip() + "\n… (truncated; read _core/INDEX.md directly)"
    return {
        "ok": True,
        "archive_root": instance.root.as_posix(),
        "index": compact,
        "truncated": truncated,
        "active_core": _active_core_summary(active),
        "hint": (active or {}).get("hint") or "",
    }


def archive_search(
    query: str,
    core: Optional[str] = None,
    mode: str = "hybrid",
    limit: int = 8,
    session_id: Optional[str] = None,
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> dict[str, Any]:
    mode_value = str(mode or "hybrid").strip().lower()
    if mode_value not in {"tree", "fts", "hybrid"}:
        return {"ok": False, "error": "mode must be one of: tree, fts, hybrid"}
    query_text = str(query or "").strip()
    if not query_text:
        return {"ok": False, "error": "query must not be empty"}
    try:
        core_filter = validate_slug(core) if core else None
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}
    try:
        limit_value = max(1, min(int(limit or 8), 20))
    except (TypeError, ValueError):
        limit_value = 8
    instance = _vault(hermes_home, vault)
    active = resolve_active_core(session_id=session_id, hermes_home=hermes_home, vault=instance)
    active_slug = active["slug"] if active else None
    index = instance.index
    index.ensure_current()
    if mode_value == "tree":
        tree_core = core_filter or (active_slug if active and active.get("core_exists") else None)
        results = index.search_tree(query_text, core=tree_core, limit=limit_value)
    elif mode_value == "fts":
        results = index.search_fts(query_text, core=core_filter, active_core=active_slug, limit=limit_value)
    else:
        results = index.search_hybrid(
            query_text,
            core=core_filter,
            active_core=active_slug,
            limit=limit_value,
        )
    return {
        "ok": True,
        "query": query_text,
        "mode": mode_value,
        "core": core_filter,
        "active_core": active_slug,
        "count": len(results),
        "results": results,
    }


def _clean_note_path(path: str) -> str:
    raw = str(path or "").strip()
    if raw.startswith("[[") and raw.endswith("]]"):
        raw = raw[2:-2].split("|", 1)[0].split("#", 1)[0].strip()
    return note_rel_from_archive(raw)


def archive_read(
    path: str,
    start_line: Optional[int] = None,
    end_line: Optional[int] = None,
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> dict[str, Any]:
    rel = _clean_note_path(path)
    if not rel.endswith(".md"):
        return {"ok": False, "error": "archive_read only reads Markdown notes (.md)"}
    instance = _vault(hermes_home, vault)
    try:
        file_path = resolve_inside(instance.root, rel)
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}
    if not file_path.is_file():
        return {"ok": False, "error": f"note not found: {rel}"}
    try:
        size = file_path.stat().st_size
    except OSError as exc:
        return {"ok": False, "error": f"cannot stat note: {exc}"}
    if size > MAX_READ_BYTES:
        return {"ok": False, "error": f"note too large ({size} bytes); use archive_search for snippets"}
    with file_path.open("r", encoding="utf-8", errors="replace") as fh:
        lines = fh.read().splitlines()
    total = len(lines)
    start = 1 if start_line is None else max(1, int(start_line))
    if end_line is None:
        end = min(total, start + MAX_READ_LINES - 1)
    else:
        end = min(total, max(start, int(end_line)), start + MAX_READ_LINES - 1)
    selected = lines[start - 1 : end] if total else []
    truncated = end < total or start_line is None and total > MAX_READ_LINES
    return {
        "ok": True,
        "path": rel,
        "start_line": start,
        "end_line": end if total else 0,
        "total_lines": total,
        "truncated": bool(truncated),
        "content": "\n".join(selected),
    }


def archive_links(
    path: str,
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> dict[str, Any]:
    rel = _clean_note_path(path)
    if not rel:
        return {"ok": False, "error": "path must not be empty"}
    instance = _vault(hermes_home, vault)
    try:
        resolve_inside(instance.root, rel)
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}
    index = instance.index
    index.ensure_current()
    outgoing = index.outgoing_links(rel)
    incoming = index.incoming_links(rel)
    return {
        "ok": True,
        "path": rel,
        "degree": index.degree(rel),
        "outgoing": outgoing,
        "incoming": incoming,
    }


def archive_generate_architecture(
    root_path: Optional[str] = None,
    exclude_git: bool = True,
    session_id: Optional[str] = None,
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
    slug: Optional[str] = None,
) -> dict[str, Any]:
    instance = _vault(hermes_home, vault)
    active = None
    resolved_root: Optional[Path] = None
    if root_path:
        resolved_root = Path(root_path).expanduser().resolve()
    else:
        active = resolve_active_core(session_id=session_id, hermes_home=hermes_home, vault=instance)
        if active and active.get("root"):
            resolved_root = Path(active["root"]).expanduser().resolve()
    if resolved_root is None or not resolved_root.is_dir():
        return {
            "ok": False,
            "error": "no project root found; pass root_path or run from a project session",
        }
    effective_slug = slug
    if effective_slug is None and active and active.get("root"):
        try:
            if Path(active["root"]).expanduser().resolve() == resolved_root:
                effective_slug = active.get("slug")
        except OSError:
            pass
    result = generate_architecture(
        resolved_root,
        archive_root=instance.root,
        slug=effective_slug,
        exclude_git=exclude_git,
    )
    return result
