"""Native Atlas operations behind the FastAPI router (Stage 3).

Security/integrity invariants:
- every path is validated fail-closed inside ``atlas_root`` (no ``..``, no
  symlinks);
- ``<atlas_root>/.trash/`` never appears in the index, FTS, map or graph;
- writes use optimistic locking (``expected_version`` = sha256 of the note) and
  atomic replacement;
- the system files ``_core/{INDEX,SCHEMA,LOG}.md`` cannot be deleted or moved.

Patterns for the link graph / vault safety are adapted from brain-graph (MIT,
PIR8-Software/hermes-brain-graph) and the session overlay / memory audit from
hermes-memory-wiki (MIT, NousResearch) — implemented natively for Savant.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import shutil
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Optional

from atlas.resolve import architecture_status, resolve_active_core
from atlas.vault import (
    CORE_DIR,
    CORES_DIR,
    TRASH_DIR,
    AtlasVault,
    atomic_write_bytes,
    atomic_write_text,
    core_of_path,
    dump_frontmatter,
    note_rel_from_atlas,
    note_title,
    parse_frontmatter,
    resolve_inside,
    resolve_wikilink,
    sha256_bytes,
    utc_now_iso,
    validate_slug,
    _is_link_like,
)

MAX_NOTE_BYTES = 2_000_000
SYSTEM_PROTECTED = frozenset({"_core/INDEX.md", "_core/SCHEMA.md", "_core/LOG.md"})
CORE_COLORS = (
    "#d4a64a",
    "#5b9cf6",
    "#e07070",
    "#5bb98c",
    "#b47cf0",
    "#e08b4f",
    "#4fb8c9",
    "#d56fa5",
    "#8aa352",
    "#a38b7a",
    "#6e8fb5",
    "#c9b458",
)
FENCED_RE = re.compile(r"(```.*?```|~~~.*?~~~)", re.DOTALL)
INLINE_CODE_RE = re.compile(r"`[^`\n]*`")
URL_MASK_RE = re.compile(r"(?:https?|ftp)://[^\s<>\"']+")
WIKILINK_RE = re.compile(r"\[\[([^\[\]\n]+)\]\]")
URL_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")
SCAN_JOBS: dict[str, dict[str, Any]] = {}
_SCAN_JOBS_LOCK = threading.Lock()


class AtlasError(Exception):
    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = int(status_code)
        self.detail = detail


def _not_found(detail: str) -> AtlasError:
    return AtlasError(404, detail)


def _bad_request(detail: str) -> AtlasError:
    return AtlasError(400, detail)


def _conflict(detail: str) -> AtlasError:
    return AtlasError(409, detail)


def open_atlas(vault: Optional[AtlasVault] = None, hermes_home: Optional[str | Path] = None) -> AtlasVault:
    instance = vault or AtlasVault(hermes_home=hermes_home)
    instance.init()
    return instance


def _rel(path: str) -> str:
    return note_rel_from_atlas(str(path or "").strip())


def _allowed_note_rel(rel: str, *, protect_system: bool = False) -> str:
    if not rel or rel.startswith("/") or ".trash" in PurePosixPath(rel).parts:
        raise _bad_request(f"invalid note path: {rel!r}")
    if rel.split("/")[0] == ".trash":
        raise _bad_request(f"invalid note path: {rel!r}")
    if protect_system and rel in SYSTEM_PROTECTED:
        raise AtlasError(403, f"protected system note: {rel}")
    parts = PurePosixPath(rel).parts
    if not parts:
        raise _bad_request("empty note path")
    if parts[0] == CORE_DIR:
        return rel
    if parts[0] == CORES_DIR and len(parts) >= 3:
        validate_slug(parts[1])
        return rel
    raise _bad_request("note path must stay under _core/ or cores/<slug>/")


def _resolve_note(instance: AtlasVault, rel: str) -> Path:
    try:
        path = resolve_inside(instance.root, rel)
    except ValueError as exc:
        raise _bad_request(str(exc)) from exc
    return path


def _version(bytes_value: bytes) -> str:
    return sha256_bytes(bytes_value)


def note_version(path: Path) -> str:
    return _version(path.read_bytes())


def _check_expected(path: Path, expected_version: Optional[str]) -> str:
    if not (expected_version or "").strip():
        raise _bad_request("expected_version is required")
    if not path.is_file():
        raise _not_found("note not found")
    current = note_version(path)
    if current != str(expected_version).strip():
        raise _conflict("version conflict: note changed on disk")
    return current


def category_of_path(rel: str) -> str:
    parts = PurePosixPath(rel).parts
    name = parts[-1] if parts else ""
    if name == "INDEX.md":
        return "hub"
    if name == "LOG.md":
        return "log"
    if name == "SCHEMA.md":
        return "schema"
    if parts and parts[0] == CORE_DIR:
        return parts[1] if len(parts) >= 3 else "notes"
    if parts and parts[0] == CORES_DIR and len(parts) >= 4 and parts[2] == "wiki":
        return parts[3]
    return "note"


def _color_for(slug: str) -> str:
    digest = hashlib.md5(slug.encode("utf-8"), usedforsecurity=False).hexdigest()
    return CORE_COLORS[int(digest, 16) % len(CORE_COLORS)]


def _core_list(instance: AtlasVault) -> list[dict[str, Any]]:
    registry = instance.registry_rows()
    stats = instance.index.core_stats()
    names = set(registry) | set(stats)
    if (instance.root / CORES_DIR).is_dir():
        names.update(p.name for p in (instance.root / CORES_DIR).iterdir() if p.is_dir())
    try:
        names.discard(TRASH_DIR)
    except Exception:
        pass
    names.discard("_core")
    cores: list[dict[str, Any]] = [
        {
            "slug": CORE_DIR,
            "name": "Main core",
            "root": str(instance.root),
            "project_id": "",
            "notes": int(stats.get(CORE_DIR, {}).get("notes") or 0),
            "links": int(stats.get(CORE_DIR, {}).get("links") or 0),
            "color": _color_for(CORE_DIR),
            "is_main": True,
            "is_core_hub": True,
        }
    ]
    for slug in sorted(names):
        row = registry.get(slug, {})
        root = row.get("root") or ""
        cores.append(
            {
                "slug": slug,
                "name": row.get("name") or slug,
                "root": root,
                "project_id": row.get("project_id") or "",
                "notes": int(stats.get(slug, {}).get("notes") or 0),
                "links": int(stats.get(slug, {}).get("links") or 0),
                "color": _color_for(slug),
                "is_main": False,
                "is_core_hub": False,
                "architecture": row.get("architecture") or "",
                "architecture_status": architecture_status(root, instance, slug) if root else "missing",
            }
        )
    return cores


def graph_stats(instance: AtlasVault) -> dict[str, int]:
    """Canonical note/link counts shared by /api/atlas/graph and the guide summary."""
    instance.index.sync()
    metas = instance.index.all_note_meta()
    paths = {
        str(meta.get("path") or "")
        for meta in metas
        if meta.get("path") and PurePosixPath(str(meta.get("path"))).name != "INDEX.md"
    }
    links = instance.index.all_links()
    valid_links = sum(
        1
        for link in links
        if not link.get("unresolved")
        and str(link.get("src_path") or "") in paths
        and str(link.get("dst_path") or "") in paths
    )
    return {"notes": len(paths), "links": valid_links}


def get_graph(
    instance: AtlasVault,
    *,
    scope: str = "all",
    core: Optional[str] = None,
    q: str = "",
) -> dict[str, Any]:
    scope = str(scope or "all").strip().lower()
    if scope not in {"all", "core"}:
        raise _bad_request("scope must be 'all' or 'core'")
    core_filter = validate_slug(core) if core else None
    if scope == "core" and not core_filter:
        raise _bad_request("core is required when scope=core")
    instance.index.sync()
    metas = instance.index.all_note_meta()
    raw_links = instance.index.all_links()
    nodes: dict[str, dict[str, Any]] = {}
    for meta in metas:
        path = meta["path"]
        nodes[path] = {
            "id": path,
            "path": path,
            "title": meta.get("title") or PurePosixPath(path).stem,
            "core": meta.get("core") or core_of_path(path),
            "category": category_of_path(path),
            "type": meta.get("type") or "note",
            "tags": meta.get("tags") or [],
            "reviewed": bool(meta.get("reviewed")),
            "auto_generated": bool(meta.get("auto_generated")),
            "degree": 0,
            "is_core_hub": PurePosixPath(path).name == "INDEX.md",
            "unresolved": False,
            "size_bytes": int(meta.get("size_bytes") or 0),
            "updated": str(meta.get("updated") or ""),
        }
    edges: list[dict[str, Any]] = []
    for link in raw_links:
        src = link["src_path"]
        if src not in nodes:
            continue
        dst_path = link.get("dst_path")
        raw = link.get("dst_raw") or ""
        if link.get("unresolved") or not dst_path or dst_path not in nodes:
            ghost_id = f"unresolved:{raw}"
            if ghost_id not in nodes:
                nodes[ghost_id] = {
                    "id": ghost_id,
                    "path": "",
                    "title": raw,
                    "core": "",
                    "category": "unresolved",
                    "type": "unresolved",
                    "tags": [],
                    "reviewed": False,
                    "auto_generated": False,
                    "degree": 0,
                    "is_core_hub": False,
                    "unresolved": True,
                    "size_bytes": 0,
                    "updated": "",
                }
            target = ghost_id
            unresolved = True
            cross = False
        else:
            target = dst_path
            unresolved = False
            cross = nodes[src]["core"] != nodes[target]["core"]
        edge = {
            "id": f"{src}->{target}",
            "source": src,
            "target": target,
            "raw": raw,
            "cross_core": bool(cross),
            "unresolved": bool(unresolved),
        }
        edges.append(edge)
        nodes[src]["degree"] = int(nodes[src]["degree"]) + 1
        nodes[target]["degree"] = int(nodes[target]["degree"]) + 1
    selected_core = core_filter if scope == "core" else None
    if scope == "core":
        included = {
            path
            for path, node in nodes.items()
            if node["core"] == selected_core and not node["unresolved"]
        }
        for edge in edges:
            if edge["source"] in included or edge["target"] in included:
                other = edge["target"] if edge["source"] in included else edge["source"]
                if other in nodes and (
                    nodes[other]["core"] == CORE_DIR
                    or nodes[other]["core"] != selected_core
                ):
                    included.add(other)
        if f"{CORE_DIR}/INDEX.md" in nodes:
            included.add(f"{CORE_DIR}/INDEX.md")
        nodes = {path: node for path, node in nodes.items() if path in included}
        edges = [edge for edge in edges if edge["source"] in nodes and edge["target"] in nodes]
    q_norm = (q or "").strip().casefold()
    if q_norm:
        def matches(node: dict[str, Any]) -> bool:
            haystack = " ".join(
                [
                    str(node.get("title") or ""),
                    str(node.get("path") or ""),
                    str(node.get("core") or ""),
                    " ".join(str(tag) for tag in node.get("tags") or []),
                ]
            ).casefold()
            return q_norm in haystack
        nodes = {path: node for path, node in nodes.items() if matches(node)}
        edges = [edge for edge in edges if edge["source"] in nodes and edge["target"] in nodes]
    return {
        "ok": True,
        "stats": graph_stats(instance),
        "scope": scope,
        "core": selected_core,
        "q": q or "",
        "nodes": sorted(nodes.values(), key=lambda n: n["id"]),
        "edges": sorted(edges, key=lambda e: (e["source"], e["target"])),
        "cores": _core_list(instance),
    }


def _tree_children(paths: list[str], prefix: str) -> tuple[list[dict[str, Any]], int]:
    """Build a vault-relative folder tree from core-prefixed note paths."""
    root: dict[str, Any] = {"children": {}, "files": []}
    for full_path in paths:
        rel = full_path.removeprefix(prefix)
        parts = PurePosixPath(rel).parts
        node = root
        for part in parts[:-1]:
            node = node["children"].setdefault(part, {"children": {}, "files": []})
        node["files"].append(rel)

    def render(node: dict[str, Any], rel_prefix: str) -> tuple[list[dict[str, Any]], int]:
        items: list[dict[str, Any]] = []
        count = 0
        for name in sorted(node["children"]):
            child = node["children"][name]
            folder_rel = f"{rel_prefix}/{name}" if rel_prefix else name
            folder_full = f"{prefix}{folder_rel}"
            children, subcount = render(child, folder_rel)
            count += subcount
            items.append(
                {
                    "id": folder_full,
                    "path": folder_full,
                    "name": name,
                    "kind": "folder",
                    "notes_count": subcount,
                    "children": children,
                }
            )
        for rel in sorted(node["files"]):
            full = f"{prefix}{rel}"
            count += 1
            items.append(
                {
                    "id": full,
                    "path": full,
                    "name": PurePosixPath(rel).name,
                    "kind": "note",
                    "notes_count": 1,
                }
            )
        return items, count

    return render(root, "")


def get_tree(instance: AtlasVault) -> dict[str, Any]:
    instance.index.sync()
    metas = instance.index.all_note_meta()
    cores = _core_list(instance)
    by_core: dict[str, list[dict[str, Any]]] = {}
    for meta in metas:
        by_core.setdefault(meta.get("core") or core_of_path(meta["path"]), []).append(meta)
    main_meta = None
    core_nodes: list[dict[str, Any]] = []
    for core_info in cores:
        slug = core_info["slug"]
        prefix = f"{CORE_DIR}/" if slug == CORE_DIR else f"{CORES_DIR}/{slug}/"
        prefix_nodes = {m["path"]: m for m in by_core.get(slug, [])}
        full_paths = sorted(path for path in prefix_nodes if path.startswith(prefix))
        children, count = _tree_children(full_paths, prefix)
        for item in children:
            _decorate_tree_files(item, prefix_nodes)
        node = {
            "id": slug,
            "slug": slug,
            "name": core_info["name"] if slug != CORE_DIR else "Main core",
            "core": slug,
            "color": core_info["color"],
            "root": core_info.get("root") or "",
            "project_id": core_info.get("project_id") or "",
            "notes_count": count,
            "links_count": core_info.get("links", 0),
            "index_path": f"{CORE_DIR}/INDEX.md" if slug == CORE_DIR else f"{CORES_DIR}/{slug}/INDEX.md",
            "architecture": core_info.get("architecture") or "",
            "architecture_status": core_info.get("architecture_status") or "missing",
            "children": children,
        }
        if slug == CORE_DIR:
            main_meta = node
        else:
            core_nodes.append(node)
    if main_meta is None:
        main_meta = {
            "id": CORE_DIR,
            "slug": CORE_DIR,
            "name": "Main core",
            "core": CORE_DIR,
            "color": _color_for(CORE_DIR),
            "root": str(instance.root),
            "notes_count": 0,
            "links_count": 0,
            "index_path": f"{CORE_DIR}/INDEX.md",
            "children": [],
        }
    return {
        "ok": True,
        "atlas_root": instance.root.as_posix(),
        "main": main_meta,
        "cores": core_nodes,
    }


def _decorate_tree_files(item: dict[str, Any], meta_by_path: dict[str, dict[str, Any]]) -> None:
    if item.get("kind") == "note":
        rel = str(item["path"])
        meta = meta_by_path.get(rel, {})
        item.update(
            {
                "title": meta.get("title") or PurePosixPath(rel).stem,
                "core": meta.get("core") or core_of_path(rel),
                "type": meta.get("type") or "note",
                "category": category_of_path(rel),
                "reviewed": bool(meta.get("reviewed")),
                "auto_generated": bool(meta.get("auto_generated")),
            }
        )
    for child in item.get("children") or []:
        _decorate_tree_files(child, meta_by_path)


def get_note(instance: AtlasVault, path: str) -> dict[str, Any]:
    rel = _rel(path)
    if not rel.endswith(".md"):
        raise _bad_request("only Markdown notes are supported")
    _allowed_note_rel(rel)
    file_path = _resolve_note(instance, rel)
    if not file_path.is_file():
        raise _not_found(f"note not found: {rel}")
    data = file_path.read_bytes()
    if len(data) > MAX_NOTE_BYTES:
        raise AtlasError(413, f"note too large ({len(data)} bytes)")
    text = data.decode("utf-8", errors="replace")
    meta, body = parse_frontmatter(text)
    instance.index.ensure_current()
    instance.index.update_note(rel)
    with contextlib.suppress(Exception):
        instance.index.touch_access(rel)
    outlinks = instance.index.outgoing_links(rel)
    incoming = instance.index.incoming_links(rel)
    meta_pairs = {m["path"]: m for m in instance.index.all_note_meta(include_system=True)}
    backlinks = [
        {
            "path": item["path"],
            "title": (meta_pairs.get(item["path"]) or {}).get("title") or PurePosixPath(item["path"]).stem,
            "core": core_of_path(item["path"]),
        }
        for item in incoming
    ]
    outlinks_enriched = [
        {
            **item,
            "title": ((meta_pairs.get(item.get("path") or "") or {}).get("title") or ""),
        }
        for item in outlinks
    ]
    return {
        "ok": True,
        "path": rel,
        "content": text,
        "frontmatter": meta,
        "title": note_title(meta, rel, body),
        "core": core_of_path(rel),
        "category": category_of_path(rel),
        "reviewed": bool(meta.get("reviewed")) if isinstance(meta.get("reviewed"), bool) else str(meta.get("reviewed")).lower() in {"1", "true", "yes"},
        "auto_generated": str(meta.get("auto_generated")).lower() in {"1", "true", "yes"} if not isinstance(meta.get("auto_generated"), bool) else bool(meta.get("auto_generated")),
        "version": _version(data),
        "size": len(data),
        "backlinks": backlinks,
        "outlinks": outlinks_enriched,
    }


def _refresh_core(instance: AtlasVault, rel: str, *, log_core: Optional[str] = None) -> None:
    core = core_of_path(rel)
    if core not in (CORE_DIR, "root"):
        try:
            instance.refresh_core_index(core)
            stats = instance.index.core_stats().get(core, {})
            instance.update_core_registry(core, notes_count=int(stats.get("notes") or 0))
        except Exception:
            pass


def save_note(
    instance: AtlasVault,
    path: str,
    content: str,
    expected_version: str,
    *,
    source: str = "user",
) -> dict[str, Any]:
    rel = _rel(path)
    if not rel.endswith(".md"):
        raise _bad_request("only Markdown notes are supported")
    _allowed_note_rel(rel)
    text = str(content)
    if len(text.encode("utf-8")) > MAX_NOTE_BYTES:
        raise AtlasError(413, f"note exceeds {MAX_NOTE_BYTES} bytes")
    file_path = _resolve_note(instance, rel)
    with instance.lock():
        _check_expected(file_path, expected_version)
        instance.write_note(rel, text, log_action="edit", log_detail=rel, actor=source)
    _refresh_core(instance, rel)
    return get_note(instance, rel)


def toggle_reviewed(
    instance: AtlasVault,
    path: str,
    reviewed: bool,
    expected_version: Optional[str] = None,
) -> dict[str, Any]:
    rel = _rel(path)
    _allowed_note_rel(rel)
    file_path = _resolve_note(instance, rel)
    if not file_path.is_file():
        raise _not_found(f"note not found: {rel}")
    with instance.lock():
        if expected_version:
            _check_expected(file_path, expected_version)
        text = file_path.read_text(encoding="utf-8", errors="replace")
        meta, body = parse_frontmatter(text)
        meta["reviewed"] = bool(reviewed)
        meta["updated"] = utc_now_iso()
        content = dump_frontmatter(meta) + body.lstrip("\n")
        if len(content.encode("utf-8")) > MAX_NOTE_BYTES:
            raise AtlasError(413, f"note exceeds {MAX_NOTE_BYTES} bytes")
        atomic_write_text(file_path, content)
        instance.append_log("review", f"{rel} reviewed={str(bool(reviewed)).lower()}", core=core_of_path(rel) if core_of_path(rel) != CORE_DIR else None)
    instance.index.update_note(rel)
    _refresh_core(instance, rel)
    return get_note(instance, rel)


def create_note(
    instance: AtlasVault,
    *,
    core: str,
    category: str,
    slug: str,
    title: str,
    body: str,
    tags: Any = None,
    links: Any = None,
    reviewed: bool = False,
    source: str = "user",
) -> dict[str, Any]:
    from atlas import service

    core_name = str(core or "").strip()
    category_name = str(category or "").strip().lower().removeprefix("wiki/").strip("/")
    slug_name = str(slug or "").strip().lower()
    if core_name != CORE_DIR:
        try:
            core_name = validate_slug(core_name)
        except ValueError as exc:
            raise _bad_request(str(exc)) from exc
    if category_name not in service.UPSERT_CATEGORIES:
        raise _bad_request("category must be one of: " + ", ".join(sorted(service.UPSERT_CATEGORIES)))
    if core_name == CORE_DIR and category_name not in service.GLOBAL_CORE_CATEGORIES:
        raise _bad_request("_core only accepts categories: identity, patterns")
    if not service.NOTE_SLUG_RE.fullmatch(slug_name):
        raise _bad_request("slug must match [a-z0-9][a-z0-9_-]{0,80}")
    title_text = str(title or "").strip()
    body_text = str(body or "").strip()
    if not title_text or not body_text:
        raise _bad_request("title and body must not be empty")
    if len(body_text.encode("utf-8")) > MAX_NOTE_BYTES:
        raise AtlasError(413, f"note exceeds {MAX_NOTE_BYTES} bytes")
    rel = service._note_rel(core_name, category_name, slug_name)
    target = _resolve_note(instance, rel)
    if target.exists():
        raise _conflict(f"note already exists: {rel}")
    result = service.atlas_upsert_note(
        core_name,
        category_name,
        slug_name,
        title_text,
        body_text,
        tags=tags,
        links=links,
        reviewed=bool(reviewed),
        force=False,
        vault=instance,
    )
    if not result.get("ok"):
        status = 409 if result.get("status") == "reviewed_protected" else 400
        raise AtlasError(status, str(result.get("error") or "create failed"))
    if source != "user":
        try:
            instance.index.remove_note(rel)
            instance.index.update_note(rel, actor=source)
        except Exception:
            pass
    payload = get_note(instance, rel)
    payload["created"] = True
    payload["similar_existing"] = result.get("similar_existing") or []
    return payload


def _link_target_from_raw(raw: str) -> tuple[str, str, str]:
    alias = ""
    anchor = ""
    base = raw
    if "|" in base:
        base, alias = base.split("|", 1)
    if "#" in base:
        base, anchor = base.split("#", 1)
    return base.strip(), anchor, alias


def rewrite_wikilinks(
    text: str,
    *,
    root: Path,
    src_rel: str,
    old_rel: str,
    new_rel: str,
) -> tuple[str, int]:
    """Rewrite wikilinks in non-fenced, non-inline-code text that resolve to *old_rel*."""
    new_target = new_rel.removesuffix(".md")
    count = 0
    parts = FENCED_RE.split(text)
    for index in range(0, len(parts), 2):
        segment = parts[index]
        if not segment:
            continue
        # Protect inline code spans with placeholders while rewriting.
        codes: list[str] = []

        def mask(match: re.Match[str]) -> str:
            codes.append(match.group(0))
            return f"\x00CODE{len(codes) - 1}\x00"

        masked = URL_MASK_RE.sub(mask, INLINE_CODE_RE.sub(mask, segment))

        def replace(match: re.Match[str]) -> str:
            nonlocal count
            raw = match.group(1)
            target, anchor, alias = _link_target_from_raw(raw)
            if not target or URL_RE.match(target):
                return match.group(0)
            try:
                resolved = resolve_wikilink(root, src_rel, target)
            except Exception:
                resolved = None
            if resolved != old_rel:
                return match.group(0)
            count += 1
            rebuilt = new_target
            if anchor:
                rebuilt += f"#{anchor}"
            if alias:
                rebuilt += f"|{alias}"
            return f"[[{rebuilt}]]"

        rewritten = WIKILINK_RE.sub(replace, masked)
        for code_index, code in enumerate(codes):
            rewritten = rewritten.replace(f"\x00CODE{code_index}\x00", code)
        parts[index] = rewritten
    return "".join(parts), count


def move_note(
    instance: AtlasVault,
    path: str,
    new_path: str,
    expected_version: str,
    rewrite_links: bool = True,
    *,
    source: str = "user",
) -> dict[str, Any]:
    old_rel = _rel(path)
    new_rel = _rel(new_path)
    if not old_rel.endswith(".md") or not new_rel.endswith(".md"):
        raise _bad_request("move path and new_path must be Markdown notes")
    _allowed_note_rel(old_rel)
    _allowed_note_rel(new_rel)
    if old_rel == new_rel:
        raise _bad_request("path and new_path are identical")
    old_file = _resolve_note(instance, old_rel)
    new_file = _resolve_note(instance, new_rel)
    if not old_file.is_file():
        raise _not_found(f"note not found: {old_rel}")
    if new_file.exists():
        raise _conflict(f"destination already exists: {new_rel}")
    modified: dict[str, bytes] = {}
    moved = False
    rewritten_sources: list[str] = []
    with instance.lock():
        _check_expected(old_file, expected_version)
        old_bytes = old_file.read_bytes()
        if len(old_bytes) > MAX_NOTE_BYTES:
            raise AtlasError(413, f"note exceeds {MAX_NOTE_BYTES} bytes")
        try:
            incoming_paths: list[str] = []
            if rewrite_links:
                instance.index.sync()
                incoming = instance.index.incoming_links(old_rel)
                incoming_paths = sorted({item["path"] for item in incoming if item["path"] != old_rel})
                # Rewrite inbound links while the old file still exists: the
                # resolver only treats a link as "this note" if it resolves.
                for src_rel in incoming_paths:
                    src_path = _resolve_note(instance, src_rel)
                    if not src_path.is_file():
                        continue
                    original = src_path.read_bytes()
                    text = original.decode("utf-8", errors="replace")
                    rewritten, changes = rewrite_wikilinks(
                        text, root=instance.root, src_rel=src_rel, old_rel=old_rel, new_rel=new_rel
                    )
                    if changes <= 0 or rewritten == text:
                        continue
                    modified[src_rel] = original
                    atomic_write_text(src_path, rewritten)
                    rewritten_sources.append(src_rel)
            new_file.parent.mkdir(parents=True, exist_ok=True)
            old_file.rename(new_file)
            moved = True
            instance.index.remove_note(old_rel)
            instance.index.update_note(new_rel, actor=source)
            for src_rel in rewritten_sources:
                instance.index.update_note(src_rel, actor=source)
            try:
                from atlas import translator

                translator.move_cached_note(instance, old_rel, new_rel)
            except Exception:
                pass
            old_core = core_of_path(old_rel)
            new_core = core_of_path(new_rel)
            for core in {old_core, new_core, *(core_of_path(src) for src in rewritten_sources)}:
                if core not in (CORE_DIR, "root"):
                    instance.refresh_core_index(core)
                    stats = instance.index.core_stats().get(core, {})
                    instance.update_core_registry(core, notes_count=int(stats.get("notes") or 0))
            log_core = new_core if new_core != CORE_DIR else (old_core if old_core != CORE_DIR else None)
            instance.append_log(
                "move",
                f"{old_rel} -> {new_rel} rewritten={len(rewritten_sources)}",
                core=log_core,
                actor=source,
            )
        except Exception as exc:
            # Roll back destination, sources and index if any step failed.
            try:
                if moved and new_file.exists():
                    new_file.unlink()
                if moved:
                    old_file.parent.mkdir(parents=True, exist_ok=True)
                    atomic_write_bytes(old_file, old_bytes)
                for src_rel, original in modified.items():
                    atomic_write_text(_resolve_note(instance, src_rel), original.decode("utf-8", errors="replace"))
                instance.index.remove_note(new_rel)
                instance.index.update_note(old_rel)
                for src_rel in modified:
                    instance.index.update_note(src_rel)
            except Exception:
                pass
            if isinstance(exc, AtlasError):
                raise
            raise AtlasError(500, f"move failed; rolled back: {exc}") from exc
    payload = get_note(instance, new_rel)
    payload["moved"] = True
    payload["old_path"] = old_rel
    payload["rewritten_sources"] = rewritten_sources
    return payload


def _trash_root(instance: AtlasVault) -> Path:
    trash = instance.root / TRASH_DIR
    trash.mkdir(parents=True, exist_ok=True)
    return trash


def delete_note(
    instance: AtlasVault,
    path: str,
    *,
    confirmed: bool,
    expected_version: str,
    source: str = "user",
) -> dict[str, Any]:
    if not confirmed:
        raise _bad_request("delete requires confirmed=true")
    rel = _rel(path)
    _allowed_note_rel(rel)
    if rel in SYSTEM_PROTECTED:
        raise AtlasError(403, f"protected system note: {rel}")
    file_path = _resolve_note(instance, rel)
    if not file_path.is_file():
        raise _not_found(f"note not found: {rel}")
    with instance.lock():
        version = _check_expected(file_path, expected_version)
        data = file_path.read_bytes()
        text = data.decode("utf-8", errors="replace")
        meta, body = parse_frontmatter(text)
        trash_id = f"{time.strftime('%Y%m%dT%H%M%S', time.gmtime())}-{uuid.uuid4().hex[:8]}"
        entry_dir = _trash_root(instance) / trash_id
        entry_dir.mkdir(parents=True, exist_ok=False)
        record = {
            "id": trash_id,
            "path": rel,
            "title": note_title(meta, rel, body),
            "core": core_of_path(rel),
            "deleted_at": utc_now_iso(),
            "version": version,
            "size": len(data),
        }
        atomic_write_bytes(entry_dir / "content.md", data)
        atomic_write_text(entry_dir / "meta.json", json.dumps(record, ensure_ascii=False, indent=2) + "\n")
        file_path.unlink()
        instance.index.remove_note(rel)
        try:
            from atlas import translator

            translator.delete_cached_note(instance, rel)
        except Exception:
            pass
        core = core_of_path(rel)
        if core != CORE_DIR:
            instance.refresh_core_index(core)
            stats = instance.index.core_stats().get(core, {})
            instance.update_core_registry(core, notes_count=int(stats.get("notes") or 0))
        instance.append_log("delete", f"{rel} -> trash/{trash_id}", core=core if core != CORE_DIR else None, actor=source)
    return {"ok": True, "id": trash_id, "trash_id": trash_id, "path": rel, **record}


def list_trash(instance: AtlasVault) -> dict[str, Any]:
    trash = instance.root / TRASH_DIR
    items: list[dict[str, Any]] = []
    if trash.is_dir():
        for entry in sorted(trash.iterdir()):
            if not entry.is_dir() or _is_link_like(entry):
                continue
            meta_path = entry / "meta.json"
            try:
                data = json.loads(meta_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(data, dict):
                data.setdefault("id", entry.name)
                data.setdefault("trash_id", entry.name)
                data["available"] = (entry / "content.md").is_file()
                items.append(data)
    items.sort(key=lambda item: str(item.get("deleted_at") or ""), reverse=True)
    return {"ok": True, "items": items, "count": len(items)}


def restore_trash(instance: AtlasVault, trash_id: str) -> dict[str, Any]:
    clean_id = str(trash_id or "").strip()
    if not clean_id or any(part in (".", "..") for part in PurePosixPath(clean_id).parts) or "/" in clean_id or "\\" in clean_id:
        raise _bad_request("invalid trash id")
    entry_dir = instance.root / TRASH_DIR / clean_id
    meta_path = entry_dir / "meta.json"
    content_path = entry_dir / "content.md"
    if not meta_path.is_file() or not content_path.is_file():
        raise _not_found(f"trash item not found: {trash_id}")
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise AtlasError(500, f"corrupt trash metadata: {exc}") from exc
    rel = _rel(meta.get("path") or "")
    _allowed_note_rel(rel)
    dest = _resolve_note(instance, rel)
    if dest.exists():
        raise _conflict(f"restore target already exists: {rel}")
    data = content_path.read_bytes()
    if len(data) > MAX_NOTE_BYTES:
        raise AtlasError(413, f"note exceeds {MAX_NOTE_BYTES} bytes")
    dest.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_bytes(dest, data)
    instance.index.update_note(rel, actor="user")
    _refresh_core(instance, rel)
    instance.append_log(
        "restore",
        f"trash/{clean_id} -> {rel}",
        core=core_of_path(rel) if core_of_path(rel) != CORE_DIR else None,
    )
    with contextlib.suppress(OSError):
        shutil.rmtree(entry_dir)
    payload = get_note(instance, rel)
    payload["restored"] = True
    payload["trash_id"] = clean_id
    return payload


def search_notes(
    instance: AtlasVault,
    query: str,
    *,
    core: Optional[str] = None,
    mode: str = "hybrid",
    limit: int = 8,
) -> dict[str, Any]:
    from atlas import service

    result = service.atlas_search(
        query,
        core=core or None,
        mode=mode or "hybrid",
        limit=limit or 8,
        vault=instance,
    )
    if not result.get("ok"):
        raise _bad_request(str(result.get("error") or "search failed"))
    return result


def complete_link(instance: AtlasVault, q: str, *, core: Optional[str] = None, limit: int = 20) -> dict[str, Any]:
    instance.index.sync()
    q_norm = (q or "").strip().casefold()
    metas = instance.index.all_note_meta()
    suggestions: list[dict[str, Any]] = []
    for meta in metas:
        path = meta["path"]
        name = PurePosixPath(path).name
        if name in {"LOG.md", "SCHEMA.md"}:
            continue
        if core and meta["core"] != core and meta["core"] != CORE_DIR:
            continue
        target = path.removesuffix(".md")
        title = meta.get("title") or PurePosixPath(path).stem
        hay = f"{target} {title}".casefold()
        if q_norm and q_norm not in hay:
            continue
        rank = 0 if q_norm and target.casefold().startswith(q_norm) else 1
        suggestions.append(
            {
                "path": path,
                "target": target,
                "title": title,
                "core": meta.get("core") or core_of_path(path),
                "rank": rank,
            }
        )
    suggestions.sort(key=lambda item: (item["rank"], item["target"]))
    return {"ok": True, "q": q or "", "core": core, "suggestions": suggestions[: max(1, min(int(limit or 20), 100))]}


def resolve_link(instance: AtlasVault, target: str, *, from_path: str = "") -> dict[str, Any]:
    src_rel = _rel(from_path) if from_path else ""
    if src_rel:
        _allowed_note_rel(src_rel)
    resolved = resolve_wikilink(instance.root, src_rel, target)
    return {
        "ok": True,
        "target": target,
        "from": src_rel,
        "resolved": bool(resolved),
        "path": resolved,
        "exists": bool(resolved and (instance.root / resolved).is_file()),
    }


def read_logs(instance: AtlasVault, *, core: str = CORE_DIR, limit: int = 100) -> dict[str, Any]:
    target = str(core or CORE_DIR).strip()
    if target != CORE_DIR:
        target = validate_slug(target)
        rel = f"{CORES_DIR}/{target}/LOG.md"
    else:
        rel = f"{CORE_DIR}/LOG.md"
    file_path = resolve_inside(instance.root, rel)
    lines: list[str] = []
    if file_path.is_file():
        lines = [line.rstrip("\n") for line in file_path.read_text(encoding="utf-8", errors="replace").splitlines() if line.strip()]
    try:
        limit_value = max(1, min(int(limit or 100), 1000))
    except (TypeError, ValueError):
        limit_value = 100
    return {
        "ok": True,
        "core": target,
        "path": rel,
        "lines": lines[-limit_value:],
        "total_lines": len(lines),
        "stage": "atlas",
    }


def _scan_job_copy(job: dict[str, Any]) -> dict[str, Any]:
    copy = dict(job)
    copy.pop("thread", None)
    return copy


def start_scan_job(
    *,
    root_path: Optional[str] = None,
    slug: Optional[str] = None,
    force: bool = False,
    hermes_home: Optional[str] = None,
) -> dict[str, Any]:
    job_id = uuid.uuid4().hex
    record: dict[str, Any] = {
        "id": job_id,
        "job_id": job_id,
        "status": "queued",
        "root_path": root_path,
        "slug": slug,
        "force": bool(force),
        "started_at": utc_now_iso(),
        "finished_at": None,
        "result": None,
        "error": None,
    }
    with _SCAN_JOBS_LOCK:
        if len(SCAN_JOBS) >= 100:
            for stale in sorted(SCAN_JOBS, key=lambda key: str(SCAN_JOBS[key].get("started_at") or ""))[:20]:
                SCAN_JOBS.pop(stale, None)
        SCAN_JOBS[job_id] = record

    def _run() -> None:
        with _SCAN_JOBS_LOCK:
            record["status"] = "running"
        try:
            from atlas import onboard

            result = onboard.scan_project(
                root_path,
                slug=slug,
                force=force,
                hermes_home=hermes_home,
            )
            with _SCAN_JOBS_LOCK:
                record["result"] = result
                record["status"] = "done" if result.get("ok") else "error"
                if not result.get("ok"):
                    record["error"] = str(result.get("error") or "scan failed")
        except Exception as exc:
            with _SCAN_JOBS_LOCK:
                record["status"] = "error"
                record["error"] = str(exc)
        finally:
            with _SCAN_JOBS_LOCK:
                record["finished_at"] = utc_now_iso()

    thread = threading.Thread(target=_run, name=f"atlas-scan-{job_id[:8]}", daemon=True)
    record["thread"] = thread
    thread.start()
    return {"ok": True, "job_id": job_id, "status": "running"}


def scan_job_status(job_id: str) -> dict[str, Any]:
    with _SCAN_JOBS_LOCK:
        job = SCAN_JOBS.get(str(job_id or "").strip())
        if job is None:
            raise _not_found(f"scan job not found: {job_id}")
        return {"ok": True, **_scan_job_copy(job)}
