from __future__ import annotations

import hashlib
import json
import subprocess
from pathlib import Path

import pytest

from archive import arch_tool


def _git(root: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(root), *args],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    return proc.stdout


def _make_project(tmp_path: Path) -> tuple[Path, str]:
    project = tmp_path / "demo-project"
    (project / "src").mkdir(parents=True)
    (project / "src" / "app.py").write_text(
        "def hello(name):\n"
        "    return f'hello {name}'\n"
        "\n"
        "class Greeter:\n"
        "    def greet(self):\n"
        "        return hello('world')\n",
        encoding="utf-8",
    )
    (project / "src" / "util.py").write_text("def add(a, b):\n    return a + b\n", encoding="utf-8")
    (project / "package.json").write_text(
        json.dumps({"name": "demo-project", "dependencies": {"fastapi": "1.0.0"}}), encoding="utf-8"
    )
    (project / "pyproject.toml").write_text(
        "[project]\nname = 'demo-project'\ndependencies = ['requests>=2']\n", encoding="utf-8"
    )
    (project / "cli.py").write_text("def main():\n    return 0\n", encoding="utf-8")
    (project / "ignored.txt").write_text("should not appear\n", encoding="utf-8")
    (project / ".gitignore").write_text("ignored.txt\n*.log\n", encoding="utf-8")
    (project / "debug.log").write_text("log line\n", encoding="utf-8")
    (project / "node_modules" / "pkg").mkdir(parents=True)
    (project / "node_modules" / "pkg" / "index.js").write_text("export const x = 1;\n", encoding="utf-8")
    (project / ".venv" / "lib").mkdir(parents=True)
    (project / ".venv" / "lib" / "junk.py").write_text("JUNK = True\n", encoding="utf-8")
    _git(project, "init", "-q")
    _git(project, "config", "user.email", "archive@example.invalid")
    _git(project, "config", "user.name", "Archive Test")
    _git(project, "add", "-A")
    _git(project, "commit", "-q", "-m", "initial")
    head = _git(project, "rev-parse", "HEAD").strip()
    return project, head


def test_bundled_parser_manifest_matches_binary():
    manifest = arch_tool.parser_manifest()
    assert manifest["name"] == "any_txt_parser"
    assert manifest["version"] == "1.5.0"
    assert manifest["license"] == "MIT"
    exe = arch_tool.resources_dir() / manifest["exe"]
    assert exe.is_file()
    assert exe.stat().st_size == manifest["size_bytes"]
    digest = hashlib.sha256(exe.read_bytes()).hexdigest()
    assert digest == manifest["sha256"]
    license_file = arch_tool.resources_dir() / manifest["license_file"]
    assert "MIT License" in license_file.read_text(encoding="utf-8")
    assert arch_tool.find_parser_exe() is not None or arch_tool.sys.platform != "win32"


def test_architecture_is_deterministic_filtered_and_git_clean(tmp_path):
    project, head = _make_project(tmp_path)
    archive_root = tmp_path / "archive-data"
    args = dict(
        archive_root=archive_root,
        slug="demo-project",
        exclude_git=True,
        generated_at="2026-01-02T03:04:05Z",
    )
    first = arch_tool.generate_architecture(project, **args)
    arch_path = project / "ARCHITECTURE.md"
    assert arch_path.is_file()
    first_bytes = arch_path.read_bytes()
    assert first["parser_mode"] in {"any_txt_parser", "fallback"}
    if first["parser_mode"] == "any_txt_parser":
        assert first["parser_version"] == "1.5.0"
    second = arch_tool.generate_architecture(project, **args)
    assert second == first
    assert arch_path.read_bytes() == first_bytes

    text = first_bytes.decode("utf-8")
    assert "## Stack overview" in text
    assert "demo-project" in text
    assert "fastapi" in text and "requests" in text
    assert "## Entry points" in text and "`cli.py`" in text
    assert "## Tree" in text and "src/app.py" in text
    assert "lines" in text and "tokens" in text
    assert "## Key symbols" in text
    if first["parser_mode"] == "any_txt_parser":
        assert "hello" in text and "Greeter" in text
    for excluded in ("ignored.txt", "debug.log", "node_modules/pkg/index.js", ".venv/lib/junk.py"):
        assert excluded not in text.split("## Excluded / truncated", 1)[0]
    assert "ignored.txt" in text  # listed only in the excluded sample
    assert f"- commit: {head}" in text
    assert "- generated_at: 2026-01-02T03:04:05Z" in text
    assert f"- root: {project.resolve()}" in text

    exclude_file = project / ".git" / "info" / "exclude"
    lines = exclude_file.read_text(encoding="utf-8").splitlines()
    assert lines.count("ARCHITECTURE.md") == 1
    # Idempotent: a second generation does not duplicate the entry.
    arch_tool.generate_architecture(project, **args)
    lines = exclude_file.read_text(encoding="utf-8").splitlines()
    assert lines.count("ARCHITECTURE.md") == 1
    assert _git(project, "status", "--porcelain").strip() == ""
    # Forbidden parser artifacts must never appear in the user's repo root.
    for name in (".navguard_cache.json", "navguard.json", "navigator.md", "navigator_deep.md", "navigator_deep2.md"):
        assert not (project / name).exists()

    cache_path = archive_root / "cores" / "demo-project" / ".scan_cache.json"
    assert cache_path.is_file()
    cache = json.loads(cache_path.read_text(encoding="utf-8"))
    assert cache["root"] == str(project.resolve())
    assert cache["commit"] == head
    assert cache["architecture_sha256"] == first["sha256"]
    assert "src/app.py" in cache["files"]
    assert cache["files"]["src/app.py"]["hash"]
    # The cache stays outside the git tree.
    assert archive_root not in project.parents and project not in archive_root.parents


