"""Deterministic project onboarding for the Archive (0 LLM tokens).

``scan_project`` builds/refreshes ``ARCHITECTURE.md`` (via ``archive.arch_tool``)
and a sub-core's base cards from it plus manifests/README/entry points only:
an overview concept, up to 15 top-level module entity cards and one global
architecture pattern.  Existing ``reviewed: true`` notes are never touched,
even with ``force=True``.
"""

from __future__ import annotations

import os
from pathlib import Path, PurePosixPath
from typing import Any, Optional

from archive import arch_tool
from archive.resolve import resolve_active_core, resolve_location
from archive.vault import (
    ArchiveVault,
    dump_frontmatter,
    parse_frontmatter,
    slugify,
    utc_now_iso,
    validate_slug,
)

MAX_MODULE_CARDS = 15
CONTAINER_DIRS = frozenset(
    {"src", "lib", "app", "apps", "packages", "modules", "crates", "cmd", "internal", "pkg", "core"}
)
README_NAMES = ("README.md", "Readme.md", "readme.md", "README.MD")
GLOBAL_PATTERN_PATH = "_core/patterns/project-architecture.md"
OVERVIEW_CARD = "wiki/concepts/project-overview.md"


def _as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "y"}


def _readme_summary(root: Path) -> str:
    for name in README_NAMES:
        path = root / name
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")[:4000]
        except OSError:
            return ""
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        if not lines:
            return ""
        summary: list[str] = []
        for line in lines:
            if line.startswith("#"):
                continue
            summary.append(line)
            if len(" ".join(summary)) > 400:
                break
        return " ".join(summary)[:400]
    return ""


def _architecture_facts(text: str) -> dict[str, Any]:
    facts: dict[str, Any] = {"stack": [], "entry_points": [], "commit": "", "generated_at": ""}
    section = ""
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("- commit:"):
            facts["commit"] = line.split(":", 1)[1].strip()
        elif line.startswith("- generated_at:"):
            facts["generated_at"] = line.split(":", 1)[1].strip()
        elif line == "## Stack overview":
            section = "stack"
        elif line == "## Entry points":
            section = "entry_points"
        elif line.startswith("## "):
            section = ""
        elif section in ("stack", "entry_points") and line.startswith("- "):
            facts[section].append(line[2:].strip())
    return facts


def _module_groups(files: dict[str, Any]) -> list[tuple[str, list[str]]]:
    groups: dict[str, list[str]] = {}
    for raw_path in sorted(files):
        path = str(raw_path)
        parts = PurePosixPath(path).parts
        if len(parts) < 2:
            continue
        if parts[0] in CONTAINER_DIRS and len(parts) >= 3:
            key = parts[1]
        else:
            key = parts[0]
        groups.setdefault(key, []).append(path)
    ordered = sorted(groups.items(), key=lambda item: (-len(item[1]), item[0]))
    return ordered[:MAX_MODULE_CARDS]


