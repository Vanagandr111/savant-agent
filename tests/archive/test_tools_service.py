from __future__ import annotations

from pathlib import Path

from archive import arch_tool, service
from archive.vault import ArchiveVault
from tools.registry import registry
import tools.archive_tool
from tools.toolsets import TOOLSETS, _HERMES_CORE_TOOLS

ARCHIVE_TOOLS = (
    "archive_map",
    "archive_search",
    "archive_read",
    "archive_links",
    "archive_generate_architecture",
)


def test_tools_registered_statically_and_in_core_toolset():
    for name in ARCHIVE_TOOLS:
        entry = registry.get_entry(name)
        assert entry is not None, name
        assert entry.toolset == "archive"
        assert entry.schema["name"] == name
        assert entry.schema.get("description")
        assert name in _HERMES_CORE_TOOLS
    archive_toolset = TOOLSETS["archive"]
    assert set(archive_toolset["tools"]) == set(ARCHIVE_TOOLS)


def test_bundled_archive_memory_skill_exists():
    repo_root = Path(__file__).resolve().parents[2]
    skill = repo_root / "skills" / "note-taking" / "archive-memory" / "SKILL.md"
    assert skill.is_file()
    text = skill.read_text(encoding="utf-8")
    assert "name: archive-memory" in text
    assert "Two-stage search" in text
    assert "Search-Before-Write" in text
    assert "archive_search" in text and "archive_read" in text


def test_service_map_search_read_links_and_generate(tmp_path):
    vault = ArchiveVault(tmp_path / "archive")
    vault.init()
    vault.ensure_core("svc", name="Service Core", root=str(tmp_path / "proj"))
    vault.write_note(
        "cores/svc/wiki/entities/server.md",
        "---\nid: server\ntype: entity\ncore: svc\ntags: [backend]\n---\n\n# Server\n\nRoutes requests to the parser.\n",
    )
    vault.write_note(
        "cores/svc/wiki/entities/parser.md",
        "---\nid: parser\ntype: entity\ncore: svc\n---\n\n# Parser\n\nParses input; see [[svc/wiki/entities/server]].\n",
    )
    mapped = service.archive_map(vault=vault)
    assert mapped["ok"] is True
    assert "svc" in mapped["index"] and mapped["active_core"] is None

    res = service.archive_search("parser", core="svc", mode="fts", limit=5, vault=vault)
    assert res["ok"] and res["count"] >= 1
    assert res["results"][0]["reason"] == "fts"
    res = service.archive_search("Server", core="svc", mode="hybrid", limit=5, vault=vault)
    assert res["ok"] and res["count"] >= 1
    res = service.archive_search("svc", mode="tree", limit=5, vault=vault)
    assert res["ok"] and res["results"]

    read = service.archive_read("cores/svc/wiki/entities/server.md", vault=vault)
    assert read["ok"] and "Routes requests" in read["content"]
    assert read["truncated"] is False
    links = service.archive_links("cores/svc/wiki/entities/parser.md", vault=vault)
    assert links["ok"] and links["degree"] == 1
    assert links["outgoing"][0]["path"] == "cores/svc/wiki/entities/server.md"
    incoming = service.archive_links("cores/svc/wiki/entities/server.md", vault=vault)
    assert incoming["incoming"][0]["path"] == "cores/svc/wiki/entities/parser.md"

    project = tmp_path / "proj"
    project.mkdir()
    (project / "pyproject.toml").write_text("[project]\nname = 'svc-proj'\n", encoding="utf-8")
    gen = service.archive_generate_architecture(str(project), exclude_git=False, vault=vault, slug="svc")
    assert gen["ok"] is True
    assert (project / "ARCHITECTURE.md").is_file()
    assert gen["scan_cache"] and Path(gen["scan_cache"]).is_file()
    assert gen["parser_mode"] in {"any_txt_parser", "fallback"}

    bad = service.archive_search("", vault=vault)
    assert bad["ok"] is False
    bad = service.archive_read("../outside.md", vault=vault)
    assert bad["ok"] is False


def test_archive_read_bounds_large_note(tmp_path):
    vault = ArchiveVault(tmp_path / "archive")
    vault.init()
    vault.ensure_core("big")
    lines = [f"line {i}" for i in range(1, 451)]
    vault.write_note(
        "cores/big/wiki/entities/large.md",
        "---\nid: large\ntype: entity\ncore: big\n---\n\n" + "\n".join(lines) + "\n",
    )
    whole = service.archive_read("cores/big/wiki/entities/large.md", vault=vault)
    assert whole["ok"] is True and whole["truncated"] is True
    assert whole["total_lines"] == 6 + 450
    assert whole["end_line"] == 400
    assert len(whole["content"].splitlines()) == 400

    window = service.archive_read(
        "cores/big/wiki/entities/large.md", start_line=100, end_line=110, vault=vault
    )
    assert window["ok"] is True and window["truncated"] is True
    assert window["start_line"] == 100 and window["end_line"] == 110
    assert len(window["content"].splitlines()) == 11
    assert window["content"].splitlines()[0] == f"line {100 - 6}"

    tail = service.archive_read(
        "[[cores/big/wiki/entities/large.md]]", start_line=6 + 450, end_line=6 + 600, vault=vault
    )
    assert tail["ok"] is True and tail["end_line"] == 6 + 450 and tail["truncated"] is False
    assert tail["content"].splitlines()[-1] == "line 450"
