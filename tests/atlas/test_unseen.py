from __future__ import annotations

import sqlite3
from pathlib import Path

from atlas import ops
from atlas.vault import AtlasVault
from atlas.index import AtlasIndex


def _vault(tmp_path: Path) -> AtlasVault:
    vault = AtlasVault(tmp_path / "atlas")
    vault.init()
    vault.ensure_core("demo")
    return vault


def test_agent_edits_increment_unseen_and_mark_seen_resets(tmp_path):
    vault = _vault(tmp_path)
    rel = "cores/demo/wiki/entities/item.md"
    vault.write_note(rel, "---\nid: item\ntitle: Item\ncore: demo\ntype: entity\n---\n\nOne.\n", actor="user")
    assert vault.index.unseen_count() == 0
    vault.write_note(rel, "---\nid: item\ntitle: Item\ncore: demo\ntype: entity\n---\n\nOne.\n", actor="user")
    assert vault.index.unseen_count() == 0
    vault.write_note(rel, "---\nid: item\ntitle: Item\ncore: demo\ntype: entity\n---\n\nAgent changed.\n", actor="agent")
    assert vault.index.unseen_count() == 1
    vault.index.mark_seen()
    assert vault.index.unseen_count() == 0
    # Manual UI save must not count as an unseen agent change.
    current = ops.get_note(vault, rel)
    ops.save_note(vault, rel, current["content"].replace("Agent changed.", "User edited."), current["version"])
    assert vault.index.unseen_count() == 0
    vault.write_note(rel, "---\nid: item\ntitle: Item\ncore: demo\ntype: entity\n---\n\nAgent again.\n", actor="agent")
    assert vault.index.unseen_count() == 1


def test_unseen_paths_and_deleted_count(tmp_path, monkeypatch):
    import asyncio
    import time

    from atlas import ops
    from hermes_cli.web_routers import atlas as atlas_router

    vault = _vault(tmp_path)
    keep = "cores/demo/wiki/entities/keep.md"
    gone = "cores/demo/wiki/entities/gone.md"
    before = "cores/demo/wiki/entities/before.md"
    vault.write_note(gone, "---\nid: gone\ntitle: Gone\ncore: demo\ntype: entity\n---\n\nGone.\n", actor="user")
    vault.write_note(before, "---\nid: before\ntitle: Before\ncore: demo\ntype: entity\n---\n\nBefore.\n", actor="user")
    vault.index.mark_seen(time.time() - 5)
    vault.write_note(keep, "---\nid: keep\ntitle: Keep\ncore: demo\ntype: entity\n---\n\nKeep.\n", actor="agent")
    current = ops.get_note(vault, gone)
    ops.delete_note(vault, gone, confirmed=True, expected_version=current["version"], source="agent")
    monkeypatch.setattr(atlas_router.ops, "open_atlas", lambda *a, **kw: vault)
    payload = asyncio.run(atlas_router.api_atlas_unseen())
    assert payload["count"] >= 1
    assert keep in payload["new_paths"] and before not in payload["new_paths"]
    assert payload["deleted_count"] >= 1


def test_size_bytes_migration_and_graph_payload(tmp_path):
    root = tmp_path / "atlas"
    root.mkdir()
    db = root / "index.db"
    conn = sqlite3.connect(str(db))
    conn.executescript(
        """
        CREATE TABLE notes (
            path TEXT PRIMARY KEY, core TEXT NOT NULL, type TEXT, title TEXT,
            tags TEXT NOT NULL DEFAULT '[]', reviewed INTEGER NOT NULL DEFAULT 0,
            mtime REAL NOT NULL, hash TEXT NOT NULL, note_id TEXT,
            source_session TEXT, commit_sha TEXT, updated TEXT
        );
        """
    )
    conn.commit()
    conn.close()
    vault = AtlasVault(root)
    vault.init()
    vault.ensure_core("demo")
    rel = "cores/demo/wiki/entities/sized.md"
    body = "Migration body with several bytes."
    vault.write_note(rel, f"---\nid: sized\ntitle: Sized\ncore: demo\ntype: entity\n---\n\n{body}\n")
    vault.index.ensure_current()
    meta = vault.index.note_meta(rel)
    assert meta is not None and meta["size_bytes"] > 0
    conn = sqlite3.connect(str(db))
    columns = {row[1] for row in conn.execute("PRAGMA table_info(notes)")}
    conn.close()
    assert {"size_bytes", "changed_by", "changed_at"} <= columns
    graph = ops.get_graph(vault, scope="all")
    node = next(item for item in graph["nodes"] if item["path"] == rel)
    assert node["size_bytes"] == meta["size_bytes"]
