from __future__ import annotations

import json
import os
import sqlite3
import subprocess
from pathlib import Path

import pytest

from archive import evolve, librarian, onboard, ops, provider, service, slash
from archive.vault import ArchiveVault, dump_frontmatter, parse_frontmatter


def _vault(tmp_path: Path) -> tuple[ArchiveVault, Path]:
    home = tmp_path / "home"
    home.mkdir()
    vault = ArchiveVault(home / "archive")
    vault.init()
    vault.ensure_core("demo", name="Demo", root=str(tmp_path / "demo-project"))
    return vault, home


def _git(root: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(root), "-c", "user.email=test@example.com", "-c", "user.name=Test", *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout.strip()


def _write_note(vault: ArchiveVault, rel: str, title: str, body: str, *, reviewed: bool = False, auto: bool = False, core: str = "demo", note_type: str = "entity") -> None:
    meta = {
        "id": f"{core}/{Path(rel).stem}",
        "title": title,
        "type": note_type,
        "core": core,
        "tags": ["test"],
        "links": [],
        "reviewed": reviewed,
        "source_session": "",
        "commit": "",
        "updated": "2026-01-01T00:00:00Z",
        "auto_generated": auto,
    }
    vault.write_note(rel, dump_frontmatter(meta) + body.strip() + "\n")


def test_index_access_migration_usage_feedback_and_unused_lint(tmp_path):
    vault, home = _vault(tmp_path)
    vault.index.close()
    db_path = vault.root / "index.db"
    if db_path.exists():
        db_path.unlink()
    # Simulate a pre-Stage-4.5 index.db without access_count/last_accessed_at columns.
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE notes (
            path TEXT PRIMARY KEY, core TEXT NOT NULL, type TEXT, title TEXT,
            tags TEXT NOT NULL DEFAULT '[]', reviewed INTEGER NOT NULL DEFAULT 0,
            auto_generated INTEGER NOT NULL DEFAULT 0, mtime REAL NOT NULL, hash TEXT NOT NULL,
            note_id TEXT, source_session TEXT, commit_sha TEXT, updated TEXT
        );
        CREATE TABLE links (src_path TEXT NOT NULL, dst_raw TEXT NOT NULL, dst_path TEXT, unresolved INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (src_path, dst_raw));
        CREATE VIRTUAL TABLE notes_fts USING fts5(path UNINDEXED, core UNINDEXED, title, tags, body, tokenize='unicode61');
        """
    )
    conn.execute(
        "INSERT INTO notes(path, core, type, title, tags, reviewed, auto_generated, mtime, hash, note_id, source_session, commit_sha, updated) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ("cores/demo/wiki/entities/legacy.md", "demo", "entity", "Legacy Row", "[]", 0, 0, 1.0, "hash", "", "", "", ""),
    )
    conn.commit()
    conn.close()
    # Opening the index migrates the old DB in place and preserves the row.
    columns = {row[1] for row in sqlite3.connect(str(db_path)).execute("PRAGMA table_info(notes)").fetchall()}
    assert "access_count" not in columns
    vault2 = ArchiveVault(vault.root)
    vault2.init()
    vault2.index.ensure_current()
    columns = {row[1] for row in vault2.index._connect().execute("PRAGMA table_info(notes)").fetchall()}
    assert {"access_count", "last_accessed_at"} <= columns
    row = vault2.index._connect().execute("SELECT title, access_count FROM notes WHERE path = ?", ("cores/demo/wiki/entities/legacy.md",)).fetchone()
    assert row["title"] == "Legacy Row" and int(row["access_count"]) == 0

    rel = "cores/demo/wiki/entities/used.md"
    _write_note(vault2, rel, "Used Note", "Unique usage token content.", core="demo")
    service.archive_read(rel, vault=vault2)
    assert vault2.index._connect().execute("SELECT access_count FROM notes WHERE path = ?", (rel,)).fetchone()[0] == 1
    ops.get_note(vault2, rel)
    assert vault2.index._connect().execute("SELECT access_count FROM notes WHERE path = ?", (rel,)).fetchone()[0] == 2
    provider._relevant_notes(vault2, "unique usage token", "demo")
    row = vault2.index._connect().execute(
        "SELECT access_count, last_accessed_at FROM notes WHERE path = ?", (rel,)
    ).fetchone()
    assert int(row["access_count"]) >= 3 and row["last_accessed_at"]

    # Long-unused auto cards are reported by lint.
    auto_rel = "cores/demo/wiki/entities/old-auto.md"
    _write_note(vault2, auto_rel, "Old Auto Card", "Unused auto content.", auto=True)
    vault2.index.update_note(auto_rel, force=True)
    vault2.index._connect().execute("UPDATE notes SET mtime = ? WHERE path = ?", (1.0, auto_rel))
    vault2.index._connect().commit()
    report = librarian.run_lint(core="demo", hermes_home=home, vault=vault2)
    kinds = {issue["type"] for issue in report["issues"]}
    assert "unused_auto_card" in kinds


def test_structural_self_heal_archives_missing_module_and_protects_reviewed(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    project = tmp_path / "demo-project"
    project.mkdir()
    (project / "package.json").write_text('{"name":"demo-project"}\n', encoding="utf-8")
    for module in ("alpha", "beta", "gamma"):
        (project / module).mkdir()
        (project / module / "app.py").write_text(f"print('{module}')\n", encoding="utf-8")
    _git(project, "init")
    _git(project, "add", ".")
    _git(project, "commit", "-m", "initial")
    vault = ArchiveVault(home / "archive")
    vault.init()
    scanned = onboard.scan_project(project, slug="demo", force=True, hermes_home=home, vault=vault)
    assert scanned["ok"] and scanned["status"] == "created"
    beta_card = vault.root / "cores/demo/wiki/entities/beta.md"
    alpha_card = vault.root / "cores/demo/wiki/entities/alpha.md"
    gamma_card = vault.root / "cores/demo/wiki/entities/gamma.md"
    assert beta_card.is_file() and alpha_card.is_file() and gamma_card.is_file()
    alpha_meta, alpha_body = parse_frontmatter(alpha_card.read_text(encoding="utf-8"))
    alpha_meta["reviewed"] = True
    alpha_card.write_text(dump_frontmatter(alpha_meta) + alpha_body, encoding="utf-8")
    alpha_before = alpha_card.read_bytes()
    arch_before = (project / "ARCHITECTURE.md").read_text(encoding="utf-8")

    # New commit: modules alpha and beta disappear.
    import shutil

    shutil.rmtree(project / "alpha")
    shutil.rmtree(project / "beta")
    (project / "package.json").write_text('{"name":"demo-project","version":"2.0.0"}\n', encoding="utf-8")
    _git(project, "add", "-A")
    _git(project, "commit", "-m", "drop alpha and beta")
    drift = onboard.project_drift(project, vault, "demo")
    assert drift["changed"] and drift["reason"] in {"git_head", "files_changed"}
    healed = onboard.self_heal_project("demo", hermes_home=home, vault=vault)
    assert healed["ok"] and healed["changed"] and healed.get("self_heal") is True
    arch_after = (project / "ARCHITECTURE.md").read_text(encoding="utf-8")
    assert arch_after != arch_before
    # beta card (auto_generated, unreviewed) is archived, not deleted.
    assert beta_card.is_file()
    beta_meta, _ = parse_frontmatter(beta_card.read_text(encoding="utf-8"))
    assert beta_meta.get("status") == "archived"
    assert any("beta.md" in item for item in (healed.get("cards_archived") or []))
    assert "evolve-archive-card" in (vault.root / "cores/demo/LOG.md").read_text(encoding="utf-8")
    # reviewed: true alpha card was never modified by self-heal.
    assert alpha_card.read_bytes() == alpha_before
    alpha_after_meta, _ = parse_frontmatter(alpha_card.read_text(encoding="utf-8"))
    assert alpha_after_meta.get("status") != "archived"
    # gamma remains an active module card.
    gamma_meta, _ = parse_frontmatter(gamma_card.read_text(encoding="utf-8"))
    assert gamma_meta.get("status") != "archived"


def test_evolve_auto_links_safe_and_queues_risky_then_approves(tmp_path):
    vault, home = _vault(tmp_path)
    _write_note(vault, "cores/demo/wiki/entities/orphan.md", "Orphan Node", "Mentions Beta Widget service.")
    _write_note(vault, "cores/demo/wiki/entities/beta.md", "Beta Widget", "Core component.")
    _write_note(vault, "cores/demo/wiki/entities/reviewed.md", "Reviewed Node", "Mentions Gamma Service owner.", reviewed=True)
    _write_note(vault, "cores/demo/wiki/entities/gamma.md", "Gamma Service", "Service component.")
    _write_note(vault, "cores/demo/wiki/entities/dup-a.md", "Same Duplicate", "Duplicate A body.")
    _write_note(vault, "cores/demo/wiki/concepts/dup-b.md", "Same Duplicate", "Duplicate B body.")
    vault.refresh_core_index("demo")
    reviewed_before = (vault.root / "cores/demo/wiki/entities/reviewed.md").read_bytes()

    result = evolve.run_evolve("demo", hermes_home=home, vault=vault)
    assert result["ok"] and result["scope"] == "demo"
    linked_paths = {item["path"] for item in result["linked"]}
    assert "cores/demo/wiki/entities/orphan.md" in linked_paths
    orphan_text = (vault.root / "cores/demo/wiki/entities/orphan.md").read_text(encoding="utf-8")
    assert "[[cores/demo/wiki/entities/beta]]" in orphan_text
    assert "evolve_link" in (vault.root / "cores/demo/LOG.md").read_text(encoding="utf-8")
    assert (vault.root / "cores/demo/wiki/entities/reviewed.md").read_bytes() == reviewed_before
    pending = evolve.list_pending(vault)["proposals"]
    kinds = {item["kind"] for item in pending}
    assert "merge_duplicate" in kinds and "update_reviewed" in kinds
    merge = next(item for item in pending if item["kind"] == "merge_duplicate")
    update_reviewed = next(item for item in pending if item["kind"] == "update_reviewed" and "reviewed.md" in " ".join(item["target_paths"]))
    for field in ("id", "kind", "core", "target_paths", "reason", "preview_diff", "created_at", "status"):
        assert field in merge
    assert merge["status"] == "pending" and merge["preview_diff"]

    # Approve reviewed update: link is applied, reviewed stays true.
    approved_review = evolve.approve_pending(update_reviewed["id"], hermes_home=home, vault=vault)
    assert approved_review["ok"] and approved_review["status"] == "approved"
    reviewed_meta, reviewed_body = parse_frontmatter((vault.root / "cores/demo/wiki/entities/reviewed.md").read_text(encoding="utf-8"))
    assert reviewed_meta.get("reviewed") is True and "[[cores/demo/wiki/entities/gamma]]" in reviewed_body

    # Approve duplicate merge: primary gets merged body, duplicate goes to .trash (no rm).
    primary = merge["payload"]["primary"]
    duplicate = merge["payload"]["duplicate"]
    approve_merge = evolve.approve_pending(merge["id"], hermes_home=home, vault=vault)
    assert approve_merge["ok"] and approve_merge["status"] == "approved"
    _primary_meta, primary_body = parse_frontmatter((vault.root / primary).read_text(encoding="utf-8"))
    assert "Merged duplicate" in primary_body
    assert not (vault.root / duplicate).exists()
    trash_id = approve_merge["result"]["trash_id"]
    assert (vault.root / ".trash" / trash_id / "content.md").is_file()
    assert "evolve_merge" in (vault.root / "_core/LOG.md").read_text(encoding="utf-8") or "evolve_merge" in (
        vault.root / "cores/demo/LOG.md"
    ).read_text(encoding="utf-8")
    assert all(item["id"] != merge["id"] for item in evolve.list_pending(vault)["proposals"])


def test_evolve_reject_prevents_respam_of_same_proposal(tmp_path):
    vault, home = _vault(tmp_path)
    _write_note(vault, "cores/demo/wiki/entities/dup-a.md", "Duplicate Title", "A body.")
    _write_note(vault, "cores/demo/wiki/entities/dup-b.md", "Duplicate Title", "B body.")
    vault.refresh_core_index("demo")
    first = evolve.run_evolve("demo", hermes_home=home, vault=vault)
    proposals = first["proposals_created"]
    merge = next(item for item in proposals if item["kind"] == "merge_duplicate")
    rejected = evolve.reject_pending(merge["id"], hermes_home=home, vault=vault)
    assert rejected["ok"] and rejected["status"] == "rejected"
    assert (vault.root / "cores/demo/wiki/entities/dup-a.md").is_file()
    assert (vault.root / "cores/demo/wiki/entities/dup-b.md").is_file()
    second = evolve.run_evolve("demo", hermes_home=home, vault=vault)
    assert not any(item.get("created") for item in second["proposals_created"])
    all_proposals = evolve.list_pending(vault, include_all=True)["proposals"]
    matches = [item for item in all_proposals if item["id"] == merge["id"]]
    assert len(matches) == 1 and matches[0]["status"] == "rejected"
    assert all(item["id"] != merge["id"] for item in evolve.list_pending(vault)["proposals"])


def test_evolve_promotes_cross_core_gotcha_draft(tmp_path):
    vault, home = _vault(tmp_path)
    vault.ensure_core("other", name="Other", root=str(tmp_path / "other"))
    _write_note(vault, "cores/demo/wiki/gotchas/timeout.md", "Parser timeout trap", "Large files time out unless chunked.", note_type="gotcha")
    _write_note(vault, "cores/other/wiki/gotchas/timeout.md", "Parser timeout trap", "Files need chunking or they time out.", core="other", note_type="gotcha")
    vault.refresh_core_index("demo")
    vault.refresh_core_index("other")
    result = evolve.run_evolve("all", hermes_home=home, vault=vault)
    assert result["ok"]
    assert any("cross-core-" in item["path"] for item in result["promoted_patterns"])
    pattern = next(item for item in result["promoted_patterns"] if "cross-core-" in item["path"])
    text = (vault.root / pattern["path"]).read_text(encoding="utf-8")
    meta, body = parse_frontmatter(text)
    assert meta.get("reviewed") is False and "cores/demo/wiki/gotchas/timeout" in body and "cores/other/wiki/gotchas/timeout" in body
    assert any("evolve_promote_gotcha" in line for line in (vault.root / "cores/demo/LOG.md").read_text(encoding="utf-8").splitlines() + (vault.root / "_core/LOG.md").read_text(encoding="utf-8").splitlines())


def test_schedule_after_review_explicit_vs_auto_and_config_gate(tmp_path, monkeypatch):
    _, home = _vault(tmp_path)
    captured: list[dict] = []

    class DummyRunner:
        def submit(self, kind, **kwargs):
            captured.append({"kind": kind, **kwargs})
            return {"ok": True, "job_id": "job-ingest", "kind": kind}

    monkeypatch.setattr(librarian, "get_runner", lambda *_a, **_kw: DummyRunner())
    messages = [{"role": "user", "content": "short but explicit"}]
    job = librarian.schedule_after_review(messages=messages, session_id="s-refine", explicit=True, hermes_home=home)
    assert job and job["kind"] == "ingest"
    assert captured[-1]["params"]["respect_threshold"] is False
    assert captured[-1]["params"]["source"] == "refine"
    librarian.schedule_after_review(messages=messages, session_id="s-auto", explicit=False, hermes_home=home)
    assert captured[-1]["params"]["respect_threshold"] is True
    assert captured[-1]["params"]["source"] == "background_review"
    monkeypatch.setattr(librarian, "get_librarian_config", lambda *_a, **_kw: {"enabled": False})
    assert librarian.schedule_after_review(messages=messages, session_id="s-off", explicit=True, hermes_home=home) is None


def test_slash_evolve_and_pending_commands(tmp_path, monkeypatch):
    vault, home = _vault(tmp_path)
    _write_note(vault, "cores/demo/wiki/entities/dup-a.md", "Slash Duplicate", "A.")
    _write_note(vault, "cores/demo/wiki/entities/dup-b.md", "Slash Duplicate", "B.")
    vault.refresh_core_index("demo")
    evolved = slash.run_archive_command("evolve demo", hermes_home=home, vault=vault)
    assert "Archive evolve:" in evolved and "proposals_new=" in evolved
    listed = slash.run_archive_command("pending", hermes_home=home, vault=vault)
    assert "Archive pending:" in listed
    pending = evolve.list_pending(vault)["proposals"]
    assert pending
    rejected = slash.run_archive_command(f"pending reject {pending[0]['id']}", hermes_home=home, vault=vault)
    assert "rejected" in rejected
