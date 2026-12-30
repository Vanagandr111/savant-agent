from __future__ import annotations

from pathlib import Path

from atlas import arch_tool, service
from atlas.vault import AtlasVault
from tools.registry import registry
import tools.atlas_tool
from tools.toolsets import TOOLSETS, _HERMES_CORE_TOOLS

ATLAS_TOOLS = (
    "atlas_map",
    "atlas_search",
    "atlas_librarian",
    "atlas_read",
    "atlas_links",
    "atlas_core_digest",
    "atlas_upsert_note",
    "atlas_delete_note",
    "atlas_file_back",
    "atlas_generate_architecture",
)


def test_tools_registered_statically_and_in_core_toolset():
    for name in ATLAS_TOOLS:
        entry = registry.get_entry(name)
        assert entry is not None, name
        assert entry.toolset == "atlas"
        assert entry.schema["name"] == name
        assert entry.schema.get("description")
        assert name in _HERMES_CORE_TOOLS
    atlas_toolset = TOOLSETS["atlas"]
    assert set(atlas_toolset["tools"]) == set(ATLAS_TOOLS)


def test_bundled_atlas_memory_skill_exists():
    repo_root = Path(__file__).resolve().parents[2]
    skill = repo_root / "skills" / "note-taking" / "atlas-memory" / "SKILL.md"
    assert skill.is_file()
    text = skill.read_text(encoding="utf-8")
    assert "name: atlas-memory" in text
    assert "Two-stage search" in text
    assert "Search-Before-Write" in text
    assert "atlas_search" in text and "atlas_read" in text
    assert "atlas_upsert_note" in text and "/atlas scan" in text
    onboard_skill = repo_root / "skills" / "note-taking" / "atlas-onboard" / "SKILL.md"
    assert onboard_skill.is_file()
    onboard_text = onboard_skill.read_text(encoding="utf-8")
    assert "name: atlas-onboard" in onboard_text
    assert "atlas_upsert_note" in onboard_text
    assert "ARCHITECTURE.md" in onboard_text
    assert "Do not read the entire repository" in onboard_text or "Never read the whole codebase" in onboard_text


def test_service_map_search_read_links_and_generate(tmp_path):
    vault = AtlasVault(tmp_path / "atlas")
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
    mapped = service.atlas_map(vault=vault)
    assert mapped["ok"] is True
    assert "svc" in mapped["index"] and mapped["active_core"] is None

    res = service.atlas_search("parser", core="svc", mode="fts", limit=5, vault=vault)
    assert res["ok"] and res["count"] >= 1
    assert res["results"][0]["reason"] == "fts"
    res = service.atlas_search("Server", core="svc", mode="hybrid", limit=5, vault=vault)
    assert res["ok"] and res["count"] >= 1
    res = service.atlas_search("svc", mode="tree", limit=5, vault=vault)
    assert res["ok"] and res["results"]

    read = service.atlas_read("cores/svc/wiki/entities/server.md", vault=vault)
    assert read["ok"] and "Routes requests" in read["content"]
    assert read["truncated"] is False
    links = service.atlas_links("cores/svc/wiki/entities/parser.md", vault=vault)
    assert links["ok"] and links["degree"] == 1
    assert links["outgoing"][0]["path"] == "cores/svc/wiki/entities/server.md"
    incoming = service.atlas_links("cores/svc/wiki/entities/server.md", vault=vault)
    assert incoming["incoming"][0]["path"] == "cores/svc/wiki/entities/parser.md"
    digest = service.atlas_core_digest("svc", vault=vault)
    assert digest["ok"] is True and digest["total"] == 2 and digest["truncated"] is False
    by_path = {item["path"]: item for item in digest["notes"]}
    parser = by_path["cores/svc/wiki/entities/parser.md"]
    assert parser["headings"] == ["Parser"]
    assert "Parses input" in parser["summary"]
    assert parser["links_out"] == 1
    server = by_path["cores/svc/wiki/entities/server.md"]
    assert server["links_in"] == 1
    assert service.atlas_core_digest("../bad", vault=vault)["ok"] is False

    project = tmp_path / "proj"
    project.mkdir()
    (project / "pyproject.toml").write_text("[project]\nname = 'svc-proj'\n", encoding="utf-8")
    gen = service.atlas_generate_architecture(str(project), exclude_git=False, vault=vault, slug="svc")
    assert gen["ok"] is True
    assert (project / "ARCHITECTURE.md").is_file()
    assert gen["scan_cache"] and Path(gen["scan_cache"]).is_file()
    assert gen["parser_mode"] in {"any_txt_parser", "fallback"}

    bad = service.atlas_search("", vault=vault)
    assert bad["ok"] is False
    bad = service.atlas_read("../outside.md", vault=vault)
    assert bad["ok"] is False


