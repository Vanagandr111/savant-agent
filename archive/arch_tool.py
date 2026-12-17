"""Deterministic ``ARCHITECTURE.md`` generation for the Archive.

Primary scanner: bundled ``any_txt_parser`` v1.5.0 (MIT) invoked via
``subprocess`` as ``map --json`` + ``symbols --json``.  It never runs
``nav --oneshot`` or ``changes --persist``: the user's repository gets only
``ARCHITECTURE.md`` (atomic write), and scan state lives in the Archive core's
``.scan_cache.json``.  ``.gitignore`` filtering and exclude lists are applied
in Python.  A pure-Python fallback scanner handles non-Windows hosts or a
missing/broken executable.
"""

from __future__ import annotations

import json
import os
import platform
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any, Iterable, Optional

from archive.vault import ArchiveVault, archive_root as default_archive_root, atomic_write_text, sha256_bytes, slugify, utc_now_iso

ARCH_PARSER_VERSION = "1.5.0"
ARCH_PARSER_MANIFEST = "any_txt_parser.manifest.json"
ARCH_PARSER_EXE = "any_txt_parser.exe"
DEFAULT_MAX_FILES = 3000
DEFAULT_TIMEOUT_S = 90
DEFAULT_EXCLUDES = (
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "dist",
    "build",
    "target",
    "__pycache__",
    ".next",
    ".cache",
    ".idea",
    ".vscode",
)
TEXT_SAMPLE_BYTES = 8192
MANIFEST_NAMES = (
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
    "Makefile",
    "setup.py",
    "setup.cfg",
    "tox.ini",
)
ENTRY_CANDIDATES = (
    "main.py",
    "__main__.py",
    "app.py",
    "cli.py",
    "run_agent.py",
    "src/main.py",
    "src/app.py",
    "src/index.js",
    "src/index.ts",
    "index.js",
    "index.ts",
    "src/main.rs",
    "src/lib.rs",
    "main.rs",
    "main.go",
    "cmd/main.go",
    "main.java",
    "Program.cs",
    "bin/cli.js",
)
_SKIP_SECTION = re.compile(r"^(?:.*/)?\.git(?:/|$)")
_SYMBOL_PATTERNS: tuple[tuple[tuple[str, ...], re.Pattern[str], str], ...] = (
    ((".py",), re.compile(r"^(?P<indent>\s*)(?:async\s+)?def\s+(?P<name>[A-Za-z_]\w*)\s*\("), "function"),
    ((".py",), re.compile(r"^(?P<indent>\s*)class\s+(?P<name>[A-Za-z_]\w*)"), "class"),
    ((".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"), re.compile(r"^(?P<indent>\s*)(?:export\s+)?(?:async\s+)?function\s+(?P<name>[A-Za-z_$][\w$]*)"), "function"),
    ((".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"), re.compile(r"^(?P<indent>\s*)(?:export\s+)?class\s+(?P<name>[A-Za-z_$][\w$]*)"), "class"),
    ((".rs",), re.compile(r"^(?P<indent>\s*)(?:pub\s+)?(?:async\s+)?fn\s+(?P<name>[A-Za-z_]\w*)"), "function"),
    ((".rs",), re.compile(r"^(?P<indent>\s*)(?:pub\s+)?(?:struct|enum|trait)\s+(?P<name>[A-Za-z_]\w*)"), "type"),
    ((".go",), re.compile(r"^(?P<indent>\s*)func\s+(?:\([^)]*\)\s*)?(?P<name>[A-Za-z_]\w*)"), "function"),
    ((".go",), re.compile(r"^(?P<indent>\s*)type\s+(?P<name>[A-Za-z_]\w*)\s+(?:struct|interface)"), "type"),
    ((".java", ".kt", ".kts", ".cs"), re.compile(r"^(?P<indent>\s*)(?:(?:public|private|protected|internal)\s+)?(?:class|interface|enum|record|object)\s+(?P<name>[A-Za-z_]\w*)"), "type"),
    ((".java", ".kt", ".kts", ".cs"), re.compile(r"^(?P<indent>\s*)(?:(?:public|private|protected|internal|static|final|override|suspend)\s+)*(?:[\w<>\[\],.?]+\s+)+(?P<name>[A-Za-z_]\w*)\s*\("), "method"),
)


