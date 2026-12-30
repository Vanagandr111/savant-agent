"""Local Atlas vault: ``_core`` + ``cores/<slug>`` utilities.

All filesystem access goes through :func:`resolve_inside` (fail-closed path
validation) and :func:`atomic_write_text` under a cross-process lock.  The vault
is self-contained: plain Markdown files plus a SQLite index; nothing here
touches a user's git tree.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import tempfile
import threading
import time
from datetime import datetime, timezone, UTC
from pathlib import Path, PurePosixPath
from typing import Any, Iterator, Optional

from hermes_constants import get_hermes_home

from atlas import ATLAS_SCHEMA_VERSION

CORE_DIR = "_core"
CORES_DIR = "cores"
TRASH_DIR = ".trash"
WIKI_SUBDIRS = ("entities", "decisions", "gotchas", "concepts")
GA_DIRS = ("identity", "patterns")
LOG_HEADER = "# Atlas Log\n\n"
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
WIKILINK_RE = re.compile(r"\[\[([^\[\]\n]+)\]\]")
FENCED_CODE_RE = re.compile(r"```.*?```|~~~.*?~~~", re.DOTALL)
INLINE_CODE_RE = re.compile(r"`[^`\n]*`")
CORES_BLOCK_START = "<!-- atlas:cores:start -->"
CORES_BLOCK_END = "<!-- atlas:cores:end -->"

SCHEMA_MD = f"""# Atlas Schema (v{ATLAS_SCHEMA_VERSION})

The Atlas is a local Obsidian-style Markdown vault with two levels:

- `_core/` - the main core: global notes, routing index and journal.
- `cores/<slug>/` - isolated sub-cores, one per project or domain.

## Layout

```
_core/
  SCHEMA.md
  INDEX.md            master registry of sub-cores + global nodes
  LOG.md              append-only journal
  identity/           global identity notes
  patterns/           global reusable patterns
cores/<slug>/
  INDEX.md            sub-core table of contents
  LOG.md              append-only journal
  raw/                source material and checkpoints (not indexed as notes)
  wiki/
    entities/         people, modules, services, objects
    decisions/        decisions and rationale
    gotchas/          traps, failures, constraints
    concepts/         definitions and mental models
```

## Frontmatter

Every Markdown note may start with a YAML-like frontmatter block:

```yaml
---
id: unique-id
type: entity
core: <slug>
tags: [tag-one, tag-two]
links: [cores/<slug>/wiki/entities/other.md]
reviewed: false
source_session: <session-id>
commit: <git-commit>
updated: 2026-01-01T00:00:00Z
---
```

Required semantic fields: `id`, `type`, `core`, `tags`, `links`, `reviewed`,
`source_session`, `commit`, `updated`.  Missing fields are tolerated and
derived; `reviewed: true` marks human/curator-approved notes that automated
writers must not overwrite silently.

## Links

Wikilinks connect notes across cores:

- `[[_core/patterns/foo]]` - a note in the main core.
- `[[<slug>/wiki/entities/bar|Display text]]` - a note in a sub-core.
- `[[cores/<slug>/wiki/decisions/baz]]` - an explicit vault-relative path.
- An optional `#anchor` is ignored for resolution; `|alias` is display text.

Resolution order: explicit path, core-qualified path, same-core path (including
`wiki/<kind>/<name>`), then `_core`.  A link that resolves to no existing note
is recorded as unresolved in the graph index.
"""

CORE_INDEX_TEMPLATE = """# Atlas Core Index

Master registry of sub-cores and global nodes.  Default working context is the
main core plus the active sub-core.

## Cores

{start}
| slug | name | root | project_id | updated | notes | architecture |
|------|------|------|------------|---------|-------|--------------|
{end}

## Global nodes

- identity/ - global identity notes
- patterns/ - global reusable patterns
"""

CORE_SUB_INDEX_TEMPLATE = """# Core: {name} ({slug})

- slug: {slug}
- root: {root}
- project_id: {project_id}

## Contents

