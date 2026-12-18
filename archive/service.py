"""High-level Archive operations behind the native agent tools."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Optional

from archive.arch_tool import generate_architecture
from archive.resolve import resolve_active_core
from archive.secrets import guard_secrets
from archive.vault import (
    ArchiveVault,
    dump_frontmatter,
    note_rel_from_archive,
    parse_frontmatter,
    resolve_inside,
    slugify,
    utc_now_iso,
    validate_slug,
)

MAX_READ_LINES = 400
MAX_READ_BYTES = 5_000_000
MAX_MAP_CHARS = 4000
NOTE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,80}$")
UPSERT_CATEGORIES: dict[str, str] = {
    "entities": "entity",
    "decisions": "decision",
    "gotchas": "gotcha",
    "concepts": "concept",
    "patterns": "pattern",
    "identity": "identity",
}
GLOBAL_CORE_CATEGORIES = frozenset({"patterns", "identity"})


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
    include_system: bool = False,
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
        results = index.search_fts(
            query_text,
            core=core_filter,
            active_core=active_slug,
            limit=limit_value,
            include_system=bool(include_system),
        )
    else:
        results = index.search_hybrid(
            query_text,
            core=core_filter,
            active_core=active_slug,
            limit=limit_value,
            include_system=bool(include_system),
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
    try:
        instance.index.ensure_current()
        instance.index.touch_access(rel)
    except Exception:
        pass
    return {
        "ok": True,
        "path": rel,
        "start_line": start,
        "end_line": end if total else 0,
        "total_lines": total,
        "truncated": bool(truncated),
        "content": "\n".join(selected),
    }


def _normalize_tags(raw: Any) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        items = [part.strip() for part in raw.split(",")]
    elif isinstance(raw, (list, tuple)):
        items = [str(item).strip() for item in raw]
    else:
        items = [str(raw).strip()]
    result: list[str] = []
    for item in items:
        if item and item not in result:
            result.append(item)
    return result


def _normalize_links(raw: Any) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        items = [raw]
    elif isinstance(raw, (list, tuple)):
        items = [str(item) for item in raw]
    else:
        return []
    result: list[str] = []
    for item in items:
        value = item.strip()
        if value.startswith("[[") and value.endswith("]]"):
            value = value[2:-2].strip()
        value = value.split("|", 1)[0].strip()
        if value and value not in result:
            result.append(value)
    return result


def _fm_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "y"}


def _note_rel(core: str, category: str, slug: str) -> str:
    if core == "_core":
        return f"_core/{category}/{slug}.md"
    return f"cores/{core}/wiki/{category}/{slug}.md"


def _similar_existing(
    instance: ArchiveVault,
    *,
    core: str,
    slug: str,
    query: str,
    exclude_path: Optional[str],
    limit: int = 5,
) -> list[dict[str, Any]]:
    similar: list[dict[str, Any]] = []
    seen: set[str] = set()
    q = " ".join((query or "").split())[:1200]
    if q:
        try:
            instance.index.ensure_current()
            hits = instance.index.search_fts(q, active_core=core, limit=limit + 2)
        except Exception:
            hits = []
        for hit in hits:
            path = hit.get("path")
            if not path or path == exclude_path or path in seen:
                continue
            seen.add(path)
            similar.append(
                {
                    "path": path,
                    "core": hit.get("core"),
                    "title": hit.get("title"),
                    "snippet": hit.get("snippet"),
                    "score": hit.get("score"),
                    "reason": "fts-similar",
                }
            )
            if len(similar) >= limit:
                break
    # Same slug in another category/core is a duplicate candidate too.
    if len(similar) < limit:
        for path in sorted(instance.root.glob(f"cores/*/wiki/*/{slug}.md")):
            rel = path.relative_to(instance.root).as_posix()
            if rel == exclude_path or rel in seen:
                continue
            try:
                fm, body = parse_frontmatter(path.read_text(encoding="utf-8", errors="replace"))
            except OSError:
                continue
            seen.add(rel)
            similar.append(
                {
                    "path": rel,
                    "core": rel.split("/")[1],
                    "title": str(fm.get("title") or ""),
                    "snippet": " ".join(body.split())[:160],
                    "score": 0,
                    "reason": "same-slug",
                }
            )
            if len(similar) >= limit:
                break
    return similar


def archive_upsert_note(
    core: str,
    category: str,
    slug: str,
    title: str,
    body: str,
    tags: Any = None,
    links: Any = None,
    source_session: Optional[str] = None,
    reviewed: bool = False,
    force: bool = False,
    commit: str = "",
    status: str = "",
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> dict[str, Any]:
    """Validated Search-Before-Write upsert of one Archive note."""
    core_name = str(core or "").strip()
    category_name = str(category or "").strip().lower().removeprefix("wiki/").strip("/")
    slug_name = str(slug or "").strip().lower()
    if core_name != "_core":
        try:
            core_name = validate_slug(core_name)
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
    if category_name not in UPSERT_CATEGORIES:
        return {
            "ok": False,
            "error": "category must be one of: " + ", ".join(sorted(UPSERT_CATEGORIES)),
        }
    if core_name == "_core" and category_name not in GLOBAL_CORE_CATEGORIES:
        return {"ok": False, "error": "_core only accepts categories: identity, patterns"}
    if not NOTE_SLUG_RE.fullmatch(slug_name):
        return {"ok": False, "error": "slug must match [a-z0-9][a-z0-9_-]{0,80}"}
    title_text = str(title or "").strip()
    if not title_text:
        return {"ok": False, "error": "title must not be empty"}
    body_text = str(body or "").strip()
    if not body_text:
        return {"ok": False, "error": "body must not be empty"}
    tag_list = _normalize_tags(tags)
    link_list = _normalize_links(links)
    instance = _vault(hermes_home, vault)
    secret_check = guard_secrets(f"{title_text}\n{body_text}")
    if not secret_check["ok"]:
        instance.append_log(
            "secret_blocked",
            detail=(
                f"surface=archive_upsert_note core={core_name} category={category_name} slug={slug_name} "
                f"kinds={','.join(secret_check.get('kinds') or [])} title={title_text[:120]}"
            ),
            core=None,
        )
        return {
            "ok": False,
            "status": "secret_blocked",
            "error": secret_check["error"],
            "findings": secret_check.get("findings") or [],
            "kinds": secret_check.get("kinds") or [],
        }
    rel = _note_rel(core_name, category_name, slug_name)
    similar = _similar_existing(
        instance,
        core=core_name,
        slug=slug_name,
        query=f"{title_text} {body_text[:600]}",
        exclude_path=rel,
    )
    try:
        target = resolve_inside(instance.root, rel)
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}
    exists = target.is_file()
    if exists:
        try:
            existing_meta, _ = parse_frontmatter(target.read_text(encoding="utf-8", errors="replace"))
        except OSError as exc:
            return {"ok": False, "error": f"cannot read existing note: {exc}", "path": rel}
        if _fm_bool(existing_meta.get("reviewed")) and not force:
            return {
                "ok": False,
                "status": "reviewed_protected",
                "error": f"{rel} is reviewed: true; pass force=true to overwrite",
                "path": rel,
                "existing": True,
                "similar_existing": similar,
            }
    body_for_note = body_text
    missing_links = [link for link in link_list if f"[[{link}" not in body_for_note]
    if missing_links:
        body_for_note = body_for_note.rstrip() + "\n\n## Links\n\n" + "\n".join(
            f"- [[{link}]]" for link in missing_links
        ) + "\n"
    meta = {
        "id": f"{core_name}/{category_name}/{slug_name}",
        "title": title_text,
        "type": UPSERT_CATEGORIES[category_name],
        "core": core_name,
        "tags": tag_list,
        "links": link_list,
        "reviewed": bool(reviewed),
        "source_session": str(source_session or ""),
        "commit": str(commit or ""),
        "updated": utc_now_iso(),
        "auto_generated": False,
    }
    if str(status or "").strip():
        meta["status"] = str(status).strip()
    content = dump_frontmatter(meta) + body_for_note.rstrip() + "\n"
    if core_name != "_core" and not instance.core_exists(core_name):
        instance.ensure_core(core_name, name=core_name, root="", register=True)
    instance.write_note(
        rel,
        content,
        log_action="upsert" if exists else "create",
        log_detail=f"{rel} title={title_text[:120]}",
    )
    if core_name != "_core":
        instance.refresh_core_index(core_name)
        stats = instance.index.core_stats().get(core_name, {})
        instance.update_core_registry(core_name, notes_count=int(stats.get("notes") or 0))
    return {
        "ok": True,
        "status": "updated" if exists else "created",
        "existing": exists,
        "path": rel,
        "core": core_name,
        "category": category_name,
        "slug": slug_name,
        "title": title_text,
        "tags": tag_list,
        "links": link_list,
        "reviewed": bool(reviewed),
        "similar_existing": similar,
        "indexed": True,
    }


def archive_file_back(
    title: str,
    content: str,
    core: Optional[str] = None,
    category: str = "concepts",
    links: Any = None,
    tags: Any = None,
    source_session: Optional[str] = None,
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> dict[str, Any]:
    """Pin a valuable answer/decision into the Archive via the validated upsert."""
    title_text = str(title or "").strip()
    body_text = str(content or "").strip()
    if not title_text:
        return {"ok": False, "error": "title must not be empty"}
    if not body_text:
        return {"ok": False, "error": "content must not be empty"}
    category_name = str(category or "concepts").strip().lower()
    if category_name not in UPSERT_CATEGORIES:
        return {"ok": False, "error": "category must be one of: " + ", ".join(sorted(UPSERT_CATEGORIES))}
    instance = _vault(hermes_home, vault)
    core_name = str(core or "").strip()
    if not core_name:
        active = resolve_active_core(
            session_id=source_session,
            hermes_home=hermes_home,
            vault=instance,
        )
        if active and active.get("slug"):
            core_name = str(active["slug"])
            if not instance.core_exists(core_name):
                from archive.resolve import is_real_project

                root = str(active.get("root") or "")
                if root and is_real_project(root):
                    instance.ensure_core(
                        core_name,
                        name=str(active.get("name") or core_name),
                        root=root,
                        project_id=str(active.get("project_id") or ""),
                        register=True,
                    )
                else:
                    return {
                        "ok": False,
                        "error": "active core is not onboarded yet; run /archive scan or pass core explicitly",
                        "hint": active.get("hint") or "",
                    }
        elif category_name in GLOBAL_CORE_CATEGORIES:
            core_name = "_core"
        else:
            return {"ok": False, "error": "core is required when no active Archive core is resolved"}
    if core_name == "_core" and category_name not in GLOBAL_CORE_CATEGORIES:
        return {"ok": False, "error": "_core only accepts categories: identity, patterns"}
    slug_name = slugify(title_text)[:80].strip("_-") or "note"
    if not NOTE_SLUG_RE.fullmatch(slug_name):
        return {"ok": False, "error": "title does not produce a valid slug"}
    result = archive_upsert_note(
        core=core_name,
        category=category_name,
        slug=slug_name,
        title=title_text,
        body=body_text,
        tags=tags,
        links=links,
        source_session=source_session,
        reviewed=False,
        force=False,
        hermes_home=hermes_home,
        vault=instance,
    )
    result["surface"] = "file_back"
    return result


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
