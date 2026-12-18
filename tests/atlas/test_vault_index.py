from __future__ import annotations

from pathlib import Path

import pytest

from atlas import service
from atlas.vault import AtlasVault, WIKI_SUBDIRS


def _vault(tmp_path: Path) -> AtlasVault:
    vault = AtlasVault(tmp_path / "atlas")
    vault.init()
    return vault


def test_vault_init_and_core_layout(tmp_path):
    vault = _vault(tmp_path)
    root = vault.root
    for rel in (
        "_core/SCHEMA.md",
        "_core/INDEX.md",
        "_core/LOG.md",
        "_core/identity",
        "_core/patterns",
        "cores",
    ):
        assert (root / rel).exists(), rel
    schema = (root / "_core" / "SCHEMA.md").read_text(encoding="utf-8")
    for field in ("id", "type", "core", "tags", "links", "reviewed", "source_session", "commit", "updated"):
        assert field in schema
    assert "[[slug/note|alias]]" in schema and "[[_core/...]]" in schema or "[[_core/" in schema

    core = vault.ensure_core("demo-core", name="Demo Core", root="/tmp/demo", project_id="p1")
    assert core == root / "cores" / "demo-core"
    for sub in ("INDEX.md", "LOG.md", "raw", *(f"wiki/{name}" for name in WIKI_SUBDIRS)):
        assert (core / sub).exists(), sub
    registry = (root / "_core" / "INDEX.md").read_text(encoding="utf-8")
    assert "demo-core" in registry and "Demo Core" in registry and "/tmp/demo" in registry
    # Idempotent: a second ensure does not duplicate the registry row.
    vault.ensure_core("demo-core", name="Demo Core", root="/tmp/demo", project_id="p1")
    assert (root / "_core" / "INDEX.md").read_text(encoding="utf-8").count("| demo-core |") == 1


def test_fail_closed_paths_and_atomic_logs(tmp_path):
    vault = _vault(tmp_path)
    for bad in ("../outside.md", "cores/../escape.md", "/abs.md", "index.db", "notes.md"):
        with pytest.raises(ValueError):
            vault.write_note(bad, "x")
    vault.ensure_core("safe")
    log_path = vault.append_log("test-action", "hello log", core="safe")
    text = log_path.read_text(encoding="utf-8")
    assert text.startswith("# Atlas Log") and "actor=agent" in text and "action=test-action" in text
    vault.write_note(
        "cores/safe/wiki/entities/n.md",
        "---\nid: n\ntype: entity\ncore: safe\ntags: [one, two]\nreviewed: true\n---\n\n# Note N\n",
    )
    core_log = (vault.root / "cores" / "safe" / "LOG.md").read_text(encoding="utf-8")
    assert core_log.startswith("# Atlas Log")
    assert "action=write" in core_log and "cores/safe/wiki/entities/n.md" in core_log
    vault.delete_note("cores/safe/wiki/entities/n.md")
    core_log = (vault.root / "cores" / "safe" / "LOG.md").read_text(encoding="utf-8")
    assert "action=delete" in core_log
    # no temp files left behind
    assert not list(vault.root.rglob("*.tmp"))