Add entity, decision, gotcha and concept notes under `wiki/`.
"""


# ---------------------------------------------------------------------------
# Root / path helpers
# ---------------------------------------------------------------------------

def _merge_move_legacy(src: Path, dst: Path) -> None:
    """Move entries from legacy ``archive/`` into ``atlas/`` without overwriting existing files."""
    dst.mkdir(parents=True, exist_ok=True)
    for child in src.iterdir():
        if child.is_symlink():
            continue
        target = dst / child.name
        if child.is_dir():
            _merge_move_legacy(child, target)
        elif not target.exists():
            child.replace(target)
        else:
            legacy_copy = dst / f"{child.stem}.legacy{child.suffix}"
            if not legacy_copy.exists():
                child.replace(legacy_copy)
            else:
                child.unlink()
    try:
        src.rmdir()
    except OSError:
        pass


def migrate_legacy_vault_dir(home: str | Path) -> Optional[Path]:
    """One-time move of the old legacy archive vault dir into ``<HERMES_HOME>/atlas``."""
    home_path = Path(home).expanduser()
    legacy = home_path / "archive"
    target = home_path / "atlas"
    if not legacy.is_dir() or legacy.is_symlink():
        return None
    if not target.exists():
        try:
            legacy.replace(target)
            return target
        except OSError:
            pass
    _merge_move_legacy(legacy, target)
    return target


def atlas_root(hermes_home: Optional[str | Path] = None) -> Path:
    """``<HERMES_HOME>/atlas`` for *hermes_home* or the active profile."""
    home = Path(hermes_home).expanduser() if hermes_home is not None else get_hermes_home()
    home_path = Path(home)
    migrate_legacy_vault_dir(home_path)
    return home_path / "atlas"


def utc_now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256_text(text: str) -> str:
    import hashlib

    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_bytes(data: bytes) -> str:
    import hashlib

    return hashlib.sha256(data).hexdigest()


def slugify(name: str) -> str:
    """Normalize a project/domain name into a valid core slug."""
    text = str(name or "").strip().replace("\\", "/").rstrip("/")
    base = text.rsplit("/", 1)[-1]
    slug = re.sub(r"[^a-z0-9]+", "-", base.lower()).strip("-_")
    return slug[:64].strip("-_") or "project"


def validate_slug(slug: str) -> str:
    value = str(slug or "").strip()
    if not SLUG_RE.fullmatch(value):
        raise ValueError(f"invalid core slug: {slug!r}")
    return value


def _is_link_like(path: Path) -> bool:
    try:
        if path.is_symlink():
            return True
        is_junction = getattr(path, "is_junction", None)
        if callable(is_junction) and is_junction():
            return True
    except OSError:
        return True
    return False


def resolve_inside(root: Path, rel: str | Path) -> Path:
    """Return ``root/rel`` after fail-closed validation.

    Rejects absolute paths, drive letters, ``..`` components, symlinks and
    junctions anywhere below *root*, and any resolved path escaping *root*.
    """
    root = Path(root)
    raw = str(rel).replace("\\", "/")
    if not raw or raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        raise ValueError(f"path must be relative inside the atlas: {rel!r}")
    pure = PurePosixPath(raw)
    parts = [part for part in pure.parts if part not in ("", ".")]
    if not parts or any(part == ".." for part in parts):
        raise ValueError(f"unsafe atlas path: {rel!r}")
    candidate = root.joinpath(*parts)
    current = root
    for part in parts:
        current = current / part
        if current.exists() or _is_link_like(current):
            if _is_link_like(current):
                raise ValueError(f"symlinks are not allowed in atlas paths: {rel!r}")
    resolved_root = root.resolve(strict=False)
    resolved = candidate.resolve(strict=False)
    if os.path.normcase(str(resolved)) != os.path.normcase(str(resolved_root)):
        if not os.path.normcase(str(resolved)).startswith(
            os.path.normcase(str(resolved_root)).rstrip(os.sep) + os.sep
        ):
            raise ValueError(f"path escapes the atlas root: {rel!r}")
    return candidate


def note_rel_from_atlas(rel: str) -> str:
    """Normalize a vault-relative path to POSIX form."""
    return PurePosixPath(str(rel).replace("\\", "/")).as_posix()


def core_of_path(rel: str) -> str:
    parts = PurePosixPath(str(rel)).parts
    if len(parts) >= 2 and parts[0] == CORE_DIR:
        return CORE_DIR
    if len(parts) >= 3 and parts[0] == CORES_DIR:
        return parts[1]
    if parts:
        return "root"
    return "root"


# ---------------------------------------------------------------------------
# Locking + atomic writes
# ---------------------------------------------------------------------------

_THREAD_LOCKS: dict[str, threading.RLock] = {}
_THREAD_LOCKS_GUARD = threading.Lock()
_LOCK_DEPTH = threading.local()


def _thread_lock(key: str) -> threading.RLock:
    with _THREAD_LOCKS_GUARD:
        lock = _THREAD_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _THREAD_LOCKS[key] = lock
        return lock


@contextlib.contextmanager
def file_lock(lock_path: Path, timeout: float = 15.0) -> Iterator[None]:
    """Thread + cross-process exclusive lock (reentrant on one thread)."""
    lock_path = Path(lock_path)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    key = os.path.normcase(str(lock_path.resolve(strict=False)))
    depths: dict[str, int] | None = getattr(_LOCK_DEPTH, "depths", None)
    if depths is None:
        depths = {}
        _LOCK_DEPTH.depths = depths
    tlock = _thread_lock(key)
    tlock.acquire()
    if depths.get(key, 0) > 0:
        depths[key] += 1
        try:
            yield
        finally:
            depths[key] -= 1
            tlock.release()
        return
    handle = None
    try:
        handle = open(lock_path, "a+b")
        if os.name == "nt":
            import msvcrt

            if handle.seek(0, 2) == 0:
                handle.write(b"\0")
                handle.flush()
            handle.seek(0)
            deadline = time.monotonic() + timeout
            while True:
                try:
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"timed out waiting for atlas lock {lock_path}")
                    time.sleep(0.05)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        depths[key] = 1
        yield
    finally:
        depths.pop(key, None)
        if handle is not None:
            try:
                if os.name == "nt":
                    import msvcrt

                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
            handle.close()
        tlock.release()


def atomic_write_text(path: str | Path, content: str, *, encoding: str = "utf-8") -> None:
    """Write text atomically: temp file in the same directory, fsync, replace."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding=encoding, newline="\n") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, target)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


