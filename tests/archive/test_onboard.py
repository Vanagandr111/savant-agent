from __future__ import annotations

import subprocess
from pathlib import Path

from archive import slash
from archive.onboard import GLOBAL_PATTERN_PATH, OVERVIEW_CARD, scan_project
from archive.vault import ArchiveVault, parse_frontmatter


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


def _make_project(tmp_path: Path) -> Path:
    project = tmp_path / "sample-app"
    (project / "core").mkdir(parents=True)
    (project / "tools").mkdir(parents=True)
    (project / ".venv" / "lib").mkdir(parents=True)
    (project / "package.json").write_text(
        '{"name": "sample-app", "dependencies": {"fastapi": "1.0.0"}}\n', encoding="utf-8"
    )
    (project / "pyproject.toml").write_text(
        "[project]\nname = 'sample-app'\ndependencies = ['requests>=2']\n", encoding="utf-8"
    )
    (project / "README.md").write_text(
        "# Sample App\n\nSample app for quant trading and archive onboarding.\n", encoding="utf-8"
    )
    (project / "cli.py").write_text("def main():\n    return 0\n", encoding="utf-8")
    (project / "core" / "engine.py").write_text(
        "class Engine:\n    def run(self):\n        return 'ok'\n", encoding="utf-8"
    )
    (project / "core" / "model.py").write_text("class Model:\n    pass\n", encoding="utf-8")
    (project / "tools" / "parser.py").write_text("def parse(value):\n    return value\n", encoding="utf-8")
    (project / "tools" / "render.py").write_text("def render(value):\n    return value\n", encoding="utf-8")
    (project / ".gitignore").write_text(".venv/\n", encoding="utf-8")
    (project / ".venv" / "lib" / "dummy.py").write_text("IGNORED = True\n", encoding="utf-8")
    _git(project, "init", "-q")
    _git(project, "config", "user.email", "onboard@example.invalid")
    _git(project, "config", "user.name", "Onboard Test")
    _git(project, "add", "-A")
    _git(project, "commit", "-q", "-m", "initial")
    return project


def test_scan_creates_architecture_cards_registry_and_is_idempotent(tmp_path):
    project = _make_project(tmp_path)
    home = tmp_path / "hermes"
    vault = ArchiveVault(tmp_path / "archive")
    vault.init()

    first = scan_project(str(project), hermes_home=home, vault=vault)
    assert first["ok"] is True, first
    assert first["status"] == "created"
    slug = "sample-app"
    assert first["slug"] == slug
    assert (project / "ARCHITECTURE.md").is_file()
    assert _git(project, "status", "--porcelain").strip() == ""
    for artifact in (".navguard_cache.json", "navguard.json", "navigator.md", "navigator_deep.md", "navigator_deep2.md"):
        assert not (project / artifact).exists()
    core_dir = vault.root / "cores" / slug
    for rel in ("INDEX.md", "LOG.md", "raw", "wiki/entities", "wiki/decisions", "wiki/gotchas", "wiki/concepts"):
        assert (core_dir / rel).exists(), rel

    overview_text = (core_dir / OVERVIEW_CARD).read_text(encoding="utf-8")
    overview_meta, _ = parse_frontmatter(overview_text)
    assert overview_meta["reviewed"] is False and overview_meta["auto_generated"] is True
    assert "quant trading" in overview_text
    assert f"[[{slug}/wiki/entities/core|core]]" in overview_text
    assert f"[[{slug}/wiki/entities/tools|tools]]" in overview_text
    assert "[[_core/patterns/project-architecture]]" in overview_text
    for module in ("core", "tools"):
        card_path = core_dir / "wiki" / "entities" / f"{module}.md"
        assert card_path.is_file()
        card_text = card_path.read_text(encoding="utf-8")
        meta, _ = parse_frontmatter(card_text)
        assert meta["reviewed"] is False and meta["auto_generated"] is True
        assert f"[[{slug}/wiki/concepts/project-overview]]" in card_text
        assert "[[_core/patterns/project-architecture]]" in card_text
        assert "## Links" not in card_text
    assert (vault.root / GLOBAL_PATTERN_PATH).is_file()

    registry_text = (vault.root / "_core" / "INDEX.md").read_text(encoding="utf-8")
    assert slug in registry_text and str(project.resolve()) in registry_text
    assert "ARCHITECTURE.md" in registry_text
    rows = vault.registry_rows()
    assert slug in rows and int(rows[slug]["notes"]) >= 3
    assert "ARCHITECTURE.md" in rows[slug]["architecture"]
    core_index = (core_dir / "INDEX.md").read_text(encoding="utf-8")
    assert OVERVIEW_CARD in core_index and "wiki/entities/core.md" in core_index
    assert "wiki/entities/tools.md" in core_index
    core_log = (core_dir / "LOG.md").read_text(encoding="utf-8")
    assert "action=scan" in core_log

    found = vault.index.search_fts("quant trading", core=slug, limit=10)
    assert any(item["path"] == f"cores/{slug}/{OVERVIEW_CARD}" for item in found)
    links = vault.index.outgoing_links(f"cores/{slug}/{OVERVIEW_CARD}")
    assert any(item["raw"] == f"{slug}/wiki/entities/core" and item["resolved"] for item in links)
    assert any(item["raw"] == "_core/patterns/project-architecture" and item["resolved"] for item in links)

    arch_bytes = (project / "ARCHITECTURE.md").read_bytes()
    core_files_before = sorted(p.relative_to(core_dir).as_posix() for p in core_dir.rglob("*") if p.is_file())
    second = scan_project(str(project), hermes_home=home, vault=vault)
    assert second["ok"] and second["status"] == "up_to_date"
    assert second["cards_created"] == 0 and second["cards_updated"] == 0
    assert (project / "ARCHITECTURE.md").read_bytes() == arch_bytes
    assert sorted(p.relative_to(core_dir).as_posix() for p in core_dir.rglob("*") if p.is_file()) == core_files_before

    # Project change -> regenerate architecture and refresh cards.
    (project / "core" / "newmod.py").write_text("def extra():\n    return 1\n", encoding="utf-8")
    third = scan_project(str(project), hermes_home=home, vault=vault)
    assert third["ok"] and third["status"] == "updated"
    assert third["architecture_updated"] is True
    assert (project / "ARCHITECTURE.md").read_bytes() != arch_bytes
    assert third["cards_updated"] >= 1
    core_card = (core_dir / "wiki" / "entities" / "core.md").read_text(encoding="utf-8")
    new_overview = (core_dir / OVERVIEW_CARD).read_text(encoding="utf-8")
    assert "newmod.py" in core_card
    assert "3 files" in new_overview