def test_incremental_links_fts_and_rebuild(tmp_path):
    vault = _vault(tmp_path)
    vault.ensure_core("alpha", name="Alpha")
    vault.ensure_core("beta", name="Beta")
    vault.write_note(
        "cores/beta/wiki/entities/parser.md",
        "---\nid: parser\ntype: entity\ncore: beta\ntags: [parsing]\n---\n\n# Parser\n\nThe quasar parser tokenizes input.\n",
    )
    alpha_path = "cores/alpha/wiki/entities/app.md"
    vault.write_note(
        alpha_path,
        "---\nid: app\ntype: entity\ncore: alpha\ntags: [app]\n---\n\n# App\n\n"
        "Uses [[beta/wiki/entities/parser]] and [[_core/patterns/flow]] and [[missing-note]].\n",
    )
    index = vault.index
    outgoing = {item["raw"]: item for item in index.outgoing_links(alpha_path)}
    assert outgoing["beta/wiki/entities/parser"]["resolved"] is True
    assert outgoing["beta/wiki/entities/parser"]["path"] == "cores/beta/wiki/entities/parser.md"
    assert outgoing["_core/patterns/flow"]["resolved"] is False
    assert outgoing["missing-note"]["resolved"] is False

    # Creating the previously missing target resolves the pending link.
    vault.write_note(
        "_core/patterns/flow.md",
        "---\nid: flow\ntype: concept\ncore: _core\ntags: [pattern]\n---\n\n# Flow\n\nPattern body.\n",
    )
    outgoing = {item["raw"]: item for item in index.outgoing_links(alpha_path)}
    assert outgoing["_core/patterns/flow"]["resolved"] is True
    assert outgoing["_core/patterns/flow"]["path"] == "_core/patterns/flow.md"

    # FTS finds the beta note; an update replaces old terms in the index.
    found = index.search_fts("quasar", limit=5)
    assert [item["path"] for item in found] == ["cores/beta/wiki/entities/parser.md"]
    assert "quasar" in found[0]["snippet"].lower() or found[0]["title"] == "Parser"
    vault.write_note(
        "cores/beta/wiki/entities/parser.md",
        "---\nid: parser\ntype: entity\ncore: beta\ntags: [parsing]\n---\n\n# Parser\n\nNow mentions nebula only.\n",
    )
    assert index.search_fts("quasar", limit=5) == []
    assert [item["path"] for item in index.search_fts("nebula", limit=5)] == ["cores/beta/wiki/entities/parser.md"]

    # Deleting a target turns inbound edges unresolved.
    vault.delete_note("cores/beta/wiki/entities/parser.md")
    outgoing = {item["raw"]: item for item in index.outgoing_links(alpha_path)}
    assert outgoing["beta/wiki/entities/parser"]["resolved"] is False
    assert index.search_fts("nebula", limit=5) == []

    rebuilt = vault.rebuild_index()
    assert rebuilt >= 3
    assert index.search_fts("quasar", limit=5) == []


def test_fts_boost_order_and_core_filter(tmp_path):
    vault = _vault(tmp_path)
    for core in ("a", "b", "_core"):
        slug = core if core != "_core" else "_core"
        if core != "_core":
            vault.ensure_core(core)
        path = f"{'cores/' + slug if core != '_core' else '_core'}/wiki/entities/item.md" if core != "_core" else "_core/patterns/item.md"
        if core == "_core":
            path = "_core/patterns/item.md"
        vault.write_note(
            path,
            f"---\nid: item-{core}\ntype: entity\ncore: {core}\ntags: [shared]\n---\n\n# Item\n\nsharedterm boostword\n",
        )
    results = vault.index.search_fts("sharedterm", active_core="b", limit=8)
    cores = [item["core"] for item in results]
    assert cores[0] == "b"
    assert cores[1] == "_core"
    assert "a" in cores
    only_a = vault.index.search_fts("sharedterm", core="a", limit=8)
    assert only_a and all(item["core"] == "a" for item in only_a)


