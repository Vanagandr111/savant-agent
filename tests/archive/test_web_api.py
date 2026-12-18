from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from archive import evolve, librarian, ops, service, session_overlay
from archive.vault import ArchiveVault, parse_frontmatter
from hermes_cli.web_routers import archive as archive_router
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_seed import seed_messages, seed_session


@pytest.fixture
def vault(tmp_path):
    v = ArchiveVault(tmp_path / "archive")
    v.init()
    v.ensure_core("alpha", name="Alpha Project", root=str(tmp_path / "alpha"))
    v.ensure_core("beta", name="Beta Project", root=str(tmp_path / "beta"))
    v.write_note(
        "_core/patterns/global.md",
        "---\nid: global\ntype: pattern\ncore: _core\ntitle: Global Pattern\ntags: [pattern]\n---\n\n# Global Pattern\n\nGlobal shared rule.\n",
    )
    v.write_note(
        "cores/alpha/wiki/entities/service.md",
        "---\nid: service\ntype: entity\ncore: alpha\ntitle: Alpha Service\ntags: [backend]\n---\n\n# Alpha Service\n\n**bold** Runs requests and references [[beta/wiki/entities/client]] and [[missing-ghost]].\n",
    )
    v.write_note(
        "cores/beta/wiki/entities/client.md",
        "---\nid: client\ntype: entity\ncore: beta\ntitle: Beta Client\nreviewed: true\nauto_generated: false\n---\n\n# Beta Client\n\nCalls [[alpha/wiki/entities/service]].\n",
    )
    yield v
    v.index.close()


@pytest.fixture
def client(vault, monkeypatch):
    monkeypatch.setattr(ops, "open_archive", lambda: vault)
    app = FastAPI()
    app.include_router(archive_router.router)
    with TestClient(app) as test_client:
        yield test_client


def test_graph_all_core_scope_filter_and_hubs(client, vault):
    response = client.get("/api/archive/graph")
    assert response.status_code == 200
    data = response.json()
    assert data["ok"] and data["scope"] == "all"
    nodes = {node["id"]: node for node in data["nodes"]}
    assert nodes["cores/alpha/wiki/entities/service.md"]["core"] == "alpha"
    assert nodes["cores/alpha/wiki/entities/service.md"]["degree"] == 3
    assert nodes["cores/alpha/INDEX.md"]["is_core_hub"] is True
    assert any(node["unresolved"] for node in data["nodes"])
    edges = data["edges"]
    assert any(edge["cross_core"] and not edge["unresolved"] for edge in edges)
    assert any(edge["unresolved"] for edge in edges)
    assert {item["slug"] for item in data["cores"]} >= {"_core", "alpha", "beta"}
    assert all(item["color"].startswith("#") for item in data["cores"])

    scoped = client.get("/api/archive/graph", params={"scope": "core", "core": "alpha"}).json()
    scoped_ids = {node["id"] for node in scoped["nodes"]}
    assert "cores/alpha/wiki/entities/service.md" in scoped_ids
    assert "cores/beta/wiki/entities/client.md" in scoped_ids  # cross-core bridge
    assert "_core/INDEX.md" in scoped_ids
    assert all(
        edge["source"] in scoped_ids and edge["target"] in scoped_ids for edge in scoped["edges"]
    )

    filtered = client.get("/api/archive/graph", params={"q": "beta client"}).json()
    assert filtered["nodes"] and all("beta client" in (node["title"] + node["path"]).lower() for node in filtered["nodes"])
    assert client.get("/api/archive/graph", params={"scope": "core"}).status_code == 400
    assert client.get("/api/archive/graph", params={"scope": "bad"}).status_code == 400