def atomic_write_bytes(path: str | Path, data: bytes) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, target)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


# ---------------------------------------------------------------------------
# Frontmatter / links
# ---------------------------------------------------------------------------

def _parse_scalar(value: str) -> Any:
    value = value.strip()
    if value == "":
        return ""
    if value.startswith('"') and value.endswith('"') and len(value) >= 2:
        # ``_fm_value`` encodes strings with json.dumps; decode escapes so a Windows
        # path (D:\\projects\\...) reads back as one backslash, not doubled every write.
        try:
            decoded = json.loads(value)
            if isinstance(decoded, str):
                return decoded
        except ValueError:
            pass
        return value[1:-1]
    if value.startswith("'") and value.endswith("'") and len(value) >= 2:
        return value[1:-1]
    low = value.lower()
    if low in {"true", "yes"}:
        return True
    if low in {"false", "no"}:
        return False
    if low in {"null", "~"}:
        return None
    if value.startswith("[") and value.endswith("]"):
        inner = value[1:-1].strip()
        if not inner:
            return []
        return [_parse_scalar(part.strip()) for part in inner.split(",")]
    if re.fullmatch(r"-?\d+", value):
        with contextlib.suppress(ValueError):
            return int(value)
    return value


def split_frontmatter(text: str) -> tuple[str, str]:
    text = text.removeprefix("\ufeff")
    lines = text.splitlines(keepends=True)
    if lines and lines[0].strip() == "---":
        for i in range(1, len(lines)):
            if lines[i].strip() in ("---", "..."):
                return "".join(lines[1:i]), "".join(lines[i + 1 :])
    return "", text