def _existing_meta(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        meta, _ = parse_frontmatter(path.read_text(encoding="utf-8", errors="replace"))
        return meta
    except OSError:
        return {}


def _write_card(
    vault: ArchiveVault,
    rel: str,
    *,
    title: str,
    note_type: str,
    core: str,
    tags: list[str],
    links: list[str],
    body: str,
    source_session: str,
    commit: str,
) -> tuple[str, str]:
    """Create/update one auto-generated card. Returns (status, path)."""
    target = vault.root / rel
    existing_meta = _existing_meta(target)
    if existing_meta:
        if _as_bool(existing_meta.get("reviewed")):
            return "skipped", rel
        if not _as_bool(existing_meta.get("auto_generated")):
            return "skipped", rel
        updated = str(existing_meta.get("updated") or "") or utc_now_iso()
    else:
        updated = utc_now_iso()
    note_meta: dict[str, Any] = {
        "id": f"{core}/{PurePosixPath(rel).stem}",
        "title": title,
        "type": note_type,
        "core": core,
        "tags": tags,
        "links": links,
        "reviewed": False,
        "source_session": source_session,
        "commit": commit.lstrip("-").strip(),
        "updated": updated,
        "auto_generated": True,
    }
    content = dump_frontmatter(note_meta) + body.rstrip() + "\n"
    if target.is_file():
        try:
            if target.read_text(encoding="utf-8", errors="replace") == content:
                return "unchanged", rel
        except OSError:
            pass
        note_meta["updated"] = utc_now_iso()
        content = dump_frontmatter(note_meta) + body.rstrip() + "\n"
        vault.write_note(rel, content, log_action="onboard-update", log_detail=rel)
        return "updated", rel
    vault.write_note(rel, content, log_action="onboard-create", log_detail=rel)
    return "created", rel


def _write_global_pattern(vault: ArchiveVault, *, source_session: str = "") -> str:
    registry = vault.registry_rows()
    links: list[str] = []
    lines = [
        "# Project architecture pattern",
        "",
        "Shared navigation note for project sub-cores (auto-generated by archive onboard).",
        "",
        "## Project overviews",
        "",
    ]
    for slug in sorted(registry):
        root = registry[slug].get("root") or ""
        overview = f"cores/{slug}/wiki/concepts/project-overview.md"
        if not (vault.root / overview).is_file():
            continue
        links.append(f"{slug}/wiki/concepts/project-overview")
        lines.append(f"- [[{slug}/wiki/concepts/project-overview|{registry[slug].get('name') or slug}]] — {root}")
    if not links:
        lines.append("- No project overviews yet.")
    existing = _existing_meta(vault.root / GLOBAL_PATTERN_PATH)
    if existing and (_as_bool(existing.get("reviewed")) or not _as_bool(existing.get("auto_generated"))):
        return "skipped"
    updated = str(existing.get("updated") or "") or utc_now_iso()
    meta = {
        "id": "_core/patterns/project-architecture",
        "title": "Project architecture pattern",
        "type": "pattern",
        "core": "_core",
        "tags": ["architecture", "auto"],
        "links": links,
        "reviewed": False,
        "source_session": source_session,
        "commit": "",
        "updated": updated,
        "auto_generated": True,
    }
    content = dump_frontmatter(meta) + "\n".join(lines).rstrip() + "\n"
    target = vault.root / GLOBAL_PATTERN_PATH
    if target.is_file():
        try:
            if target.read_text(encoding="utf-8", errors="replace") == content:
                return "unchanged"
        except OSError:
            pass
        vault.write_note(GLOBAL_PATTERN_PATH, content, log_action="onboard-update", log_detail=GLOBAL_PATTERN_PATH)
        return "updated"
    vault.write_note(GLOBAL_PATTERN_PATH, content, log_action="onboard-create", log_detail=GLOBAL_PATTERN_PATH)
    return "created"


def _project_unchanged(root: Path, vault: ArchiveVault, slug: str) -> bool:
    """Cheap stat/walk idempotence check against the core's scan cache."""
    cache = vault.read_scan_cache(slug)
    if not cache:
        return False
    recorded_root = str(cache.get("root") or "")
    if not recorded_root or os.path.normcase(os.path.abspath(recorded_root)) != os.path.normcase(
        os.path.abspath(str(root))
    ):
        return False
    arch_path = root / "ARCHITECTURE.md"
    if not arch_path.is_file():
        return False
    try:
        arch_sha = arch_tool.sha256_bytes(arch_path.read_bytes())
    except OSError:
        return False
    if cache.get("architecture_sha256") != arch_sha:
        return False
    if not (vault.root / "cores" / slug / OVERVIEW_CARD).is_file():
        return False
    cached_files = cache.get("files") or {}
    if not isinstance(cached_files, dict):
        return False
    matcher, _ = arch_tool.load_excludes(root)
    seen: set[str] = set()
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        rel_dir = Path(dirpath).relative_to(root).as_posix()
        rel_dir = "" if rel_dir == "." else rel_dir
        kept: list[str] = []
        for name in sorted(dirnames):
            rel = f"{rel_dir}/{name}" if rel_dir else name
            full = Path(dirpath) / name
            if full.is_symlink() or arch_tool._is_junction(full):
                continue
            if not arch_tool.is_included(rel, matcher, is_dir=True):
                continue
            kept.append(name)
        dirnames[:] = kept
        for name in sorted(filenames):
            rel = f"{rel_dir}/{name}" if rel_dir else name
            full = Path(dirpath) / name
            if full.is_symlink() or arch_tool._is_junction(full):
                continue
            if rel == "ARCHITECTURE.md" or not arch_tool.is_included(rel, matcher):
                continue
            seen.add(rel)
            entry = cached_files.get(rel)
            if not isinstance(entry, dict):
                return False
            try:
                stat = full.stat()
            except OSError:
                return False
            if int(entry.get("bytes", -1)) != int(stat.st_size):
                return False
            recorded_mtime = entry.get("mtime")
            if recorded_mtime is not None and abs(float(recorded_mtime) - float(stat.st_mtime)) > 1e-6:
                return False
    return seen == set(cached_files)


def _git_head_value(root: Path) -> str:
    try:
        from archive.resolve import _git_head

        return str(_git_head(root) or "")
    except Exception:
        return ""


def _git_head_changed(root: Path, cache: dict[str, Any]) -> bool:
    head = _git_head_value(root)
    cached = str((cache or {}).get("commit") or "")
    return bool(head and cached and cached != "unknown" and head != cached)


def project_drift(
    root: str | Path,
    vault: ArchiveVault,
    slug: str,
) -> dict[str, Any]:
    """Cheap (0-LLM) check: git HEAD or manifest/module hashes vs .scan_cache.json."""
    root_path = Path(root).expanduser()
    if not root_path.is_dir():
        return {"changed": False, "reason": "root_missing"}
    cache = vault.read_scan_cache(slug)
    if not isinstance(cache, dict) or not cache:
        return {"changed": True, "reason": "missing_scan_cache"}
    recorded_root = str(cache.get("root") or "")
    if recorded_root and os.path.normcase(os.path.abspath(recorded_root)) != os.path.normcase(os.path.abspath(str(root_path))):
        return {"changed": True, "reason": "root_changed"}
    head = _git_head_value(root_path)
    cached_commit = str(cache.get("commit") or "")
    if head and cached_commit and cached_commit != "unknown" and head != cached_commit:
        return {"changed": True, "reason": "git_head", "head": head, "cached_commit": cached_commit}
    if not _project_unchanged(root_path, vault, slug):
        return {"changed": True, "reason": "files_changed", "head": head}
    return {"changed": False, "reason": "unchanged", "head": head}


def _archive_missing_module_cards(
    vault: ArchiveVault,
    core_slug: str,
    current_module_rels: set[str],
    *,
    commit: str = "",
) -> list[str]:
    """Mark auto_generated module cards whose module vanished as status: archived."""
    archived: list[str] = []
    entities_dir = vault.root / "cores" / core_slug / "wiki" / "entities"
    if not entities_dir.is_dir():
        return archived
    for path in sorted(entities_dir.glob("*.md")):
        rel = path.relative_to(vault.root).as_posix()
        if rel in current_module_rels:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        meta, body = parse_frontmatter(text)
        if not _as_bool(meta.get("auto_generated")):
            continue
        tags = meta.get("tags")
        if isinstance(tags, list) and "module" not in [str(tag) for tag in tags]:
            continue
        if _as_bool(meta.get("reviewed")):
            continue
        if str(meta.get("status") or "").strip().lower() == "archived":
            continue
        meta["status"] = "archived"
        meta["updated"] = utc_now_iso()
        if commit:
            meta["commit"] = commit.lstrip("-").strip()
        content = dump_frontmatter(meta) + body.rstrip() + "\n"
        vault.write_note(rel, content, log_action="evolve-archive-card", log_detail=f"{rel} module disappeared")
        archived.append(rel)
    if archived:
        vault.append_log(
            "self_heal_archive",
            f"slug={core_slug} archived={len(archived)} paths={','.join(archived[:8])}",
            core=core_slug,
            actor="librarian",
        )
    return archived


def self_heal_project(
    slug: str,
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> dict[str, Any]:
    """Quietly refresh a project core when git HEAD/files drifted (0 LLM tokens)."""
    instance = vault or ArchiveVault(hermes_home=hermes_home)
    instance.init()
    try:
        core_slug = validate_slug(str(slug or "").strip())
    except ValueError as exc:
        return {"ok": False, "slug": str(slug), "changed": False, "error": str(exc)}
    if core_slug == "_core":
        return {"ok": True, "slug": "_core", "changed": False, "status": "skipped"}
    row = instance.registry_rows().get(core_slug) or {}
    root = str(row.get("root") or "")
    if not root or not Path(root).expanduser().is_dir():
        return {"ok": True, "slug": core_slug, "changed": False, "status": "skipped"}
    drift = project_drift(root, instance, core_slug)
    if not drift.get("changed"):
        return {"ok": True, "slug": core_slug, "changed": False, "status": "up_to_date", "drift": drift}
    result = scan_project(
        root,
        slug=core_slug,
        force=False,
        hermes_home=hermes_home,
        vault=instance,
    )
    return {
        **result,
        "self_heal": True,
        "changed": True,
        "drift": drift,
        "status": result.get("status") if result.get("ok") else "error",
    }


def self_heal_projects(
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> dict[str, dict[str, Any]]:
    """Run self-heal for every registered project core with an existing root."""
    instance = vault or ArchiveVault(hermes_home=hermes_home)
    instance.init()
    results: dict[str, dict[str, Any]] = {}
    for slug, row in sorted(instance.registry_rows().items()):
        root = str((row or {}).get("root") or "")
        if not root or not Path(root).expanduser().is_dir():
            continue
        results[slug] = self_heal_project(slug, hermes_home=hermes_home, vault=instance)
    return results


def scan_project(
    root_path: Optional[str | Path] = None,
    *,
    slug: Optional[str] = None,
    force: bool = False,
    exclude_git: bool = True,
    session_id: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
) -> dict[str, Any]:
    """Deterministically onboard a project into the Archive."""
    instance = vault or ArchiveVault(hermes_home=hermes_home)
    instance.init()
    active = None
    if root_path is None:
        active = resolve_active_core(
            session_id=session_id,
            hermes_home=hermes_home,
            vault=instance,
            cwd=cwd,
            git_repo_root=git_repo_root,
        )
        if active and active.get("root"):
            root = Path(active["root"]).expanduser().resolve()
        elif cwd:
            root = Path(cwd).expanduser().resolve()
        else:
            return {"ok": False, "error": "no project root found; pass a path or run inside a project session"}
    else:
        root = Path(root_path).expanduser().resolve()
    if not root.is_dir():
        return {"ok": False, "error": f"project root is not a directory: {root}"}
    location = resolve_location(cwd=str(root), hermes_home=hermes_home) or {}
    if slug:
        core_slug = validate_slug(slugify(slug))
    elif location.get("slug"):
        core_slug = validate_slug(str(location["slug"]))
    elif active and active.get("slug") and active.get("root") and Path(active["root"]).resolve() == root:
        core_slug = str(active["slug"])
    else:
        core_slug = slugify(root.name)
    display_name = str(location.get("name") or (active or {}).get("name") or root.name or core_slug)
    project_id = str(location.get("project_id") or (active or {}).get("project_id") or "")
    core_existed = instance.core_exists(core_slug)
    if (
        not force
        and core_existed
        and _project_unchanged(root, instance, core_slug)
        and not _git_head_changed(root, instance.read_scan_cache(core_slug) or {})
    ):
        stats = instance.index.core_stats().get(core_slug, {})
        registry = instance.registry_rows().get(core_slug, {})
        return {
            "ok": True,
            "status": "up_to_date",
            "slug": core_slug,
            "root": str(root),
            "architecture_path": str(root / "ARCHITECTURE.md"),
            "core_dir": str(instance.root / "cores" / core_slug),
            "cards_created": 0,
            "cards_updated": 0,
            "cards_unchanged": 0,
            "cards_skipped": 0,
            "notes_total": int(stats.get("notes") or 0),
            "links_total": int(stats.get("links") or 0),
            "architecture_updated": False,
            "hint": "Run the archive-onboard skill to deepen the graph with entities, decisions and gotchas.",
            "registry": registry,
        }

    arch_result = arch_tool.generate_architecture(
        root,
        archive_root=instance.root,
        slug=core_slug,
        exclude_git=exclude_git,
        generated_at=None,
    )
    instance.ensure_core(
        core_slug,
        name=display_name,
        root=str(root),
        project_id=project_id,
        register=True,
    )
    arch_text = (root / "ARCHITECTURE.md").read_text(encoding="utf-8", errors="replace")
    facts = _architecture_facts(arch_text)
    cache = instance.read_scan_cache(core_slug) or {}
    raw_files = cache.get("files")
    files: dict[str, Any] = raw_files if isinstance(raw_files, dict) else {}
    modules = _module_groups(files)
    readme = _readme_summary(root)
    source_session = str(session_id or "")
    commit = str(arch_result.get("commit") or facts.get("commit") or "")
    overview_links = [f"{core_slug}/wiki/entities/{slugify(name)}" for name, _ in modules]
    overview_links.append("_core/patterns/project-architecture")
    module_links = [f"{core_slug}/wiki/concepts/project-overview", "_core/patterns/project-architecture"]
    counts = {"created": 0, "updated": 0, "unchanged": 0, "skipped": 0}
    skipped_paths: list[str] = []

    def record(status: str, rel: str) -> None:
        counts[status] += 1
        if status == "skipped":
            skipped_paths.append(rel)

    overview_lines = [
        f"# Project overview: {display_name}",
        "",
        readme or f"Auto-generated overview of `{display_name}` from ARCHITECTURE.md.",
        "",
        "## Stack",
        "",
        *(f"- {line}" for line in facts.get("stack") or ["No supported manifest detected."]),
        "",
        "## Entry points",
        "",
        *(f"- {line}" for line in facts.get("entry_points") or ["None matched standard entry-point names."]),
        "",
        "## Modules",
        "",
    ]
    for name, module_files in modules:
        overview_lines.append(
            f"- [[{core_slug}/wiki/entities/{slugify(name)}|{name}]] — {len(module_files)} files"
        )
    if not modules:
        overview_lines.append("- No top-level module directories found.")
    overview_lines.extend(
        [
            "",
            f"Architecture: `{root / 'ARCHITECTURE.md'}` (see [[_core/patterns/project-architecture]]).",
        ]
    )
    status, rel = _write_card(
        instance,
        f"cores/{core_slug}/{OVERVIEW_CARD}",
        title=f"Project overview: {display_name}",
        note_type="concept",
        core=core_slug,
        tags=["overview", "auto"],
        links=overview_links,
        body="\n".join(overview_lines),
        source_session=source_session,
        commit=commit,
    )
    record(status, rel)

    current_module_rels = {
        f"cores/{core_slug}/wiki/entities/{slugify(name)}.md" for name, _ in modules
    }
    for name, module_files in modules:
        module_slug = slugify(name)
        sample = "\n".join(f"- `{path}`" for path in module_files[:12])
        body = (
            f"# Module: {name}\n\n"
            f"Auto-generated from ARCHITECTURE.md tree ({len(module_files)} files).\n\n"
            f"{sample}\n\n"
            f"See [[{core_slug}/wiki/concepts/project-overview]] and [[_core/patterns/project-architecture]].\n"
        )
        status, rel = _write_card(
            instance,
            f"cores/{core_slug}/wiki/entities/{module_slug}.md",
            title=f"Module: {name}",
            note_type="entity",
            core=core_slug,
            tags=["module", "auto"],
            links=module_links,
            body=body,
            source_session=source_session,
            commit=commit,
        )
        record(status, rel)

    archived_cards = _archive_missing_module_cards(
        instance, core_slug, current_module_rels, commit=commit
    )
    instance.refresh_core_index(
        core_slug,
        name=display_name,
        root=root,
        project_id=project_id,
        architecture_path=str(root / "ARCHITECTURE.md"),
    )
    stats = instance.index.core_stats().get(core_slug, {})
    notes_total = int(stats.get("notes") or 0)
    instance.update_core_registry(
        core_slug,
        name=display_name,
        root=str(root),
        project_id=project_id,
        notes_count=notes_total,
        architecture_path=str(root / "ARCHITECTURE.md"),
    )
    _write_global_pattern(instance, source_session=source_session)
    instance.append_log(
        "scan",
        f"slug={core_slug} root={root} cards_created={counts['created']} "
        f"cards_updated={counts['updated']} cards_skipped={counts['skipped']} notes={notes_total}",
        core=core_slug,
    )
    instance.index.update_note(f"cores/{core_slug}/INDEX.md")
    status_value = "created" if not core_existed else "updated"
    return {
        "ok": True,
        "status": status_value,
        "slug": core_slug,
        "name": display_name,
        "project_id": project_id,
        "root": str(root),
        "architecture_path": str(root / "ARCHITECTURE.md"),
        "core_dir": str(instance.root / "cores" / core_slug),
        "cards_created": counts["created"],
        "cards_updated": counts["updated"],
        "cards_unchanged": counts["unchanged"],
        "cards_skipped": counts["skipped"],
        "cards_archived": archived_cards,
        "skipped_paths": skipped_paths,
        "notes_total": notes_total,
        "links_total": int(stats.get("links") or 0),
        "architecture_updated": True,
        "hint": "Run the archive-onboard skill to deepen the graph with entities, decisions and gotchas.",
        "scan_cache": str(instance.scan_cache_path(core_slug)),
    }