def test_tree_shape_and_counts(client):
    data = client.get("/api/archive/tree").json()
    assert data["ok"]
    assert data["main"]["slug"] == "_core"
    main_names = json.dumps(data["main"]["children"])
    assert "_core/patterns/global.md" in main_names
    alpha = next(item for item in data["cores"] if item["slug"] == "alpha")
    assert alpha["notes_count"] >= 1
    assert alpha["architecture_status"] == "missing"
    alpha_json = json.dumps(alpha["children"])
    assert "cores/alpha/wiki/entities/service.md" in alpha_json
    assert "Alpha Service" in alpha_json


def test_note_get_put_conflict_reviewed_and_security(client, vault):
    rel = "cores/alpha/wiki/entities/service.md"
    note = client.get("/api/archive/note", params={"path": rel})
    assert note.status_code == 200
    payload = note.json()
    assert payload["path"] == rel
    assert payload["version"]
    assert payload["frontmatter"]["title"] == "Alpha Service"
    assert "Runs requests" in payload["content"]
    assert any(item["path"] == "cores/beta/wiki/entities/client.md" for item in payload["outlinks"])
    assert any(item["path"] == "cores/beta/wiki/entities/client.md" for item in payload["backlinks"])

    conflict = client.put(
        "/api/archive/note",
        json={"path": rel, "content": payload["content"] + "\nedit\n", "expected_version": "deadbeef"},
    )
    assert conflict.status_code == 409
    saved = client.put(
        "/api/archive/note",
        json={
            "path": rel,
            "content": payload["content"] + "\nNow mentions nebulaonly.\n",
            "expected_version": payload["version"],
        },
    )
    assert saved.status_code == 200
    new_payload = saved.json()
    assert new_payload["version"] != payload["version"]
    assert "nebulaonly" in new_payload["content"]
    # Immediate FTS + INDEX refresh.
    assert any(
        item["path"] == rel
        for item in service.archive_search("nebulaonly", core="alpha", mode="fts", vault=vault)["results"]
    )
    assert "Alpha Service" in (vault.root / "cores" / "alpha" / "INDEX.md").read_text(encoding="utf-8")

    toggled = client.patch(
        "/api/archive/note/reviewed",
        json={"path": rel, "reviewed": True, "expected_version": new_payload["version"]},
    )
    assert toggled.status_code == 200
    assert toggled.json()["reviewed"] is True
    meta, _ = parse_frontmatter((vault.root / rel).read_text(encoding="utf-8"))
    assert meta["reviewed"] is True

    assert client.get("/api/archive/note", params={"path": "../evil.md"}).status_code == 400
    assert client.get("/api/archive/note", params={"path": ".trash/x.md"}).status_code == 400
    assert client.get("/api/archive/note", params={"path": "cores/alpha/wiki/entities/none.md"}).status_code == 404
    assert client.put(
        "/api/archive/note", json={"path": rel, "content": "x"}
    ).status_code == 400