@dataclass
class ScanFile:
    path: str
    lines: int = 0
    tokens: int = 0
    bytes: int = 0
    binary: bool = False
    sha: str = ""
    mtime: float = 0.0


@dataclass
class ScanResult:
    root: Path
    files: list[ScanFile]
    symbols: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    excluded: list[str] = field(default_factory=list)
    excluded_count: int = 0
    truncated: bool = False
    parser_mode: str = "fallback"
    parser_version: str = "python-fallback"


# ---------------------------------------------------------------------------
# Gitignore / excludes
# ---------------------------------------------------------------------------

def _glob_to_regex(pattern: str) -> str:
    out: list[str] = []
    i = 0
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "*":
            if i + 1 < n and pattern[i + 1] == "*":
                i += 2
                if i < n and pattern[i] == "/":
                    out.append("(?:.*/)?")
                    i += 1
                else:
                    out.append(".*")
                continue
            out.append("[^/]*")
        elif ch == "?":
            out.append("[^/]")
        elif ch == "[":
            j = pattern.find("]", i + 1)
            if j == -1:
                out.append(re.escape(ch))
            else:
                body = pattern[i + 1 : j]
                if body.startswith("!"):
                    body = "^" + body[1:]
                out.append("[" + body.replace("\\", "\\\\") + "]")
                i = j
        else:
            out.append(re.escape(ch))
        i += 1
    return "".join(out)


class GitIgnoreMatcher:
    """Small pure-Python ``.gitignore`` matcher for one repository root."""

    def __init__(self, patterns: Iterable[str] = ()) -> None:
        self._rules: list[tuple[re.Pattern[str], bool, bool]] = []
        for raw in patterns:
            rule = self._compile(raw)
            if rule is not None:
                self._rules.append(rule)

    @classmethod
    def from_file(cls, path: Path) -> GitIgnoreMatcher:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return cls(())
        return cls(text.splitlines())

    @staticmethod
    def _compile(raw: str) -> Optional[tuple[re.Pattern[str], bool, bool]]:
        line = raw.rstrip("\r\n")
        if not line or line.lstrip().startswith("#"):
            return None
        negated = line.startswith("!")
        if negated:
            line = line[1:]
        if not line:
            return None
        line = line.rstrip()
        dir_only = line.endswith("/")
        line = line.rstrip("/")
        if not line:
            return None
        anchored = line.startswith("/") or "/" in line
        line = line.lstrip("/")
        body = _glob_to_regex(line)
        if anchored:
            pattern = re.compile(r"^" + body + r"(?:/.*)?$")
        else:
            pattern = re.compile(r"(?:^|/)" + body + r"(?:/.*)?$")
        return pattern, negated, dir_only

    def matches(self, rel: str, *, is_dir: bool = False) -> bool:
        rel = rel.replace("\\", "/").strip("/")
        if not rel:
            return False
        excluded = False
        for regex, negated, dir_only in self._rules:
            target = rel + ("/" if is_dir and not rel.endswith("/") else "")
            if dir_only and not is_dir:
                # A directory rule still excludes any file below it: the
                # pattern's `(?:/.*)?$` handles that when matching rel itself;
                # for a file path the prefix before its basename matches.
                parts = rel.split("/")
                matched = any(regex.search("/".join(parts[:i])) for i in range(1, len(parts) + 1))
            else:
                matched = bool(regex.search(target))
            if matched:
                excluded = not negated
        return excluded


def is_default_excluded(rel: str) -> bool:
    parts = PurePosixPath(rel).parts
    if any(part.startswith(".git") for part in parts):
        return True
    return any(part in DEFAULT_EXCLUDES for part in parts[:-1]) or (
        bool(parts) and parts[-1] in DEFAULT_EXCLUDES
    )


def load_excludes(root: Path) -> tuple[GitIgnoreMatcher, set[str]]:
    matcher = GitIgnoreMatcher.from_file(root / ".gitignore")
    return matcher, set(DEFAULT_EXCLUDES)