def test_architecture_fallback_is_deterministic_and_filters_same_way(tmp_path, monkeypatch):
    project, head = _make_project(tmp_path)
    archive_root = tmp_path / "archive-fallback"
    monkeypatch.setattr(arch_tool, "find_parser_exe", lambda: None)
    args = dict(
        archive_root=archive_root,
        slug="demo-project",
        exclude_git=True,
        generated_at="2026-01-02T03:04:05Z",
    )
    first = arch_tool.generate_architecture(project, **args)
    assert first["parser_mode"] == "fallback"
    assert first["parser_version"] == "python-fallback"
    first_bytes = (project / "ARCHITECTURE.md").read_bytes()
    second = arch_tool.generate_architecture(project, **args)
    assert second == first
    assert (project / "ARCHITECTURE.md").read_bytes() == first_bytes
    text = first_bytes.decode("utf-8")
    assert "src/app.py" in text and "ignored.txt" not in text.split("## Excluded / truncated", 1)[0]
    assert "node_modules" not in text.split("## Excluded / truncated", 1)[0]
    assert "hello" in text
    assert _git(project, "status", "--porcelain").strip() == ""
    assert f"- commit: {head}" in text


def test_parser_budget_not_consumed_by_ignored_directories(tmp_path):
    project = tmp_path / "budget-project"
    (project / "src").mkdir(parents=True)
    (project / "src" / "app.py").write_text("def main():\n    return 42\n", encoding="utf-8")
    (project / "src" / "util.py").write_text("def helper():\n    return 7\n", encoding="utf-8")
    (project / "cli.py").write_text("from src.app import main\n", encoding="utf-8")
    (project / "package.json").write_text('{"name": "budget-project"}\n', encoding="utf-8")
    (project / ".gitignore").write_text(".venv/\n", encoding="utf-8")
    junk_dir = project / ".venv" / "lib"
    junk_dir.mkdir(parents=True)
    for index in range(120):
        (junk_dir / f"junk_{index:03d}.py").write_text("JUNK = True\n", encoding="utf-8")

    result = arch_tool.scan_project(project, max_files=5)
    paths = [item.path for item in result.files]
    assert "src/app.py" in paths and "src/util.py" in paths and "cli.py" in paths
    assert all(not path.startswith(".venv/") for path in paths)
    assert result.parser_mode == "fallback"
    assert result.truncated is False


def test_gitignore_negation_and_dir_rules(tmp_path):
    matcher = arch_tool.GitIgnoreMatcher(
        [
            "# comment",
            "build/",
            "*.tmp",
            "!keep.tmp",
            "/root-only.txt",
            "docs/**/draft.md",
        ]
    )
    assert matcher.matches("build/out.o")
    assert matcher.matches("sub/build/out.o", is_dir=False)
    assert matcher.matches("a.tmp") and matcher.matches("dir/b.tmp")
    assert not matcher.matches("keep.tmp")
    assert matcher.matches("root-only.txt")
    assert not matcher.matches("sub/root-only.txt")
    assert matcher.matches("docs/a/b/draft.md")
    assert arch_tool.is_default_excluded("node_modules/x.js")
    assert arch_tool.is_default_excluded("src/.venv/x.py")
    assert not arch_tool.is_included("ignored.txt", arch_tool.GitIgnoreMatcher(["ignored.txt"]))
    assert not arch_tool.is_included("ARCHITECTURE.md", arch_tool.GitIgnoreMatcher([]))