def parse_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    fm_text, body = split_frontmatter(text)
    meta: dict[str, Any] = {}
    if not fm_text.strip():
        return meta, body
    current_key: Optional[str] = None
    for raw_line in fm_text.splitlines():
        if not raw_line.strip() or raw_line.lstrip().startswith("#"):
            continue
        if raw_line.startswith((" ", "\t")):
            stripped = raw_line.strip()
            if current_key and stripped.startswith("- "):
                if not isinstance(meta.get(current_key), list):
                    meta[current_key] = []
                meta[current_key].append(_parse_scalar(stripped[2:].strip()))
            continue
        key, sep, value = raw_line.partition(":")
        if not sep:
            continue
        key = key.strip()
        current_key = key
        if value.strip() == "":
            meta[key] = []
        else:
            meta[key] = _parse_scalar(value)
    return meta, body


def _first_heading(body: str) -> str:
    for line in body.splitlines():
        stripped = line.strip()
        if stripped.startswith("#"):
            return stripped.lstrip("#").strip()[:200]
    return ""


def note_title(meta: dict[str, Any], path: str, body: str) -> str:
    title = meta.get("title")
    if isinstance(title, str) and title.strip():
        return title.strip()[:200]
    heading = _first_heading(body)
    if heading:
        return heading
    return PurePosixPath(path).stem


