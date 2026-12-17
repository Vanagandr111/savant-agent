"""Read-only resolution of the active Archive sub-core for a session.

Order: session ``git_repo_root`` -> longest matching project folder/primary path
in the profile's ``projects.db`` -> session ``cwd`` -> project slug (or a
normalized folder name when no project row matches).  Nothing here writes to
``state.db`` or ``projects.db``.
"""

from __future__ import annotations

import contextlib
import os
import sqlite3
import tempfile
from pathlib import Path
from typing import Any, Optional

from archive.vault import ArchiveVault, sha256_bytes, slugify, validate_slug

REAL_PROJECT_MARKERS = (
    ".git",
    "package.json",
    "pyproject.toml",
    "Cargo.toml",
    "go.mod",
    "requirements.txt",
    "composer.json",
    "Gemfile",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
)
_UNSET = object()


def _norm_path(value: Optional[str | Path]) -> Optional[str]:
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    return os.path.normcase(os.path.normpath(os.path.abspath(os.path.expanduser(text))))


def _path_is_within(child: str, parent: str) -> bool:
    child_n = os.path.normcase(os.path.normpath(child))
    parent_n = os.path.normcase(os.path.normpath(parent))
    if child_n == parent_n:
        return True
    return child_n.startswith(parent_n.rstrip(os.sep) + os.sep)


def load_session_record(session_id: str, hermes_home: Optional[str | Path] = None) -> Optional[dict[str, Any]]:
    """Read ``cwd``, ``git_repo_root`` and ``project_id`` from the profile's state.db."""
    if not session_id:
        return None
    home = Path(hermes_home).expanduser() if hermes_home is not None else None
    if home is None:
        from hermes_constants import get_hermes_home

        home = Path(get_hermes_home())
    state_db = home / "state.db"
    if not state_db.is_file():
        return None
    try:
        from persistence_assembly import open_persistence_reader

        with open_persistence_reader(state_db) as store:
            record = store.sessions.get(session_id)
    except Exception:
        return None
    if record is None:
        return None
    return {
        "session_id": session_id,
        "cwd": getattr(record, "cwd", None),
        "git_repo_root": getattr(record, "git_repo_root", None),
        "project_id": getattr(record, "project_id", None),
    }


def load_projects(hermes_home: Optional[str | Path] = None) -> list[dict[str, Any]]:
    """Read the per-profile ``projects.db`` without creating or migrating it."""
    home = Path(hermes_home).expanduser() if hermes_home is not None else None
    if home is None:
        from hermes_constants import get_hermes_home

        home = Path(get_hermes_home())
    db_path = home / "projects.db"
    if not db_path.is_file():
        return []
    projects: list[dict[str, Any]] = []
    try:
        uri = db_path.resolve().as_uri() + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=5)
        conn.row_factory = sqlite3.Row
    except (sqlite3.Error, ValueError, OSError):
        return []
    try:
        proj_columns = {row[1] for row in conn.execute("PRAGMA table_info(projects)")}
        if not proj_columns:
            return []
        wanted = [c for c in ("id", "slug", "name", "primary_path", "archived") if c in proj_columns]
        rows = conn.execute(f"SELECT {', '.join(wanted)} FROM projects").fetchall()
        folders: dict[str, list[str]] = {}
        if conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_folders'"
        ).fetchone():
            for frow in conn.execute("SELECT project_id, path FROM project_folders"):
                if frow["path"]:
                    folders.setdefault(str(frow["project_id"]), []).append(str(frow["path"]))
        for row in rows:
            archived = bool(row["archived"]) if "archived" in proj_columns else False
            projects.append(
                {
                    "id": str(row["id"]),
                    "slug": str(row["slug"]),
                    "name": str(row["name"]),
                    "primary_path": str(row["primary_path"]) if "primary_path" in proj_columns and row["primary_path"] else None,
                    "archived": archived,
                    "folders": folders.get(str(row["id"]), []),
                }
            )
    except sqlite3.Error:
        return []
    finally:
        with contextlib.suppress(Exception):
            conn.close()
    return projects


def _project_paths(project: dict[str, Any]) -> list[str]:
    values: list[str] = []
    for path in [project.get("primary_path"), *project.get("folders", [])]:
        norm = _norm_path(path)
        if norm and norm not in values:
            values.append(norm)
    return values