def test_atlas_search_excludes_log_and_schema_by_default(tmp_path):
    vault = AtlasVault(tmp_path / "atlas")
    vault.init()
    vault.ensure_core("logcore")
    vault.write_note(
        "cores/logcore/wiki/entities/n.md",
        "---\nid: n\ntype: entity\ncore: logcore\n---\n\n# N\n\nplain body only.\n",
    )
    vault.append_log("manual", "secretlogtoken inside the journal", core="logcore")
    default = service.atlas_search("secretlogtoken", core="logcore", mode="fts", vault=vault)
    assert default["ok"] is True and default["count"] == 0
    with_system = service.atlas_search(
        "secretlogtoken", core="logcore", mode="fts", include_system=True, vault=vault
    )
    assert with_system["ok"] is True
    assert any(item["path"].endswith("/LOG.md") for item in with_system["results"])


def test_atlas_upsert_note_create_update_similar_and_reviewed_protection(tmp_path):
    vault = AtlasVault(tmp_path / "atlas")
    vault.init()
    created = service.atlas_upsert_note(
        "demo",
        "entities",
        "parser",
        "Parser service",
        "# Parser service\n\nTokenizes quasar input and calls [[demo/wiki/entities/indexer]].\n",
        tags=["parser", "core"],
        links=["demo/wiki/entities/indexer"],
        source_session="sess-1",
        vault=vault,
    )
    assert created["ok"] is True and created["status"] == "created"
    rel = "cores/demo/wiki/entities/parser.md"
    assert created["path"] == rel
    # Immediate FTS5 + link index.
    found = service.atlas_search("quasar", core="demo", mode="fts", vault=vault)
    assert [item["path"] for item in found["results"]] == [rel]
    links = service.atlas_links(rel, vault=vault)
    assert links["ok"] and any(
        item["raw"] == "demo/wiki/entities/indexer" and item["resolved"] is False
        for item in links["outgoing"]
    )
    assert "demo/wiki/entities/indexer" in (vault.root / rel).read_text(encoding="utf-8")
    # Core INDEX is updated and the core is registered.
    core_index = (vault.root / "cores" / "demo" / "INDEX.md").read_text(encoding="utf-8")
    assert "parser.md" in core_index and "Parser service" in core_index
    assert "demo" in (vault.root / "_core" / "INDEX.md").read_text(encoding="utf-8")
    log_text = (vault.root / "cores" / "demo" / "LOG.md").read_text(encoding="utf-8")
    assert "action=create" in log_text

    # A similar title/body returns similar_existing.
    similar = service.atlas_upsert_note(
        "demo",
        "entities",
        "parser2",
        "Parser service",
        "Another parser service for quasar input.",
        vault=vault,
    )
    assert similar["ok"] and similar["status"] == "created"
    assert any(item["path"] == rel for item in similar["similar_existing"])

    # Wrong category/slug rejected.
    bad = service.atlas_upsert_note("demo", "bogus", "x", "T", "B", vault=vault)
    assert bad["ok"] is False
    bad_slug = service.atlas_upsert_note("demo", "entities", "Bad Slug!", "T", "B", vault=vault)
    assert bad_slug["ok"] is False

    # Same slug update rewrites FTS and reports updated.
    updated = service.atlas_upsert_note(
        "demo",
        "entities",
        "parser",
        "Parser service",
        "Now mentions nebula only.",
        vault=vault,
    )
    assert updated["ok"] and updated["status"] == "updated" and updated["existing"] is True
    assert rel not in [
        item["path"]
        for item in service.atlas_search("quasar", core="demo", mode="fts", vault=vault)["results"]
    ]
    nebula = service.atlas_search("nebula", core="demo", mode="fts", vault=vault)
    assert [item["path"] for item in nebula["results"]] == [rel]

    # reviewed: true is protected unless force=True.
    reviewed = service.atlas_upsert_note(
        "demo",
        "decisions",
        "adr-one",
        "ADR one",
        "Decision body.",
        reviewed=True,
        vault=vault,
    )
    assert reviewed["ok"] and reviewed["status"] == "created"
    before = (vault.root / "cores/demo/wiki/decisions/adr-one.md").read_bytes()
    refused = service.atlas_upsert_note(
        "demo",
        "decisions",
        "adr-one",
        "ADR one changed",
        "Changed body.",
        vault=vault,
    )
    assert refused["ok"] is False and refused["status"] == "reviewed_protected"
    assert (vault.root / "cores/demo/wiki/decisions/adr-one.md").read_bytes() == before
    forced = service.atlas_upsert_note(
        "demo",
        "decisions",
        "adr-one",
        "ADR one changed",
        "Changed body.",
        force=True,
        vault=vault,
    )
    assert forced["ok"] and forced["status"] == "updated"