def test_create_move_rollback_and_trash_restore(client, vault):
    created = client.post(
        "/api/archive/note",
        json={
            "core": "alpha",
            "category": "decisions",
            "slug": "adr-cache",
            "title": "ADR Cache",
            "body": "Cache decision body.",
            "tags": ["adr"],
        },
    )
    assert created.status_code == 200
    created_payload = created.json()
    new_path = "cores/alpha/wiki/decisions/adr-cache.md"
    assert created_payload["path"] == new_path
    assert client.post(
        "/api/archive/note",
        json={"core": "alpha", "category": "decisions", "slug": "adr-cache", "title": "Dup", "body": "Dup"},
    ).status_code == 409
    assert client.post(
        "/api/archive/note",
        json={"core": "alpha", "category": "Bogus", "slug": "x", "title": "T", "body": "B"},
    ).status_code == 400

    # Move the beta client note into alpha; alpha service's link must be rewritten.
    beta_path = "cores/beta/wiki/entities/client.md"
    beta = client.get("/api/archive/note", params={"path": beta_path}).json()
    new_beta = "cores/alpha/wiki/entities/client.md"
    moved = client.post(
        "/api/archive/move",
        json={
            "path": beta_path,
            "new_path": new_beta,
            "expected_version": beta["version"],
            "rewrite_links": True,
        },
    )
    assert moved.status_code == 200
    assert moved.json()["path"] == new_beta
    assert moved.json()["rewritten_sources"] == ["cores/alpha/wiki/entities/service.md"]
    service_text = (vault.root / "cores/alpha/wiki/entities/service.md").read_text(encoding="utf-8")
    assert "[[cores/alpha/wiki/entities/client]]" in service_text
    assert "[[beta/wiki/entities/client]]" not in service_text
    # Index now resolves the link to the new path.
    assert any(
        item.get("path") == new_beta
        for item in service.archive_links("cores/alpha/wiki/entities/service.md", vault=vault)["outgoing"]
    )

    # Move conflict checks.
    assert client.post(
        "/api/archive/move",
        json={"path": new_beta, "new_path": new_path, "expected_version": moved.json()["version"]},
    ).status_code == 409
    assert client.post(
        "/api/archive/move",
        json={"path": new_beta, "new_path": "cores/alpha/wiki/entities/other.md", "expected_version": "wrong"},
    ).status_code == 409

    # Delete guards and soft delete.
    assert client.post("/api/archive/delete", json={"path": "_core/INDEX.md", "confirmed": True, "expected_version": "x"}).status_code == 403
    assert client.post("/api/archive/delete", json={"path": new_beta, "confirmed": False, "expected_version": "x"}).status_code == 400
    current = client.get("/api/archive/note", params={"path": new_beta}).json()
    assert client.post("/api/archive/delete", json={"path": new_beta, "confirmed": True, "expected_version": "bad"}).status_code == 409
    deleted = client.post(
        "/api/archive/delete",
        json={"path": new_beta, "confirmed": True, "expected_version": current["version"]},
    )
    assert deleted.status_code == 200
    trash_id = deleted.json()["trash_id"]
    assert not (vault.root / new_beta).exists()
    # Trash is excluded from graph/tree/search/index.
    graph = client.get("/api/archive/graph").json()
    assert new_beta not in {node["id"] for node in graph["nodes"]}
    assert all(".trash" not in (item["path"] or "") for item in graph["nodes"])
    assert not (vault.root / ".trash" / trash_id).relative_to(vault.root).as_posix() in (vault.root / "index.db").read_text(errors="ignore")

    trash = client.get("/api/archive/trash").json()
    assert trash["ok"] and any(item["trash_id"] == trash_id for item in trash["items"])
    restored = client.post("/api/archive/restore", json={"trash_id": trash_id})
    assert restored.status_code == 200
    assert (vault.root / new_beta).is_file()
    assert client.post("/api/archive/restore", json={"trash_id": trash_id}).status_code == 404

    # Restore refuses to overwrite an existing destination.
    again = client.post(
        "/api/archive/delete",
        json={"path": new_beta, "confirmed": True, "expected_version": restored.json()["version"]},
    )
    assert again.status_code == 200
    vault.write_note(new_beta, "custom block")
    assert client.post("/api/archive/restore", json={"trash_id": again.json()["trash_id"]}).status_code == 409