def is_included(rel: str, matcher: GitIgnoreMatcher, *, is_dir: bool = False) -> bool:
    if rel == "ARCHITECTURE.md":
        return False
    if is_default_excluded(rel) or _SKIP_SECTION.match(rel):
        return False
    if matcher.matches(rel, is_dir=is_dir):
        return False
    return True


# ---------------------------------------------------------------------------
# Parser binary lookup
# ---------------------------------------------------------------------------

def resources_dir() -> Path:
    return Path(__file__).resolve().parent / "resources"


def parser_manifest() -> dict[str, Any]:
    path = resources_dir() / ARCH_PARSER_MANIFEST
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def parser_sha256(path: Optional[Path] = None) -> str:
    import hashlib

    target = path or (resources_dir() / ARCH_PARSER_EXE)
    digest = hashlib.sha256()
    with target.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def find_parser_exe() -> Optional[Path]:
    """The bundled parser executable when this host can run it, else None."""
    exe = resources_dir() / ARCH_PARSER_EXE
    if not exe.is_file():
        return None
    if not (sys.platform == "win32" and platform.machine().lower() in {"amd64", "x86_64"}):
        return None
    return exe


def _run_parser(exe: Path, args: list[str], *, root: Path, timeout_s: float) -> Optional[Any]:
    try:
        proc = subprocess.run(
            [str(exe), *args, "--root", str(root)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_s,
            cwd=str(root),
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode not in (0, 1) or not proc.stdout.strip():
        return None
    try:
        return json.loads(proc.stdout)
    except ValueError:
        return None


def _scan_with_parser(exe: Path, root: Path, matcher: GitIgnoreMatcher, max_files: int, timeout_s: float) -> Optional[ScanResult]:
    raw_map = _run_parser(
        exe,
        ["map", "--json", "--max-files", str(max_files)],
        root=root,
        timeout_s=timeout_s,
    )
    if not isinstance(raw_map, dict) or not isinstance(raw_map.get("files"), list):
        return None
    if raw_map.get("truncated") is True:
        # The binary counts ignored directories (.venv/dist/...) before our
        # Python filter. Do not let them burn the file budget: fall back to
        # the pure-Python walker, which prunes ignored trees early.
        return None
    raw_symbols = _run_parser(exe, ["symbols", "--json"], root=root, timeout_s=timeout_s)
    symbols_by_path: dict[str, list[dict[str, Any]]] = {}
    if isinstance(raw_symbols, list):
        for entry in raw_symbols:
            if not isinstance(entry, dict):
                continue
            path = str(entry.get("path") or "").replace("\\", "/")
            syms = entry.get("symbols")
            if path and isinstance(syms, list):
                symbols_by_path[path] = syms
    files: list[ScanFile] = []
    excluded: list[str] = []
    for item in raw_map["files"]:
        if not isinstance(item, dict):
            continue
        rel = str(item.get("path") or "").replace("\\", "/")
        if not rel or rel.startswith("/") or ".." in PurePosixPath(rel).parts:
            continue
        if rel == "ARCHITECTURE.md":
            continue
        if not is_included(rel, matcher):
            excluded.append(rel)
            continue
        try:
            stat = (root / rel).stat()
            mtime = float(stat.st_mtime)
        except OSError:
            mtime = 0.0
        files.append(
            ScanFile(
                path=rel,
                lines=int(item.get("lines") or 0),
                tokens=int(item.get("tokens") or 0),
                bytes=int(item.get("bytes") or 0),
                binary=bool(item.get("binary")),
                sha=str(item.get("sha") or ""),
                mtime=mtime,
            )
        )
    files.sort(key=lambda f: f.path)
    included_paths = {f.path for f in files}
    symbols = {path: syms for path, syms in symbols_by_path.items() if path in included_paths and syms}
    return ScanResult(
        root=root,
        files=files,
        symbols=symbols,
        excluded=sorted(excluded),
        excluded_count=len(excluded),
        truncated=bool(raw_map.get("truncated")),
        parser_mode="any_txt_parser",
        parser_version=ARCH_PARSER_VERSION,
    )


# ---------------------------------------------------------------------------
# Pure-Python fallback scanner
# ---------------------------------------------------------------------------

def _fallback_symbols(rel: str, text: str) -> list[dict[str, Any]]:
    suffix = PurePosixPath(rel).suffix.lower()
    lines = text.splitlines()
    found: list[dict[str, Any]] = []
    depth_by_indent: list[tuple[int, str]] = []
    for number, line in enumerate(lines, start=1):
        if not line.strip() or len(line) > 400:
            continue
        for exts, pattern, kind in _SYMBOL_PATTERNS:
            if suffix not in exts:
                continue
            match = pattern.match(line)
            if not match:
                continue
            indent_text = match.groupdict().get("indent", "") or ""
            indent = len(indent_text.expandtabs(4))
            parent = next((name for ind, name in reversed(depth_by_indent) if ind < indent), None)
            name = match.group("name")
            found.append(
                {
                    "name": name,
                    "label": line.strip()[:160],
                    "kind": kind,
                    "line_start": number,
                    "line_end": number,
                    "depth": 1 if parent else 0,
                    "parent": parent,
                }
            )
            depth_by_indent = [(ind, nm) for ind, nm in depth_by_indent if ind < indent] + [(indent, name)]
            break
        else:
            depth_by_indent = []
    return found


def _scan_with_fallback(root: Path, matcher: GitIgnoreMatcher, max_files: int) -> ScanResult:
    files: list[ScanFile] = []
    symbols: dict[str, list[dict[str, Any]]] = {}
    excluded: list[str] = []
    truncated = False
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        rel_dir = Path(dirpath).relative_to(root).as_posix()
        rel_dir = "" if rel_dir == "." else rel_dir
        kept_dirs: list[str] = []
        for name in sorted(dirnames):
            rel = f"{rel_dir}/{name}" if rel_dir else name
            full = Path(dirpath) / name
            if full.is_symlink() or _is_junction(full):
                excluded.append(rel + "/")
                continue
            if not is_included(rel, matcher, is_dir=True):
                excluded.append(rel + "/")
                continue
            kept_dirs.append(name)
        dirnames[:] = kept_dirs
        for name in sorted(filenames):
            rel = f"{rel_dir}/{name}" if rel_dir else name
            full = Path(dirpath) / name
            if full.is_symlink() or _is_junction(full):
                excluded.append(rel)
                continue
            if rel == "ARCHITECTURE.md":
                continue
            if not is_included(rel, matcher):
                excluded.append(rel)
                continue
            if len(files) >= max_files:
                truncated = True
                continue
            try:
                stat = full.stat()
                data = full.read_bytes()
            except OSError:
                excluded.append(rel)
                continue
            head = data[:TEXT_SAMPLE_BYTES]
            is_binary = b"\x00" in head
            lines_count = 0
            tokens = 0
            if not is_binary:
                text = data.decode("utf-8", errors="replace")
                lines_count = len(text.splitlines())
                tokens = (len(data) + 2) // 3 if data else 0
                syms = _fallback_symbols(rel, text)
                if syms:
                    symbols[rel] = syms
            files.append(
                ScanFile(
                    path=rel.replace("\\", "/"),
                    lines=lines_count,
                    tokens=tokens,
                    bytes=len(data),
                    binary=is_binary,
                    sha=sha256_bytes(data),
                    mtime=float(stat.st_mtime),
                )
            )
    files.sort(key=lambda f: f.path)
    return ScanResult(
        root=root,
        files=files,
        symbols=symbols,
        excluded=sorted(excluded),
        excluded_count=len(excluded),
        truncated=truncated,
        parser_mode="fallback",
        parser_version="python-fallback",
    )


def _is_junction(path: Path) -> bool:
    try:
        is_junction = getattr(path, "is_junction", None)
        return bool(callable(is_junction) and is_junction())
    except OSError:
        return True


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

def _read_manifest_summary(root: Path, included_paths: set[str]) -> list[str]:
    lines: list[str] = []
    for name in MANIFEST_NAMES:
        if name not in included_paths:
            continue
        path = root / name
        try:
            raw = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        summary = _describe_manifest(name, raw)
        lines.append(f"- `{name}`: {summary}")
    return lines


def _describe_manifest(name: str, raw: str) -> str:
    try:
        if name == "package.json":
            data = json.loads(raw)
            parts = [f"name={data.get('name') or '?'}"]
            deps = data.get("dependencies")
            if isinstance(deps, dict) and deps:
                parts.append("deps=" + ", ".join(sorted(str(k) for k in deps)[:12]))
            scripts = data.get("scripts")
            if isinstance(scripts, dict) and scripts:
                parts.append("scripts=" + ", ".join(sorted(str(k) for k in scripts)[:12]))
            return "; ".join(parts)
        if name == "pyproject.toml":
            try:
                import tomllib

                data = tomllib.loads(raw)
            except Exception:
                return "TOML manifest"
            project = data.get("project") if isinstance(data, dict) else {}
            parts = []
            if isinstance(project, dict):
                if project.get("name"):
                    parts.append(f"name={project['name']}")
                reqs = project.get("dependencies")
                if isinstance(reqs, list) and reqs:
                    parts.append("deps=" + ", ".join(str(r).split(";")[0].strip() for r in reqs[:10]))
            tool = data.get("tool") if isinstance(data, dict) else None
            if isinstance(tool, dict) and tool:
                parts.append("tools=" + ", ".join(sorted(str(k) for k in tool)[:10]))
            return "; ".join(parts) or "pyproject manifest"
        if name == "Cargo.toml":
            try:
                import tomllib

                data = tomllib.loads(raw)
            except Exception:
                return "Cargo manifest"
            pkg = data.get("package") if isinstance(data, dict) else {}
            parts = []
            if isinstance(pkg, dict):
                if pkg.get("name"):
                    parts.append(f"name={pkg['name']}")
                if pkg.get("edition"):
                    parts.append(f"edition={pkg['edition']}")
            deps = data.get("dependencies") if isinstance(data, dict) else None
            if isinstance(deps, dict) and deps:
                parts.append("deps=" + ", ".join(sorted(str(k) for k in deps)[:12]))
            return "; ".join(parts) or "Cargo manifest"
        if name == "go.mod":
            words = raw.split()
            module = words[words.index("module") + 1] if "module" in words and words.index("module") + 1 < len(words) else "?"
            goes = [line.strip() for line in raw.splitlines() if line.strip().startswith("go ")]
            return f"module={module}" + ("; " + "; ".join(goes[:2]) if goes else "")
        if name == "requirements.txt":
            reqs = [line.strip() for line in raw.splitlines() if line.strip() and not line.strip().startswith("#")]
            return "requirements=" + ", ".join(reqs[:12]) if reqs else "empty requirements"
        if name in {"Makefile", "Gemfile", "pom.xml", "build.gradle", "build.gradle.kts", "setup.py", "setup.cfg", "tox.ini", "composer.json"}:
            return f"{len(raw.splitlines())} lines"
    except (ValueError, OSError):
        return "unparseable manifest"
    return f"{len(raw.splitlines())} lines"


def _tree_lines(files: Iterable[ScanFile]) -> list[str]:
    tree: dict[str, Any] = {}
    for item in files:
        node = tree
        parts = item.path.split("/")
        for part in parts[:-1]:
            node = node.setdefault(part + "/", {})
        node[parts[-1]] = item
    lines: list[str] = ["."]

    def render(node: dict[str, Any], prefix: str) -> None:
        names = sorted(node)
        for index, name in enumerate(names):
            last = index == len(names) - 1
            branch = "└── " if last else "├── "
            value = node[name]
            if isinstance(value, dict):
                lines.append(f"{prefix}{branch}{name}")
                render(value, prefix + ("    " if last else "│   "))
            else:
                detail = (
                    f"{value.bytes} bytes, binary"
                    if value.binary
                    else f"{value.lines} lines, ~{value.tokens} tokens"
                )
                lines.append(f"{prefix}{branch}{name}  ({detail})")

    render(tree, "")
    return lines


def _symbol_blocks(files: list[ScanFile], symbols: dict[str, list[dict[str, Any]]]) -> list[str]:
    lines: list[str] = []
    for item in files:
        syms = symbols.get(item.path) or []
        if not syms:
            continue
        lines.append(f"### {item.path}")
        for sym in syms[:200]:
            start = sym.get("line_start") or sym.get("line") or sym.get("start") or 0
            end = sym.get("line_end") or sym.get("line") or sym.get("end") or start
            name = sym.get("name") or "?"
            kind = sym.get("kind") or sym.get("type") or "symbol"
            parent = sym.get("parent")
            suffix = f" ({parent})" if parent else ""
            span = f"{start}-{end}" if end and end != start else str(start)
            lines.append(f"- {span}: {name} [{kind}]{suffix}")
        lines.append("")
    return lines


def render_architecture(
    root: Path,
    files: list[ScanFile],
    symbols: dict[str, list[dict[str, Any]]],
    *,
    generated_at: str,
    commit: str,
    parser_mode: str,
    parser_version: str,
    excluded_count: int,
    excluded_sample: list[str],
    truncated: bool,
) -> str:
    total_lines = sum(f.lines for f in files)
    total_tokens = sum(f.tokens for f in files)
    included_paths = {f.path for f in files}
    stack = _read_manifest_summary(root, included_paths)
    entries = [path for path in ENTRY_CANDIDATES if path in included_paths]
    intro = [
        "# ARCHITECTURE",
        "",
        f"- generated_at: {generated_at}",
        f"- commit: {commit}",
        f"- root: {root}",
        f"- generator: hermes archive.arch_tool ({parser_mode} {parser_version})",
        f"- files: {len(files)} | lines: {total_lines} | ~tokens: {total_tokens} | truncated: {str(truncated).lower()}",
        "",
        "## Stack overview",
        "",
    ]
    if stack:
        intro.extend(stack)
    else:
        intro.append("- No supported manifest detected.")
    intro.extend(["", "## Entry points", ""])
    if entries:
        intro.extend(f"- `{path}`" for path in entries)
    else:
        intro.append("- None matched standard entry-point names.")
    intro.extend(["", "## Tree", "", "```"])
    intro.extend(_tree_lines(files))
    intro.extend(["```", "", "## Key symbols", ""])
    symbol_lines = _symbol_blocks(files, symbols)
    if symbol_lines:
        intro.extend(symbol_lines)
    else:
        intro.append("- No symbols found.")
    intro.extend(["", "## Excluded / truncated", ""])
    intro.append(f"- excluded paths: {excluded_count}")
    intro.append(f"- default excludes: {', '.join(DEFAULT_EXCLUDES)}")
    intro.append(f"- parser truncated: {str(truncated).lower()}")
    if excluded_sample:
        intro.append(f"- excluded sample (up to {len(excluded_sample)}):")
        intro.extend(f"  - `{path}`" for path in excluded_sample)
    return "\n".join(intro).rstrip() + "\n"


def _git_commit(root: Path) -> str:
    try:
        proc = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    value = proc.stdout.strip()
    return value if proc.returncode == 0 and value else "unknown"


def exclude_architecture_from_git(root: Path) -> Optional[Path]:
    """Append ``ARCHITECTURE.md`` to ``.git/info/exclude`` idempotently (if git)."""
    git_path = root / ".git"
    if not git_path.exists():
        return None
    if git_path.is_file():
        try:
            first = git_path.read_text(encoding="utf-8", errors="replace").splitlines()[0]
        except (OSError, IndexError):
            return None
        if not first.lower().startswith("gitdir:"):
            return None
        gitdir = Path(first.split(":", 1)[1].strip())
        if not gitdir.is_absolute():
            gitdir = (root / gitdir).resolve()
    else:
        gitdir = git_path
    exclude_file = gitdir / "info" / "exclude"
    try:
        info_dir = exclude_file.parent
        info_dir.mkdir(parents=True, exist_ok=True)
        existing = exclude_file.read_text(encoding="utf-8") if exclude_file.exists() else ""
        if any(line.strip() == "ARCHITECTURE.md" for line in existing.splitlines()):
            return exclude_file
        separator = "" if (not existing or existing.endswith("\n")) else "\n"
        atomic_write_text(exclude_file, existing + separator + "ARCHITECTURE.md\n")
        return exclude_file
    except OSError:
        return None


# ---------------------------------------------------------------------------
# Public entry points
# ---------------------------------------------------------------------------

def scan_project(
    root_path: str | Path,
    *,
    max_files: int = DEFAULT_MAX_FILES,
    timeout_s: float = DEFAULT_TIMEOUT_S,
    parser: str = "auto",
) -> ScanResult:
    root = Path(root_path).expanduser().resolve()
    if not root.is_dir():
        raise ValueError(f"project root is not a directory: {root}")
    matcher, _ = load_excludes(root)
    exe = None if parser == "never" else find_parser_exe()
    if exe is not None:
        result = _scan_with_parser(exe, root, matcher, max_files, timeout_s)
        if result is not None:
            return result
    return _scan_with_fallback(root, matcher, max_files)


def generate_architecture(
    root_path: str | Path,
    *,
    archive_root: Optional[str | Path] = None,
    slug: Optional[str] = None,
    exclude_git: bool = True,
    max_files: int = DEFAULT_MAX_FILES,
    timeout_s: float = DEFAULT_TIMEOUT_S,
    generated_at: Optional[str] = None,
    parser: str = "auto",
) -> dict[str, Any]:
    """Generate ``ARCHITECTURE.md`` atomically and write the core scan cache."""
    root = Path(root_path).expanduser().resolve()
    scan = scan_project(root, max_files=max_files, timeout_s=timeout_s, parser=parser)
    stamp = generated_at or utc_now_iso()
    commit = _git_commit(root)
    excluded_sample = scan.excluded[:80]
    content = render_architecture(
        root,
        scan.files,
        scan.symbols,
        generated_at=stamp,
        commit=commit,
        parser_mode=scan.parser_mode,
        parser_version=scan.parser_version,
        excluded_count=scan.excluded_count,
        excluded_sample=excluded_sample,
        truncated=scan.truncated,
    )
    arch_path = root / "ARCHITECTURE.md"
    atomic_write_text(arch_path, content)
    excluded_from_git = exclude_architecture_from_git(root) if exclude_git else None
    core_slug = slugify(slug or root.name)
    archive_base = (
        Path(archive_root).expanduser() if archive_root is not None else default_archive_root()
    )
    vault = ArchiveVault(archive_base)
    vault.ensure_core(core_slug, name=root.name, root=str(root), register=False)
    cache = {
        "version": 1,
        "parser_mode": scan.parser_mode,
        "parser_version": scan.parser_version,
        "root": str(root),
        "slug": core_slug,
        "commit": commit,
        "generated_at": stamp,
        "architecture_path": str(arch_path),
        "architecture_sha256": sha256_bytes(content.encode("utf-8")),
        "max_files": max_files,
        "truncated": scan.truncated,
        "excluded_count": scan.excluded_count,
        "files": {
            item.path: {"mtime": item.mtime, "bytes": item.bytes, "hash": item.sha}
            for item in scan.files
        },
    }
    cache_path = vault.write_scan_cache(core_slug, cache)
    return {
        "ok": True,
        "root": str(root),
        "architecture_path": str(arch_path),
        "slug": core_slug,
        "commit": commit,
        "generated_at": stamp,
        "parser_mode": scan.parser_mode,
        "parser_version": scan.parser_version,
        "files": len(scan.files),
        "lines": sum(item.lines for item in scan.files),
        "tokens": sum(item.tokens for item in scan.files),
        "excluded_count": scan.excluded_count,
        "truncated": scan.truncated,
        "exclude_git_updated": str(excluded_from_git) if excluded_from_git else None,
        "scan_cache": str(cache_path) if cache_path else None,
        "sha256": sha256_bytes(content.encode("utf-8")),
    }