def test_scan_preserves_reviewed_notes_even_with_force(tmp_path):
    project = _make_project(tmp_path)
    home = tmp_path / "hermes"
    vault = ArchiveVault(tmp_path / "archive")
    vault.init()
    first = scan_project(str(project), hermes_home=home, vault=vault)
    assert first["ok"]
    tools_card = vault.root / "cores" / "sample-app" / "wiki" / "entities" / "tools.md"
    manual = (
        "---\n"
        "id: tools\n"
        "type: entity\n"
        "core: sample-app\n"
        "title: Tools (hand-reviewed)\n"
        "reviewed: true\n"
        "auto_generated: false\n"
        "---\n\n"
        "# Tools\n\nHand-written content that onboarding must never overwrite.\n"
    )
    tools_card.write_text(manual, encoding="utf-8")
    before = tools_card.read_bytes()
    forced = scan_project(str(project), force=True, hermes_home=home, vault=vault)
    assert forced["ok"] and forced["status"] == "updated"
    assert forced["cards_skipped"] >= 1
    assert tools_card.read_bytes() == before


def test_archive_slash_command_is_registered_in_registry_and_desktop_map():
    from hermes_cli.commands import desktop_surface_registry, resolve_command

    cmd = resolve_command("archive")
    assert cmd is not None
    assert cmd.name == "archive"
    assert set(cmd.subcommands or ()) == {"status", "scan", "ingest", "lint"}
    assert "/archive" in desktop_surface_registry()
    assert desktop_surface_registry()["/archive"] is None
    from gateway.session_commands import command_verdict

    assert command_verdict("archive", "status") == "control"
    assert command_verdict("archive", "scan") == "control"


def test_archive_slash_status_scan_and_stage4_stubs(tmp_path):
    project = _make_project(tmp_path)
    home = tmp_path / "hermes"
    vault = ArchiveVault(tmp_path / "archive")
    vault.init()
    scanned = slash.run_archive_command(f"scan {project}", hermes_home=home, vault=vault)
    assert "Archive scan: created" in scanned
    assert "ARCHITECTURE.md" in scanned
    assert "cores/sample-app" in scanned.replace("\\", "/")
    assert "Cards:" in scanned
    assert "archive-onboard" in scanned

    status = slash.run_archive_command("status", cwd=str(project), hermes_home=home, vault=vault)
    assert "Archive status" in status
    assert "sample-app" in status
    assert "notes=" in status and "links=" in status
    assert "architecture=up to date" in status

    status_slug = slash.run_status(slug="sample-app", cwd=str(project), hermes_home=home, vault=vault)
    assert "sample-app" in status_slug and "architecture=up to date" in status_slug
    bad = slash.run_status(slug="missing-core", hermes_home=home, vault=vault)
    assert "Core not found" in bad

    again = slash.run_archive_command("scan", cwd=str(project), hermes_home=home, vault=vault)
    assert "up_to_date" in again
    by_slug = slash.run_archive_command("scan sample-app", hermes_home=home, vault=vault)
    assert "sample-app" in by_slug and ("up_to_date" in by_slug or "updated" in by_slug)
    forced = slash.run_archive_command("scan sample-app --force", hermes_home=home, vault=vault)
    assert "Archive scan:" in forced and "Cards:" in forced

    ingest_text = slash.run_archive_command("ingest", vault=vault)
    assert "Archive ingest" in ingest_text
    lint_text = slash.run_archive_command("lint", vault=vault)
    assert "Archive lint:" in lint_text
    help_text = slash.run_archive_command("", vault=vault)
    assert "/archive ingest" in help_text and "/archive lint" in help_text and "/archive save" in help_text
    assert "Unknown /archive subcommand" in slash.run_archive_command("wat", vault=vault)