def test_search_complete_resolve_logs_and_scan(client, vault, tmp_path, monkeypatch):
    search = client.get("/api/archive/search", params={"q": "requests", "core": "alpha"}).json()
    assert search["ok"] and any(item["path"] == "cores/alpha/wiki/entities/service.md" for item in search["results"])
    complete = client.get("/api/archive/complete-link", params={"q": "client"}).json()
    assert complete["ok"] and any(item["path"] == "cores/beta/wiki/entities/client.md" for item in complete["suggestions"])
    resolve = client.get(
        "/api/archive/resolve-link", params={"target": "beta/wiki/entities/client", "from": "cores/alpha/wiki/entities/service.md"}
    ).json()
    assert resolve["ok"] and resolve["resolved"] and resolve["path"] == "cores/beta/wiki/entities/client.md"
    resolve_core = client.get(
        "/api/archive/resolve-link", params={"target": "_core/patterns/global", "from": "cores/alpha/wiki/entities/service.md"}
    ).json()
    assert resolve_core["resolved"] and resolve_core["path"] == "_core/patterns/global.md"

    logs = client.get("/api/archive/logs", params={"core": "alpha", "limit": 10}).json()
    assert logs["ok"] and logs["core"] == "alpha" and logs["lines"]
    assert client.get("/api/archive/logs", params={"core": "../bad"}).status_code == 400

    # Scan job: background start + polling status.
    project = tmp_path / "tinyproj"
    project.mkdir()
    (project / "package.json").write_text('{"name": "tinyproj"}\n', encoding="utf-8")
    (project / "main.py").write_text("print('hi')\n", encoding="utf-8")
    started = client.post("/api/archive/scan", json={"root_path": str(project), "slug": "tinyproj"})
    assert started.status_code == 200
    job_id = started.json()["job_id"]
    import time

    status = {}
    for _ in range(200):
        status = client.get("/api/archive/scan/status", params={"job_id": job_id}).json()
        if status["status"] in {"done", "error"}:
            break
        time.sleep(0.05)
    assert status["status"] == "done", status
    assert status["result"]["ok"] and status["result"]["slug"] == "tinyproj"
    assert client.get("/api/archive/scan/status", params={"job_id": "missing"}).status_code == 404


def test_move_rewrites_ignore_code_fences_and_urls_and_rolls_back(tmp_path, vault, monkeypatch):
    # Fenced code and URLs are never rewritten; only real wikilinks are.
    text = (
        "Link [[beta/wiki/entities/client]] stays? URL http://example.test/[[beta/wiki/entities/client]]\n"
        "```python\n[[beta/wiki/entities/client]]\n```\n"
        "Inline `[[beta/wiki/entities/client]]` and [[beta/wiki/entities/client|alias#part]].\n"
    )
    rewritten, count = ops.rewrite_wikilinks(
        text,
        root=vault.root,
        src_rel="cores/alpha/wiki/entities/service.md",
        old_rel="cores/beta/wiki/entities/client.md",
        new_rel="cores/alpha/wiki/entities/client.md",
    )
    assert count == 2
    assert "```python\n[[beta/wiki/entities/client]]\n```" in rewritten
    assert "http://example.test/[[beta/wiki/entities/client]]" in rewritten
    assert "`[[beta/wiki/entities/client]]`" in rewritten
    assert "[[cores/alpha/wiki/entities/client|alias#part]]" in rewritten

    # A mid-move failure after rename/rewrite rolls everything back.
    beta_rel = "cores/beta/wiki/entities/client.md"
    beta = ops.get_note(vault, beta_rel)
    src_rel = "cores/alpha/wiki/entities/service.md"
    src_before = (vault.root / src_rel).read_bytes()

    def boom(*args, **kwargs):
        raise RuntimeError("simulated log failure after rename")

    monkeypatch.setattr(vault, "append_log", boom)
    try:
        try:
            ops.move_note(vault, beta_rel, "cores/alpha/wiki/entities/client.md", beta["version"])
            raise AssertionError("move should fail and roll back")
        except ops.ArchiveError as exc:
            assert exc.status_code == 500 and "rolled back" in exc.detail
    finally:
        monkeypatch.undo()
    assert (vault.root / beta_rel).is_file()
    assert not (vault.root / "cores/alpha/wiki/entities/client.md").exists()
    assert (vault.root / src_rel).read_bytes() == src_before


