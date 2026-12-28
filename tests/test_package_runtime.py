"""The payload packager ships an allowlisted tree, not whatever is in the root.

The regression this pins: a stray interpreter install (`Python/`, 162 MB) landed
in the repo root during a test run and an exclusion-based packager shipped every
byte of it to clients. With an allowlist, a directory nobody listed simply does
not exist as far as the payload is concerned.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT = REPO_ROOT / "scripts" / "package-runtime.py"


def _load_packager():
    spec = importlib.util.spec_from_file_location("package_runtime_under_test", SCRIPT)
    assert spec and spec.loader, f"cannot load {SCRIPT}"
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _write(root: Path, relative: str, content: str = "x\n") -> None:
    target = root / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


def test_a_stray_root_directory_is_not_shipped(tmp_path: Path) -> None:
    packager = _load_packager()
    _write(tmp_path, "hermes_cli/main.py")
    _write(tmp_path, "Python/pythoncore-3.15-64/python.exe")  # the real intruder
    _write(tmp_path, "random-scratch/notes.md")

    arcs = [arcname for _, arcname in packager.collect(tmp_path)]

    assert "hermes_cli/main.py" in arcs
    assert not any(arc.startswith("Python/") for arc in arcs)
    assert not any(arc.startswith("random-scratch/") for arc in arcs)


def test_allowlisted_directories_are_shipped(tmp_path: Path) -> None:
    packager = _load_packager()
    for directory in ("agent", "gateway", "pm", "plugins", "atlas"):
        _write(tmp_path, f"{directory}/__init__.py")

    arcs = [arcname for _, arcname in packager.collect(tmp_path)]

    for directory in ("agent", "gateway", "pm", "plugins", "atlas"):
        assert f"{directory}/__init__.py" in arcs


def test_website_ships_only_its_docs(tmp_path: Path) -> None:
    packager = _load_packager()
    _write(tmp_path, "website/docs/index.mdx")
    _write(tmp_path, "website/src/App.tsx")  # the site itself is not runtime
    _write(tmp_path, "website/docs/guides/setup.md")

    arcs = [arcname for _, arcname in packager.collect(tmp_path)]

    assert "website/docs/index.mdx" in arcs
    assert "website/docs/guides/setup.md" in arcs
    assert "website/src/App.tsx" not in arcs


def test_build_output_and_tests_inside_an_allowed_tree_are_dropped(tmp_path: Path) -> None:
    packager = _load_packager()
    _write(tmp_path, "plugins/model-providers/savant/savant_core.py")
    _write(tmp_path, "plugins/model-providers/savant/tests/test_core.py")
    _write(tmp_path, "plugins/node_modules/dep/index.js")
    _write(tmp_path, "plugins/__pycache__/core.cpython-314.pyc")

    arcs = [arcname for _, arcname in packager.collect(tmp_path)]

    assert "plugins/model-providers/savant/savant_core.py" in arcs
    assert not any("/tests/" in arc for arc in arcs)
    assert not any("node_modules" in arc for arc in arcs)
    assert not any("__pycache__" in arc for arc in arcs)


def test_hidden_directories_never_ship(tmp_path: Path) -> None:
    packager = _load_packager()
    _write(tmp_path, "hermes_cli/main.py")
    _write(tmp_path, ".git/config")
    _write(tmp_path, ".venv/lib/site.py")

    arcs = [arcname for _, arcname in packager.collect(tmp_path)]

    assert arcs == ["hermes_cli/main.py"]


def test_root_files_are_code_and_declared_dependencies_only(tmp_path: Path) -> None:
    packager = _load_packager()
    _write(tmp_path, "run_agent.py")
    _write(tmp_path, "pyproject.toml")
    _write(tmp_path, "uv.lock")
    _write(tmp_path, "tmp-apache.py")  # scratch, excluded by name
    _write(tmp_path, "package.json")  # the shell's, not the backend's

    arcs = [arcname for _, arcname in packager.collect(tmp_path)]

    assert "run_agent.py" in arcs
    assert "pyproject.toml" in arcs
    assert "uv.lock" in arcs
    assert "tmp-apache.py" not in arcs
    assert "package.json" not in arcs


def test_the_real_repository_never_selects_its_own_junk() -> None:
    """Against the actual checkout: no interpreter, no shell, no test suite."""
    packager = _load_packager()
    arcs = [arcname for _, arcname in packager.collect(REPO_ROOT)]

    assert arcs, "selecting nothing means the allowlist rotted"
    assert not any(arc.startswith("Python/") for arc in arcs)
    assert not any(arc.startswith(("apps/", "tests/", "node_modules/")) for arc in arcs)
    assert "pyproject.toml" in arcs
    assert "hermes_cli/main.py" in arcs
    # The seed source the Atlas auto-seed depends on.
    assert any(arc.startswith("website/docs/") for arc in arcs)


def test_savant_bundled_mode_skills_ship_in_the_runtime() -> None:
    """Скиллы режимов plan/grill-me едут в payload вместе с плагином savant.

    Они лежат в plugins/model-providers/savant/bundled_skills/ (не в tests/), поэтому
    allowlist каталога plugins обязан их включать: после апдейта плагин раскладывает
    их в ~/.hermes/skills через ensure_bundled_skills().
    """
    packager = _load_packager()
    arcs = [arcname for _, arcname in packager.collect(REPO_ROOT)]

    assert "plugins/model-providers/savant/bundled_skills/plan/SKILL.md" in arcs
    assert "plugins/model-providers/savant/bundled_skills/grill-me/SKILL.md" in arcs


def test_savant_consensus_prompt_and_code_ship_in_the_runtime() -> None:
    """Новые файлы консенсуса (промпт, ядро плагина) входят в payload автоматически."""
    packager = _load_packager()
    arcs = [arcname for _, arcname in packager.collect(REPO_ROOT)]

    assert "plugins/model-providers/savant/planning/advisor_consensus.md" in arcs
    assert "plugins/model-providers/savant/planning/advisor_read.md" in arcs
    assert "plugins/model-providers/savant/savant_core.py" in arcs
    # тесты плагина в payload не едут
    assert not any("plugins/model-providers/savant/tests/" in arc for arc in arcs)