def test_atlas_read_bounds_large_note(tmp_path):
    vault = AtlasVault(tmp_path / "atlas")
    vault.init()
    vault.ensure_core("big")
    lines = [f"line {i}" for i in range(1, 451)]
    vault.write_note(
        "cores/big/wiki/entities/large.md",
        "---\nid: large\ntype: entity\ncore: big\n---\n\n" + "\n".join(lines) + "\n",
    )
    whole = service.atlas_read("cores/big/wiki/entities/large.md", vault=vault)
    assert whole["ok"] is True and whole["truncated"] is True
    assert whole["total_lines"] == 6 + 450
    assert whole["end_line"] == 400
    assert len(whole["content"].splitlines()) == 400

    window = service.atlas_read(
        "cores/big/wiki/entities/large.md", start_line=100, end_line=110, vault=vault
    )
    assert window["ok"] is True and window["truncated"] is True
    assert window["start_line"] == 100 and window["end_line"] == 110
    assert len(window["content"].splitlines()) == 11
    assert window["content"].splitlines()[0] == f"line {100 - 6}"

    tail = service.atlas_read(
        "[[cores/big/wiki/entities/large.md]]", start_line=6 + 450, end_line=6 + 600, vault=vault
    )
    assert tail["ok"] is True and tail["end_line"] == 6 + 450 and tail["truncated"] is False
    assert tail["content"].splitlines()[-1] == "line 450"


def test_atlas_file_back_and_secret_guard(tmp_path):
    vault = AtlasVault(tmp_path / "atlas")
    vault.init()
    vault.ensure_core("demo", name="Demo", root=str(tmp_path / "demo"))
    saved = service.atlas_file_back(
        "Parser Retry Policy",
        "Retry parser failures at most twice, then surface the error.",
        core="demo",
        category="decisions",
        tags=["retry"],
        source_session="sess-42",
        vault=vault,
    )
    assert saved["ok"] and saved["status"] == "created" and saved["surface"] == "file_back"
    rel = saved["path"]
    assert rel == "cores/demo/wiki/decisions/parser-retry-policy.md"
    assert "Parser Retry Policy" in (vault.root / "cores/demo/INDEX.md").read_text(encoding="utf-8")
    assert "action=create" in (vault.root / "cores/demo/LOG.md").read_text(encoding="utf-8")
    assert service.atlas_search("retry parser failures", core="demo", mode="fts", vault=vault)["count"] >= 1

    blocked = service.atlas_file_back(
        "Leaked Key",
        "Do not store sk-1234567890abcdefghijklmnop in a note.",
        core="demo",
        category="gotchas",
        vault=vault,
    )
    assert blocked["ok"] is False and blocked["status"] == "secret_blocked" and blocked["findings"]
    assert not (vault.root / "cores/demo/wiki/gotchas/leaked-key.md").exists()
    assert "secret_blocked" in (vault.root / "_core/LOG.md").read_text(encoding="utf-8")
    # The atlas_file_back tool schema exposes the static native parameters.
    entry = registry.get_entry("atlas_file_back")
    assert entry is not None
    props = entry.schema["parameters"]["properties"]
    assert {"title", "content", "core", "category", "links", "source_session"} <= set(props)