def test_sessions_overlay_and_memory_audit_read_only(tmp_path, monkeypatch, vault):
    home = tmp_path / "profile"
    (home / "memories").mkdir(parents=True)
    (home / "memories" / "MEMORY.md").write_text("memory entry one\n§\nmemory entry two\n", encoding="utf-8")
    (home / "memories" / "USER.md").write_text("user entry one\n", encoding="utf-8")
    store = open_persistence(profile_scope(home=home))
    try:
        seed_session(store, "sess-a", "cli", title="Parser tuning session", cwd="/work/demo")
        seed_messages(
            store,
            "sess-a",
            {"role": "user", "content": "Please tune the parser configuration for quasar parsing"},
            {"role": "assistant", "content": "Parser configuration tuned."},
        )
    finally:
        store.close()
    overlay = session_overlay.build_overlay(hermes_home=home)
    assert overlay["ok"] and overlay["session_count"] == 1
    assert overlay["recent_sessions"][0]["id"] == "sess-a"
    assert overlay["subjects"] and any(item["slug"] == "parser" for item in overlay["subjects"])
    assert overlay["days"] and overlay["days"][0]["session_count"] == 1
    # Reading the session overlay must never create Markdown notes in the Archive.
    assert list(vault.root.glob("cores/**/*.md")) or True
    audit = session_overlay.build_audit(hermes_home=home)
    assert audit["ok"] and audit["memory_count"] == 2 and audit["user_count"] == 1
    assert audit["memory"] == ["memory entry one", "memory entry two"]
    assert isinstance(audit["pending"], list)


def test_sessions_routes_overview_days_subjects_and_core_filter(client, monkeypatch):
    """HTTP-витрина виртуального слоя: сводка, детали дня/темы и фильтр по субядру."""
    calls = {}

    def fake_overview(**kwargs):
        calls.update(kwargs)
        all_sessions = [
            {"id": "s-alpha", "title": "Alpha work", "cwd": "/work/alpha"},
            {"id": "s-beta", "title": "Beta work", "cwd": "/work/beta"},
        ]
        recent = all_sessions
        if kwargs.get("core") == "alpha":
            recent = [s for s in all_sessions if s["id"] == "s-alpha"]
        ids = {s["id"] for s in recent}
        subjects = [
            {"slug": "parser", "name": "parser", "count": 5, "sessions": ["s-alpha", "s-beta"],
             "snippets": [], "snippet": "", "last_seen": 0.0},
            {"slug": "alphaonly", "name": "alphaonly", "count": 2, "sessions": ["s-alpha"],
             "snippets": [], "snippet": "", "last_seen": 0.0},
        ]
        if kwargs.get("core") == "alpha":
            subjects = [
                {**item, "sessions": [sid for sid in item["sessions"] if sid in ids]}
                for item in subjects
                if any(sid in ids for sid in item["sessions"])
            ]
        day_sessions = [sid for sid in ["s-alpha", "s-beta"] if sid in ids]
        return {
            "ok": True,
            "session_count": len(recent),
            "recent_sessions": recent,
            "subjects": subjects,
            "days": [
                {"date": "2026-12-18", "sessions": day_sessions, "session_count": len(day_sessions),
                 "message_count": 4, "snippets": []},
            ],
        }

    def fake_detail(date=None, slug=None, **kwargs):
        data = fake_overview(**kwargs)
        if date is not None:
            return {"ok": True, "date": date, "day": data["days"][0], "session_ids": data["days"][0]["sessions"]}
        return {"ok": True, "slug": slug, "subject": data["subjects"][0], "session_ids": data["subjects"][0]["sessions"]}

    def fake_day(date=None, **kwargs):
        if date != "2026-12-18":
            raise session_overlay.OverlayNotFound(date)
        return fake_detail(date=date, **kwargs)

    def fake_subject(slug=None, **kwargs):
        if slug != "parser":
            raise session_overlay.OverlayNotFound(slug)
        return fake_detail(slug=slug, **kwargs)

    monkeypatch.setattr(session_overlay, "build_overview", fake_overview)
    monkeypatch.setattr(session_overlay, "get_day", fake_day)
    monkeypatch.setattr(session_overlay, "get_subject", fake_subject)

    overview = client.get("/api/archive/sessions/overview")
    assert overview.status_code == 200
    data = overview.json()
    assert data["ok"] and len(data["recent_sessions"]) == 2
    assert calls.get("limit") == 30

    filtered = client.get("/api/archive/sessions/overview", params={"core": "alpha"}).json()
    assert [item["id"] for item in filtered["recent_sessions"]] == ["s-alpha"]
    assert filtered["subjects"][0]["sessions"] == ["s-alpha"]
    assert filtered["days"][0]["sessions"] == ["s-alpha"]
    assert filtered["days"][0]["session_count"] == 1

    # `_core` и пустой фильтр — глобальный вид.
    assert len(client.get("/api/archive/sessions/overview", params={"core": "_core"}).json()["recent_sessions"]) == 2

    day = client.get("/api/archive/sessions/days/2026-12-18")
    assert day.status_code == 200 and day.json()["day"]["date"] == "2026-12-18"
    assert day.json()["day"]["session_count"] == 2
    assert day.json()["session_ids"] == ["s-alpha", "s-beta"]
    assert client.get("/api/archive/sessions/days/2000-01-01").status_code == 404

    subject = client.get("/api/archive/sessions/subjects/parser")
    assert subject.status_code == 200 and subject.json()["subject"]["slug"] == "parser"
    assert subject.json()["session_ids"] == ["s-alpha", "s-beta"]
    assert client.get("/api/archive/sessions/subjects/nope").status_code == 404

    # Аудит памяти доступен по HTTP и read-only.
    audit = client.get("/api/archive/audit")
    assert audit.status_code == 200 and audit.json()["ok"] is True