def _fm_value(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return '""'
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(json.dumps(str(item), ensure_ascii=False) for item in value) + "]"
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    return json.dumps(str(value), ensure_ascii=False)


def dump_frontmatter(meta: dict[str, Any]) -> str:
    """Render a deterministic YAML-like frontmatter block understood by parse_frontmatter."""
    lines = ["---"]
    for key, value in meta.items():
        if value is None:
            continue
        lines.append(f"{key}: {_fm_value(value)}")
    lines.append("---")
    return "\n".join(lines) + "\n\n"


def extract_wikilinks(body: str) -> list[str]:
    clean = INLINE_CODE_RE.sub("", FENCED_CODE_RE.sub("", body))
    targets: list[str] = []
    for match in WIKILINK_RE.finditer(clean):
        raw = match.group(1).strip()
        target = raw.split("|", 1)[0].split("#", 1)[0].strip()
        if target and target not in targets:
            targets.append(target)
    return targets


def _md_candidate(rel: str) -> str:
    rel = rel.replace("\\", "/").lstrip("/")
    return rel if rel.endswith(".md") else rel + ".md"


def _note_candidates(src_rel: str, target: str) -> list[str]:
    t = target.strip().replace("\\", "/").lstrip("/")
    if not t:
        return []
    candidates: list[str] = []

    def add(value: str) -> None:
        if value not in candidates:
            candidates.append(value)

    if t.startswith("cores/") or t.startswith("_core/"):
        add(_md_candidate(t))
    else:
        parts = PurePosixPath(t).parts
        if len(parts) >= 2 and parts[0] not in (".", ".."):
            add(_md_candidate(f"cores/{parts[0]}/{'/'.join(parts[1:])}"))
        src_core = core_of_path(src_rel)
        if src_core not in (CORE_DIR, "root"):
            add(_md_candidate(f"cores/{src_core}/{t}"))
            for sub in WIKI_SUBDIRS:
                add(_md_candidate(f"cores/{src_core}/wiki/{sub}/{t}"))
        add(_md_candidate(f"_core/{t}"))
        for sub in GA_DIRS:
            add(_md_candidate(f"_core/{sub}/{t}"))
        add(_md_candidate(t))
    return candidates


def resolve_wikilink(vault_root: Path, src_rel: str, target: str) -> Optional[str]:
    """Resolve a wikilink target to a vault-relative POSIX path, or None."""
    root = Path(vault_root)
    for candidate in _note_candidates(src_rel, target):
        try:
            path = resolve_inside(root, candidate)
        except ValueError:
            continue
        if path.is_file():
            return note_rel_from_atlas(candidate)
    return None


# ---------------------------------------------------------------------------
# Vault
# ---------------------------------------------------------------------------

class AtlasVault:
    """Manage the local Atlas vault at ``root`` (default ``$HERMES_HOME/atlas``)."""

    def __init__(self, root: Optional[str | Path] = None, *, hermes_home: Optional[str | Path] = None) -> None:
        self.root = Path(root).expanduser() if root is not None else atlas_root(hermes_home)
        self._index = None

    # -- locking / init ----------------------------------------------------

    def lock(self) -> contextlib.AbstractContextManager:
        return file_lock(self.root / ".lock")

    def init(self) -> AtlasVault:
        """Create ``_core`` and its default files; idempotent."""
        with self.lock():
            (self.root / CORE_DIR).mkdir(parents=True, exist_ok=True)
            for sub in GA_DIRS:
                (self.root / CORE_DIR / sub).mkdir(parents=True, exist_ok=True)
            (self.root / CORES_DIR).mkdir(parents=True, exist_ok=True)
            files = {
                CORE_DIR + "/SCHEMA.md": SCHEMA_MD,
                CORE_DIR + "/INDEX.md": CORE_INDEX_TEMPLATE.format(
                    start=CORES_BLOCK_START, end=CORES_BLOCK_END
                ),
                CORE_DIR + "/LOG.md": LOG_HEADER,
            }
            for rel, content in files.items():
                path = self.root / rel
                if not path.exists():
                    atomic_write_text(path, content)
        return self

    @property
    def index(self):
        if self._index is None:
            from atlas.index import AtlasIndex

            self._index = AtlasIndex(self)
        return self._index

    # -- core helpers ------------------------------------------------------

    def core_dir(self, slug: str) -> Path:
        return resolve_inside(self.root, f"{CORES_DIR}/{validate_slug(slug)}")

    def core_rel(self, slug: str) -> str:
        return f"{CORES_DIR}/{validate_slug(slug)}"

    def core_exists(self, slug: str) -> bool:
        try:
            return self.core_dir(slug).is_dir()
        except ValueError:
            return False

    def ensure_core(
        self,
        slug: str,
        *,
        name: Optional[str] = None,
        root: Optional[str | Path] = None,
        project_id: Optional[str] = None,
        register: bool = True,
        notes_count: Optional[int] = None,
        architecture_path: Optional[str] = None,
    ) -> Path:
        """Create ``cores/<slug>`` layout (idempotent) and optionally register it."""
        slug = validate_slug(slug)
        display_name = (name or slug).strip() or slug
        root_text = str(root) if root is not None else ""
        self.init()
        with self.lock():
            core = self.root / CORES_DIR / slug
            for sub in ("raw", *(f"wiki/{s}" for s in WIKI_SUBDIRS)):
                (core / sub).mkdir(parents=True, exist_ok=True)
            index_path = core / "INDEX.md"
            if not index_path.exists():
                atomic_write_text(
                    index_path,
                    CORE_SUB_INDEX_TEMPLATE.format(
                        slug=slug, name=display_name, root=root_text or "unknown", project_id=project_id or ""
                    ),
                )
            log_path = core / "LOG.md"
            if not log_path.exists():
                atomic_write_text(log_path, LOG_HEADER)
            if register:
                self._register_core_locked(
                    slug,
                    display_name,
                    root_text,
                    project_id or "",
                    notes_count=notes_count,
                    architecture_path=architecture_path,
                )
        if register:
            self.index.update_note(f"{CORE_DIR}/INDEX.md")
        return core

    @staticmethod
    def _core_rows_from_text(text: str) -> dict[str, tuple[str, str, str, str, str, str]]:
        """Parse registry rows ``slug -> (name, root, project_id, updated, notes, architecture)``."""
        rows: dict[str, tuple[str, str, str, str, str, str]] = {}
        if CORES_BLOCK_START in text and CORES_BLOCK_END in text:
            start = text.index(CORES_BLOCK_START) + len(CORES_BLOCK_START)
            end = text.index(CORES_BLOCK_END)
            block = text[start:end]
        else:
            block = text
        for line in block.splitlines():
            stripped = line.strip()
            if not stripped.startswith("|") or not stripped.endswith("|"):
                continue
            cells = [c.strip() for c in stripped.strip("|").split("|")]
            if len(cells) < 5 or cells[0] in ("slug", "") or set(cells[0]) <= {"-"}:
                continue
            notes = cells[5] if len(cells) > 5 else ""
            architecture = cells[6] if len(cells) > 6 else ""
            rows[cells[0]] = (cells[1], cells[2], cells[3], cells[4], notes, architecture)
        return rows

    def registry_rows(self) -> dict[str, dict[str, str]]:
        """Read the master registry of cores from ``_core/INDEX.md``."""
        self.init()
        index_path = self.root / CORE_DIR / "INDEX.md"
        text = index_path.read_text(encoding="utf-8") if index_path.exists() else ""
        return {
            slug: {
                "slug": slug,
                "name": name,
                "root": root,
                "project_id": project_id,
                "updated": updated,
                "notes": notes,
                "architecture": architecture,
            }
            for slug, (name, root, project_id, updated, notes, architecture) in self._core_rows_from_text(text).items()
        }

    def _register_core_locked(
        self,
        slug: str,
        name: str,
        root: str,
        project_id: str,
        *,
        notes_count: Optional[int] = None,
        architecture_path: Optional[str] = None,
    ) -> None:
        index_path = self.root / CORE_DIR / "INDEX.md"
        text = index_path.read_text(encoding="utf-8") if index_path.exists() else ""
        if CORES_BLOCK_START not in text or CORES_BLOCK_END not in text:
            text = text.rstrip() + (
                f"\n\n## Cores\n\n{CORES_BLOCK_START}\n"
                "| slug | name | root | project_id | updated | notes | architecture |\n"
                "|------|------|------|------------|---------|-------|--------------|\n"
                f"{CORES_BLOCK_END}\n"
            )
        start = text.index(CORES_BLOCK_START) + len(CORES_BLOCK_START)
        end = text.index(CORES_BLOCK_END)
        rows = self._core_rows_from_text(text)
        previous = rows.get(slug)
        prev_notes = previous[4] if previous else ""
        prev_arch = previous[5] if previous else ""
        notes_value = str(notes_count) if notes_count is not None else prev_notes
        arch_value = str(architecture_path) if architecture_path is not None else prev_arch
        now = utc_now_iso()
        if (
            previous
            and previous[:3] == (name, root, project_id)
            and prev_notes == notes_value
            and prev_arch == arch_value
        ):
            updated = previous[3]
        else:
            updated = now
        rows[slug] = (name, root, project_id, updated, notes_value, arch_value)
        lines = [
            "",
            "| slug | name | root | project_id | updated | notes | architecture |",
            "|------|------|------|------------|---------|-------|--------------|",
        ]
        for row_slug in sorted(rows):
            row_name, row_root, row_project, row_updated, row_notes, row_arch = rows[row_slug]
            cells = [row_slug, row_name, row_root, row_project, row_updated, row_notes, row_arch]
            escaped = [cell.replace("|", "\\|").replace("\n", " ") for cell in cells]
            lines.append("| " + " | ".join(escaped) + " |")
        lines.append("")
        new_text = text[:start] + "\n".join(lines) + text[end:]
        atomic_write_text(index_path, new_text)

    def update_core_registry(
        self,
        slug: str,
        *,
        name: Optional[str] = None,
        root: Optional[str | Path] = None,
        project_id: Optional[str] = None,
        notes_count: Optional[int] = None,
        architecture_path: Optional[str] = None,
    ) -> None:
        """Upsert one core row in ``_core/INDEX.md`` preserving unspecified fields."""
        slug = validate_slug(slug)
        self.init()
        with self.lock():
            rows = self.registry_rows()
            prev = rows.get(slug, {})
            self._register_core_locked(
                slug,
                (name if name is not None else prev.get("name") or slug),
                (str(root) if root is not None else prev.get("root") or ""),
                (project_id if project_id is not None else prev.get("project_id") or ""),
                notes_count=notes_count if notes_count is not None else (int(prev["notes"]) if str(prev.get("notes", "")).isdigit() else None),
                architecture_path=architecture_path if architecture_path is not None else (prev.get("architecture") or None),
            )
        self.index.update_note(f"{CORE_DIR}/INDEX.md")

    def refresh_core_index(
        self,
        slug: str,
        *,
        name: Optional[str] = None,
        root: Optional[str | Path] = None,
        project_id: Optional[str] = None,
        architecture_path: Optional[str] = None,
        notes_count: Optional[int] = None,
    ) -> Path:
        """Regenerate ``cores/<slug>/INDEX.md`` from its Markdown notes."""
        slug = validate_slug(slug)
        self.init()
        core = self.root / CORES_DIR / slug
        index_path = core / "INDEX.md"
        existing = index_path.read_text(encoding="utf-8") if index_path.exists() else ""
        meta: dict[str, str] = {}
        for line in existing.splitlines():
            for key in ("root", "project_id", "architecture"):
                prefix = f"- {key}: "
                if line.startswith(prefix):
                    meta[key] = line[len(prefix) :].strip()
        header_match = None
        if existing.startswith("# Core: "):
            header_match = existing.splitlines()[0]
        current_name = (name or "").strip()
        if not current_name:
            if header_match and header_match.endswith(")"):
                current_name = header_match[len("# Core: ") : header_match.rfind(" (")].strip()
            else:
                registry = self.registry_rows().get(slug, {})
                current_name = registry.get("name") or slug
        current_root = str(root) if root is not None else meta.get("root") or self.registry_rows().get(slug, {}).get("root") or "unknown"
        current_project = (
            project_id if project_id is not None else meta.get("project_id") or self.registry_rows().get(slug, {}).get("project_id") or ""
        )
        current_arch = (
            str(architecture_path) if architecture_path is not None else meta.get("architecture") or self.registry_rows().get(slug, {}).get("architecture") or ""
        )
        rows: list[tuple[str, str, str, str, str]] = []
        access_map: dict[str, int] = {}
        try:
            access_map = self.index.access_counts()
        except Exception:
            access_map = {}
        for path in sorted(core.rglob("*.md")):
            rel_in_core = path.relative_to(core).as_posix()
            if rel_in_core in ("INDEX.md", "LOG.md"):
                continue
            if not path.is_file() or _is_link_like(path):
                continue
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            fm, body = parse_frontmatter(text)
            title = note_title(fm, rel_in_core, body)
            note_type = str(fm.get("type") or "").strip() or "note"
            tags = fm.get("tags")
            tags_text = ", ".join(str(t) for t in tags) if isinstance(tags, list) else str(tags or "")
            reviewed = fm.get("reviewed")
            reviewed_text = "true" if (isinstance(reviewed, bool) and reviewed) or str(reviewed).lower() in ("true", "1", "yes") else "false"
            rows.append((rel_in_core, title, note_type, tags_text, reviewed_text))
        # Soft usage tie-breaker: heavily read notes rise first; ties stay alphabetical.
        rows.sort(key=lambda item: (-int(access_map.get(f"{CORES_DIR}/{slug}/{item[0]}", 0) or 0), item[0]))
        count = int(notes_count) if notes_count is not None else len(rows)

        def render(updated: str) -> str:
            lines = [
                f"# Core: {current_name} ({slug})",
                "",
                f"- slug: {slug}",
                f"- root: {current_root}",
                f"- project_id: {current_project}",
                f"- architecture: {current_arch}",
                f"- notes: {count}",
                f"- updated: {updated}",
                "",
                "## Contents",
                "",
                "| path | title | type | tags | reviewed |",
                "|------|-------|------|------|----------|",
            ]
            for rel_in_core, title, note_type, tags_text, reviewed_text in rows:
                cells = [rel_in_core, title, note_type, tags_text, reviewed_text]
                escaped = [cell.replace("|", "\\|").replace("\n", " ") for cell in cells]
                lines.append("| " + " | ".join(escaped) + " |")
            return "\n".join(lines) + "\n"

        old_updated = ""
        for line in existing.splitlines():
            if line.startswith("- updated: "):
                old_updated = line[len("- updated: ") :].strip()
        content = None
        if old_updated:
            candidate = render(old_updated)
            if candidate == existing:
                content = existing
        if content is None:
            content = render(utc_now_iso())
            with self.lock():
                atomic_write_text(index_path, content)
        self.index.update_note(f"{CORES_DIR}/{slug}/INDEX.md")
        return index_path

    # -- logging -----------------------------------------------------------

    def append_log(self, action: str, detail: str = "", *, core: Optional[str] = None, actor: str = "agent") -> Path:
        """Append one journal line to ``_core/LOG.md`` or the sub-core's LOG.md."""
        self.init()
        if core is None or core == CORE_DIR:
            rel_log = f"{CORE_DIR}/LOG.md"
        else:
            slug = validate_slug(core)
            self.ensure_core(slug, register=False)
            rel_log = f"{CORES_DIR}/{slug}/LOG.md"
        clean_detail = " ".join(str(detail).splitlines()).strip()[:1000]
        line = f"- {utc_now_iso()} | actor={actor} | action={action} | {clean_detail}\n"
        with self.lock():
            path = resolve_inside(self.root, rel_log)
            existing = path.read_text(encoding="utf-8") if path.exists() else LOG_HEADER
            if not existing.endswith("\n"):
                existing += "\n"
            atomic_write_text(path, existing + line)
        self.index.update_note(rel_log)
        return path

    # -- note I/O ----------------------------------------------------------

    def _check_note_rel(self, rel: str) -> str:
        rel = note_rel_from_atlas(rel)
        parts = PurePosixPath(rel).parts
        if not parts:
            raise ValueError(f"empty path: {rel!r}")
        if parts[0] == CORE_DIR:
            pass
        elif parts[0] == CORES_DIR and len(parts) >= 2:
            validate_slug(parts[1])
        else:
            raise ValueError(f"atlas writes must stay under _core/ or cores/<slug>/: {rel!r}")
        return rel

    def write_note(
        self,
        rel: str,
        content: str,
        *,
        log_action: Optional[str] = "write",
        log_detail: Optional[str] = None,
        actor: str = "agent",
        update_index: bool = True,
    ) -> Path:
        """Atomically write a note inside the vault and update the index/LOG."""
        self.init()
        rel = self._check_note_rel(rel)
        with self.lock():
            path = resolve_inside(self.root, rel)
            atomic_write_text(path, content)
            if log_action:
                core = core_of_path(rel)
                self.append_log(log_action, log_detail or rel, core=None if core == CORE_DIR else core, actor=actor)
        if update_index and rel.endswith(".md"):
            self.index.update_note(rel, actor=actor)
        return path

    def write_raw_bytes(self, rel: str, data: bytes) -> Path:
        """Atomically write a non-indexed raw artifact (e.g. a checkpoint)."""
        self.init()
        rel = self._check_note_rel(rel)
        with self.lock():
            path = resolve_inside(self.root, rel)
            atomic_write_bytes(path, data)
        return path

    def delete_note(self, rel: str, *, log_action: Optional[str] = "delete", actor: str = "agent") -> bool:
        self.init()
        rel = self._check_note_rel(rel)
        with self.lock():
            path = resolve_inside(self.root, rel)
            if not path.exists():
                return False
            path.unlink()
            if log_action:
                core = core_of_path(rel)
                self.append_log(log_action, rel, core=None if core == CORE_DIR else core, actor=actor)
        if rel.endswith(".md"):
            self.index.remove_note(rel)
        return True

    def read_note(self, rel: str) -> str:
        rel = note_rel_from_atlas(rel)
        path = resolve_inside(self.root, rel)
        return path.read_text(encoding="utf-8")

    def list_markdown(self) -> list[str]:
        """All vault-relative ``.md`` paths under ``_core`` and ``cores``, sorted."""
        self.init()
        found: list[str] = []
        for base in (self.root / CORE_DIR, self.root / CORES_DIR):
            if not base.is_dir():
                continue
            for path in base.rglob("*.md"):
                if any(_is_link_like(p) for p in (path, *path.parents) if p == self.root or self.root in p.parents):
                    continue
                if not path.is_file():
                    continue
                rel_posix = path.relative_to(self.root).as_posix()
                if TRASH_DIR in PurePosixPath(rel_posix).parts:
                    continue
                found.append(rel_posix)
        return sorted(set(found))

    def rebuild_index(self) -> int:
        return self.index.rebuild_index()

    def sync_index(self) -> dict[str, int]:
        return self.index.sync()

    def scan_cache_path(self, slug: str) -> Path:
        return self.core_dir(slug) / ".scan_cache.json"

    def read_scan_cache(self, slug: str) -> Optional[dict[str, Any]]:
        try:
            path = self.scan_cache_path(slug)
            if not path.is_file():
                return None
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except (OSError, ValueError):
            return None

    def write_scan_cache(self, slug: str, data: dict[str, Any]) -> Path:
        path = self.core_dir(slug) / ".scan_cache.json"
        with self.lock():
            atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n")
        return path