def resolve_location(
    *,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
    project_id: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    projects: Optional[list[dict[str, Any]]] = None,
) -> Optional[dict[str, Any]]:
    """Map a session location to a project/core slug without writing anything."""
    repo_norm = _norm_path(git_repo_root)
    cwd_norm = _norm_path(cwd)
    if not repo_norm and not cwd_norm:
        return None
    projects_list = load_projects(hermes_home) if projects is None else projects

    project = None
    source = "fallback"
    matched_path: Optional[str] = None
    if project_id:
        project = next((p for p in projects_list if p.get("id") == project_id), None)
        if project is not None:
            source = "project_id"
    if project is None and project_id != "":
        target = repo_norm or cwd_norm
        best_len = -1
        if target:
            for candidate in projects_list:
                if candidate.get("archived"):
                    continue
                for path in _project_paths(candidate):
                    if _path_is_within(target, path) and len(path) > best_len:
                        project = candidate
                        matched_path = path
                        best_len = len(path)
            if project is not None:
                source = "project_path"
    if project is not None:
        slug = validate_slug(slugify(project.get("slug") or project.get("name") or "project"))
        root_path = matched_path or _norm_path(project.get("primary_path"))
        if root_path is None:
            paths = _project_paths(project)
            root_path = paths[0] if paths else (repo_norm or cwd_norm)
        return {
            "slug": slug,
            "name": project.get("name") or slug,
            "root": root_path,
            "project_id": project.get("id"),
            "source": source,
            "cwd": cwd_norm,
            "git_repo_root": repo_norm,
        }
    base = repo_norm or cwd_norm
    if not base:
        return None
    folder_name = Path(base).name or base
    slug = validate_slug(slugify(folder_name))
    return {
        "slug": slug,
        "name": folder_name,
        "root": base,
        "project_id": project_id or None,
        "source": "fallback",
        "cwd": cwd_norm,
        "git_repo_root": repo_norm,
    }


def is_real_project(cwd: Optional[str | Path]) -> bool:
    """True when *cwd* looks like a real project (and is not home/temp root)."""
    if cwd is None:
        return False
    try:
        path = Path(cwd).expanduser().resolve()
    except (OSError, RuntimeError):
        return False
    if not path.is_dir():
        return False
    home = Path.home().resolve()
    tmp_root = Path(tempfile.gettempdir()).resolve()
    if path == home or path == tmp_root or path.parent == path:
        return False
    hermes_dir = (home / ".hermes").resolve()
    if path == hermes_dir or hermes_dir in path.parents:
        return False
    return any((path / marker).exists() for marker in REAL_PROJECT_MARKERS)


def _git_head(root: Path) -> Optional[str]:
    try:
        import subprocess

        proc = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        head = proc.stdout.strip()
        return head if proc.returncode == 0 and head else None
    except Exception:
        return None


def architecture_status(project_root: Optional[str | Path], vault: ArchiveVault, slug: str) -> str:
    """``up to date`` | ``stale`` | ``missing`` for the core's ARCHITECTURE.md."""
    if not project_root:
        return "missing"
    root = Path(project_root)
    arch = root / "ARCHITECTURE.md"
    if not arch.is_file():
        return "missing"
    cache = vault.read_scan_cache(slug)
    if not cache:
        return "stale"
    try:
        arch_sha = sha256_bytes(arch.read_bytes())
    except OSError:
        return "stale"
    if cache.get("architecture_sha256") != arch_sha:
        return "stale"
    recorded_root = cache.get("root")
    if recorded_root and _norm_path(recorded_root) != _norm_path(root):
        return "stale"
    recorded_commit = cache.get("commit")
    if recorded_commit and recorded_commit != "unknown":
        head = _git_head(root)
        if head and head != recorded_commit:
            return "stale"
    return "up to date"


def resolve_active_core(
    session_id: Optional[str] = None,
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
    project_id: Any = _UNSET,
) -> Optional[dict[str, Any]]:
    """Resolve the active sub-core and its architecture status for a session."""
    record = load_session_record(session_id, hermes_home) if session_id else None
    eff_cwd = cwd if cwd is not None else (record or {}).get("cwd")
    eff_repo = git_repo_root if git_repo_root is not None else (record or {}).get("git_repo_root")
    eff_pid = project_id if project_id is not _UNSET else (record or {}).get("project_id")
    location = resolve_location(
        cwd=eff_cwd,
        git_repo_root=eff_repo,
        project_id=eff_pid,
        hermes_home=hermes_home,
    )
    if location is None:
        return None
    vault_instance = vault or ArchiveVault(hermes_home=hermes_home)
    slug = location["slug"]
    core_exists = vault_instance.core_exists(slug)
    core_dir = vault_instance.root / "cores" / slug
    arch_root = location.get("root")
    arch_path = Path(arch_root) / "ARCHITECTURE.md" if arch_root else None
    hint = ""
    if not core_exists and is_real_project(eff_cwd or eff_repo):
        hint = f"Archive: no core '{slug}' yet; run /archive scan to index this project."
    return {
        **location,
        "core_exists": core_exists,
        "core_dir": str(core_dir),
        "core_index": str(core_dir / "INDEX.md"),
        "architecture_path": str(arch_path) if arch_path else None,
        "architecture_status": architecture_status(arch_root, vault_instance, slug) if core_exists else "missing",
        "hint": hint,
        "vault_root": str(vault_instance.root),
    }