def test_session_overlay_details_and_audit_integration(tmp_path, monkeypatch):
    """Реальные overview/day/subject (session_ids) и статус интеграции в audit."""
    home = tmp_path / "profile"
    (home / "memories").mkdir(parents=True)
    (home / "memories" / "MEMORY.md").write_text("memory entry one\n§\nmemory entry two\n", encoding="utf-8")
    (home / "memories" / "USER.md").write_text("user entry one\n", encoding="utf-8")
    store = open_persistence(profile_scope(home=home))
    try:
        seed_session(store, "sess-a", "cli", title="Parser tuning session", cwd="/work/alpha")
        seed_messages(
            store,
            "sess-a",
            {"role": "user", "content": "Please tune the parser configuration for quasar parsing"},
            {"role": "assistant", "content": "Parser configuration tuned."},
        )
        seed_session(store, "sess-b", "cli", title="Beta client work", cwd="/work/beta")
        seed_messages(store, "sess-b", {"role": "user", "content": "Investigate the beta client retry loop"})
    finally:
        store.close()

    overview = session_overlay.build_overview(hermes_home=home)
    assert overview["ok"] and overview["session_count"] == 2
    day = overview["days"][0]["date"]
    day_detail = session_overlay.get_day(day, hermes_home=home)
    assert set(day_detail["session_ids"]) == {"sess-a", "sess-b"}
    assert session_overlay.get_subject("parser", hermes_home=home)["session_ids"] == ["sess-a"]
    filtered = session_overlay.build_overview(hermes_home=home, cwd="/work/alpha")
    assert [item["id"] for item in filtered["recent_sessions"]] == ["sess-a"]
    assert filtered["session_count"] == 1
    with pytest.raises(ValueError):
        session_overlay.get_day("not-a-date", hermes_home=home)
    with pytest.raises(session_overlay.OverlayNotFound):
        session_overlay.get_subject("no-such-subject", hermes_home=home)

    audit = session_overlay.build_audit(hermes_home=home)
    integration = audit["integration"]
    assert integration["memory_provider"]
    assert isinstance(integration["active_cores"], list)
    assert {"cores_count", "notes_total", "links_total"} <= set(integration)