def test_hybrid_degree_cap_on_artificial_hub(tmp_path):
    vault = _vault(tmp_path)
    vault.ensure_core("graph")
    hub = "cores/graph/wiki/entities/hub.md"
    leaf_links = []
    for i in range(32):
        leaf = f"cores/graph/wiki/entities/leaf-{i:02d}.md"
        vault.write_note(
            leaf,
            f"---\nid: leaf-{i}\ntype: entity\ncore: graph\n---\n\n# Leaf {i}\n\nleafword unique {i}\n",
        )
        leaf_links.append(f"[[graph/wiki/entities/leaf-{i:02d}]]")
    vault.write_note(
        hub,
        "---\nid: hub\ntype: entity\ncore: graph\n---\n\n# Hub\n\nhubmarker central. "
        + " ".join(leaf_links)
        + "\n",
    )
    index = vault.index
    assert index.degree(hub) == 32
    hub_hits = index.search_hybrid("hubmarker", limit=8)
    assert [item["path"] for item in hub_hits] == [hub]
    assert all(not item["reason"].startswith("graph-1hop") for item in hub_hits)

    seed = "cores/graph/wiki/entities/seed.md"
    neighbor_paths = []
    seed_links = []
    for i in range(3):
        neighbor = f"cores/graph/wiki/entities/neighbor-{i}.md"
        vault.write_note(
            neighbor,
            f"---\nid: neighbor-{i}\ntype: entity\ncore: graph\n---\n\n# Neighbor {i}\n\nneighborword {i}\n",
        )
        neighbor_paths.append(neighbor)
        seed_links.append(f"[[graph/wiki/entities/neighbor-{i}]]")
    vault.write_note(
        seed,
        "---\nid: seed\ntype: entity\ncore: graph\n---\n\n# Seed\n\ncentermarker something. "
        + " ".join(seed_links)
        + "\n",
    )
    assert index.degree(seed) == 3
    hits = index.search_hybrid("centermarker", limit=8)
    paths = [item["path"] for item in hits]
    assert paths[0] == seed
    assert set(neighbor_paths).issubset(paths)
    assert all("graph-1hop:" in item["reason"] for item in hits[1:])
    # limit is respected and fts stays graph-free
    assert len(index.search_hybrid("centermarker", limit=2)) == 2
    assert [item["path"] for item in index.search_fts("centermarker", limit=8)] == [seed]


def test_tree_search_reads_indexes_and_service_modes(tmp_path):
    vault = _vault(tmp_path)
    vault.ensure_core("webapp", name="Web App", root="/work/webapp")
    vault.write_note(
        "cores/webapp/INDEX.md",
        "# Core: Web App (webapp)\n\n- `wiki/entities/server.md` — server entity\n",
    )
    vault.write_note(
        "cores/webapp/wiki/entities/server.md",
        "---\nid: server\ntype: entity\ncore: webapp\n---\n\n# Server\n\nHandles requests.\n",
    )
    tree = vault.index.search_tree("server", limit=8)
    assert tree and tree[0]["reason"] == "tree-index"
    result = service.atlas_search("server", mode="tree", vault=vault)
    assert result["ok"] and result["count"] >= 1
    result = service.atlas_search("webapp", mode="tree", vault=vault)
    assert result["ok"] and any(item["reason"] == "tree-index" for item in result["results"])


def test_legacy_archive_dir_migrates_to_atlas(tmp_path):
    from atlas.vault import atlas_root

    home = tmp_path / "profile"
    legacy = home / "archive" / "_core"
    legacy.mkdir(parents=True)
    (legacy / "INDEX.md").write_text("legacy index", encoding="utf-8")
    (legacy.parent / "cores").mkdir()
    (legacy.parent / "cores" / "keep.txt").write_text("keep", encoding="utf-8")
    root = atlas_root(home)
    assert root == home / "atlas"
    assert (root / "_core" / "INDEX.md").read_text(encoding="utf-8") == "legacy index"
    assert (root / "cores" / "keep.txt").read_text(encoding="utf-8") == "keep"
    assert not (home / "archive").exists()

    # Merging into an existing atlas root keeps existing files and moves missing ones.
    existing = home / "atlas" / "extra"
    existing.mkdir(parents=True)
    (existing / "old.txt").write_text("already here", encoding="utf-8")
    legacy2 = home / "archive" / "extra"
    legacy2.mkdir(parents=True)
    (legacy2 / "old.txt").write_text("stale", encoding="utf-8")
    (legacy2 / "new.txt").write_text("new", encoding="utf-8")
    assert atlas_root(home) == home / "atlas"
    assert (existing / "old.txt").read_text(encoding="utf-8") == "already here"
    assert (existing / "new.txt").read_text(encoding="utf-8") == "new"
    assert not (home / "archive").exists()