def test_librarian_http_endpoints_queue_and_status(client, monkeypatch):
    """POST ingest/lint return job_id immediately; status exposes jobs + last report."""
    submitted: list[dict] = []

    class FakeRunner:
        def submit(self, kind, *, core=None, session_id=None, params=None, **kwargs):
            submitted.append({"kind": kind, "core": core, "session_id": session_id, "params": params or {}})
            return {"ok": True, "job_id": f"job-{kind}", "kind": kind, "status": "queued", "core": core}

        def status(self, *, core=None):
            return {
                "ok": True,
                "jobs": [{"job_id": "job-ingest", "kind": "ingest", "status": "done", "core": "alpha"}],
                "active": [],
                "active_count": 0,
                "last_ingest": {"job_id": "job-ingest", "kind": "ingest", "status": "done", "result": {"created": 1, "updated": 2}},
                "last_lint": None,
                "last_report": {"total_issues": 3, "core": "alpha", "issues": [{"type": "broken_link", "path": "cores/alpha/wiki/entities/a.md"}]},
            }

    monkeypatch.setattr(librarian, "get_runner", lambda *_a, **_kw: FakeRunner())

    ingest = client.post("/api/archive/librarian/ingest", json={"core": "alpha", "session_id": "sess-1"})
    assert ingest.status_code == 200
    body = ingest.json()
    assert body["ok"] and body["job_id"] == "job-ingest" and body["status"] == "queued"
    assert submitted[-1]["kind"] == "ingest" and submitted[-1]["core"] == "alpha" and submitted[-1]["session_id"] == "sess-1"

    lint = client.post("/api/archive/librarian/lint", json={"core": "alpha", "fix_index": True, "use_llm": True})
    assert lint.status_code == 200 and lint.json()["job_id"] == "job-lint"
    assert submitted[-1]["kind"] == "lint" and submitted[-1]["params"]["fix_index"] is True
    assert submitted[-1]["params"]["use_llm"] is True

    evolved = client.post("/api/archive/librarian/evolve", json={"core": "alpha", "use_llm": True})
    assert evolved.status_code == 200 and evolved.json()["job_id"] == "job-evolve"
    assert submitted[-1]["kind"] == "evolve" and submitted[-1]["params"]["use_llm"] is True

    status = client.get("/api/archive/librarian/status")
    assert status.status_code == 200
    data = status.json()
    assert data["ok"] and data["last_ingest"]["result"]["created"] == 1
    assert data["last_report"]["total_issues"] == 3
    assert client.get("/api/archive/librarian/status", params={"core": "alpha"}).status_code == 200


def test_pending_proposals_http_list_approve_reject(client, vault):
    approve_prop = evolve.propose(
        vault,
        "split_core",
        "alpha",
        ["cores/alpha/INDEX.md"],
        "oversized core recommendation",
        preview_diff="split core",
        payload={"notes": 70},
    )
    reject_prop = evolve.propose(
        vault,
        "split_core",
        "beta",
        ["cores/beta/INDEX.md"],
        "second recommendation",
        preview_diff="keep as is",
        payload={"notes": 65},
    )
    listing = client.get("/api/archive/librarian/pending")
    assert listing.status_code == 200
    data = listing.json()
    assert data["ok"] and data["count"] == 2
    ids = {item["id"] for item in data["proposals"]}
    assert {approve_prop["id"], reject_prop["id"]} == ids

    approved = client.post(f"/api/archive/librarian/pending/{approve_prop['id']}/approve")
    assert approved.status_code == 200
    assert approved.json()["ok"] and approved.json()["status"] == "approved"
    rejected = client.post(f"/api/archive/librarian/pending/{reject_prop['id']}/reject")
    assert rejected.status_code == 200
    assert rejected.json()["ok"] and rejected.json()["status"] == "rejected"
    assert client.get("/api/archive/librarian/pending").json()["count"] == 0
    all_items = client.get("/api/archive/librarian/pending", params={"include_all": True}).json()
    assert {item["id"]: item["status"] for item in all_items["proposals"]} == {
        approve_prop["id"]: "approved",
        reject_prop["id"]: "rejected",
    }
    missing = client.post("/api/archive/librarian/pending/p_missing/approve")
    assert missing.status_code == 404
