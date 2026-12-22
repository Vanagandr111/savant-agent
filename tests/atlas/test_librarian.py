from __future__ import annotations

import json
from pathlib import Path

from atlas import librarian, service, slash
from atlas.vault import AtlasVault, parse_frontmatter


def _make_vault(tmp_path: Path) -> tuple[AtlasVault, Path]:
    home = tmp_path / "home"
    home.mkdir()
    vault = AtlasVault(home / "atlas")
    vault.init()
    vault.ensure_core("demo", name="Demo Project", root=str(tmp_path / "demo-project"))
    return vault, home


def _aux_returning(cards: list[dict]):
    calls = {"count": 0}

    def _call(system_prompt: str, user_prompt: str, **kwargs) -> str:
        calls["count"] += 1
        return json.dumps({"cards": cards})

    return _call, calls


def _cards():
    return [
        {
            "category": "entities",
            "slug": "parser",
            "title": "Quasar Parser",
            "body": "The parser tokenizes quasar input.",
            "tags": ["parser"],
            "links": ["wiki/concepts/overview"],
        },
        {
            "category": "decisions",
            "slug": "parser-choice",
            "title": "Use quasar parser",
            "body": "Chosen because it is deterministic.",
            "tags": ["decision"],
        },
        {
            "category": "gotchas",
            "slug": "parser-timeout",
            "title": "Parser timeout trap",
            "body": "Large files time out unless chunked.",
            "tags": ["gotcha"],
        },
    ]


def test_ensure_core_creates_for_real_project_and_ignores_garbage(tmp_path):
    home = tmp_path / "profile-home"
    project = tmp_path / "my-project"
    project.mkdir()
    (project / "package.json").write_text('{"name":"my-project"}\n', encoding="utf-8")
    created = librarian.ensure_core_for_project(project, hermes_home=home)
    assert created["ok"] and created["status"] == "created" and created["slug"]
    vault = AtlasVault(hermes_home=home)
    vault.init()
    assert (vault.root / "cores" / created["slug"] / "INDEX.md").is_file()
    assert created["slug"] in vault.registry_rows()

    for name in ("temp", "home", "node_modules"):
        garbage = tmp_path / name
        garbage.mkdir()
        (garbage / "package.json").write_text('{"name":"x"}\n', encoding="utf-8")
        ignored = librarian.ensure_core_for_project(garbage, hermes_home=home)
        assert ignored["ok"] is False and ignored["status"] == "ignored"
    no_markers = tmp_path / "plain-folder"
    no_markers.mkdir()
    ignored = librarian.ensure_core_for_project(no_markers, hermes_home=home)
    assert ignored["ok"] is False and ignored["status"] == "ignored"


def test_ingest_creates_cards_and_second_ingest_updates_without_duplicates(tmp_path):
    vault, home = _make_vault(tmp_path)
    aux, calls = _aux_returning(_cards())
    messages = [
        {"role": "user", "content": "How does the quasar parser work?"},
        {"role": "assistant", "content": "It tokenizes quasar input."},
        {"role": "user", "content": "Why did we choose it?"},
        {"role": "assistant", "content": "Because it is deterministic."},
        {"role": "user", "content": "Any traps?"},
        {"role": "assistant", "content": "Large files time out unless chunked."},
    ]
    first = librarian.run_ingest(core="demo", messages=messages, hermes_home=home, vault=vault, aux_call=aux)
    assert first["ok"] and first["created"] == 3 and first["updated"] == 0
    assert calls["count"] == 1
    created = vault.index.all_note_meta()
    demo_notes = [item for item in created if item["core"] == "demo" and "/wiki/" in item["path"]]
    assert len(demo_notes) == 3
    assert {item["type"] for item in demo_notes} >= {"entity", "decision", "gotcha"}
    log_text = (vault.root / "cores" / "demo" / "LOG.md").read_text(encoding="utf-8")
    assert "action=librarian_ingest" in log_text and "created=3" in log_text
    index_text = (vault.root / "cores" / "demo" / "INDEX.md").read_text(encoding="utf-8")
    assert "parser" in index_text
    assert "parser" in service.atlas_search("quasar parser", core="demo", mode="fts", vault=vault)["results"][0]["title"].lower()

    updated_cards = [dict(card, body=card["body"] + " Added detail.") for card in _cards()]
    aux2, _ = _aux_returning(updated_cards)
    second = librarian.run_ingest(core="demo", messages=messages, hermes_home=home, vault=vault, aux_call=aux2)
    assert second["ok"] and second["created"] == 0 and second["updated"] == 3
    after = [item for item in vault.index.all_note_meta() if item["core"] == "demo" and "/wiki/" in item["path"]]
    assert len(after) == 3
    # updated bodies carry the appended knowledge, no duplicate files appeared
    parser_rel = "cores/demo/wiki/entities/parser.md"
    text = (vault.root / parser_rel).read_text(encoding="utf-8")
    assert "The parser tokenizes quasar input." in text
    assert "## Update" in text


def test_ingest_never_overwrites_reviewed_true(tmp_path):
    vault, home = _make_vault(tmp_path)
    rel = "cores/demo/wiki/entities/parser.md"
    old = "---\nid: demo/entities/parser\ntype: entity\ncore: demo\ntitle: Quasar Parser\nreviewed: true\n---\n\n# Quasar Parser\n\nHuman-reviewed body.\n"
    vault.write_note(rel, old)
    vault.refresh_core_index("demo")
    aux, _ = _aux_returning([_cards()[0]])
    result = librarian.run_ingest(core="demo", messages=[{"role": "user", "content": "quasar parser"}], hermes_home=home, vault=vault, aux_call=aux)
    assert result["ok"]
    assert result["updated"] == 0 and result["skipped"] == 1
    assert "Human-reviewed body." in (vault.root / rel).read_text(encoding="utf-8")
    assert "## Update" not in (vault.root / rel).read_text(encoding="utf-8")


def test_secret_guard_blocks_ingest_and_upsert(tmp_path):
    vault, home = _make_vault(tmp_path)
    secret_card = {
        "category": "gotchas",
        "slug": "leaked-key",
        "title": "Never leak key",
        "body": "key=sk-1234567890abcdefghijklmnop",
    }
    aux, _ = _aux_returning([secret_card])
    result = librarian.run_ingest(core="demo", messages=[{"role": "user", "content": "leak"}], hermes_home=home, vault=vault, aux_call=aux)
    assert result["blocked"] == 1 and result["created"] == 0
    assert not (vault.root / "cores/demo/wiki/gotchas/leaked-key.md").exists()
    main_log = (vault.root / "_core/LOG.md").read_text(encoding="utf-8")
    assert "action=secret_blocked" in main_log

    direct = service.atlas_upsert_note(
        "demo", "gotchas", "private-key", "Private key",
        "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n", vault=vault,
    )
    assert direct["ok"] is False and direct["status"] == "secret_blocked"
    assert not (vault.root / "cores/demo/wiki/gotchas/private-key.md").exists()


def test_file_back_tool_and_slash_save(tmp_path):
    vault, home = _make_vault(tmp_path)
    result = service.atlas_file_back(
        "Retry Budget",
        "Cap retries at 3 and log every failure.",
        core="demo",
        category="decisions",
        source_session="sess-1",
        vault=vault,
    )
    assert result["ok"] and result["status"] == "created"
    assert any(item["path"] == "cores/demo/wiki/decisions/retry-budget.md" for item in vault.index.all_note_meta())
    assert "Retry Budget" in (vault.root / "cores/demo/INDEX.md").read_text(encoding="utf-8")
    assert "action=create" in (vault.root / "cores/demo/LOG.md").read_text(encoding="utf-8")
    assert service.atlas_search("retry budget", core="demo", mode="fts", vault=vault)["count"] >= 1

    project = tmp_path / "demo-project"
    project.mkdir()
    (project / ".git").mkdir()
    saved = slash.run_atlas_command("save Inline Note | The answer is 42.", cwd=str(project), hermes_home=home, vault=vault)
    assert "Atlas save:" in saved and "Inline Note" in saved
    slash_saved = slash.run_atlas_command("fileback Cwd Save | Saved from slash", cwd=str(project), hermes_home=home, vault=vault)
    assert "Atlas save:" in slash_saved


def test_lint_detects_issues_and_never_touches_reviewed(tmp_path):
    vault, home = _make_vault(tmp_path)
    project = tmp_path / "demo-project"
    project.mkdir()
    (project / "package.json").write_text('{"name":"demo"}\n', encoding="utf-8")
    (project / "ARCHITECTURE.md").write_text("# ARCHITECTURE\n", encoding="utf-8")
    vault.ensure_core("demo", name="Demo Project", root=str(project))
    vault.write_scan_cache("demo", {"architecture_sha256": "stale-hash", "root": str(project)})

    def write(rel: str, content: str) -> None:
        vault.write_note(rel, content)

    write("cores/demo/wiki/entities/hub.md", "---\ntype: entity\ncore: demo\ntitle: Hub\n---\n\nLinks [[demo/wiki/entities/missing-ghost]] and [[demo/wiki/entities/peer]].\n")
    write("cores/demo/wiki/entities/peer.md", "---\ntype: entity\ncore: demo\ntitle: Peer\nreviewed: true\n---\n\nPeer notes.\n")
    write("cores/demo/wiki/entities/orphan.md", "---\ntype: entity\ncore: demo\ntitle: Orphan Note\n---\n\nNo links.\n")
    write("cores/demo/wiki/concepts/dup-a.md", "---\ntype: concept\ncore: demo\ntitle: Same Title\n---\n\nA.\n")
    write("cores/demo/wiki/entities/dup-b.md", "---\ntype: entity\ncore: demo\ntitle: Same Title\n---\n\nB.\n")
    # INDEX is stale/empty; reviewed true file must not change during lint --fix-index
    index_before = (vault.root / "cores/demo/INDEX.md").read_text(encoding="utf-8")
    peer_before = (vault.root / "cores/demo/wiki/entities/peer.md").read_bytes()

    report = librarian.run_lint(core="demo", fix_index=True, hermes_home=home, vault=vault)
    assert report["ok"] and report["core"] == "demo"
    kinds = {issue["type"] for issue in report["issues"]}
    assert {"broken_link", "orphan", "index_desync", "duplicate", "architecture_stale"} <= kinds
    assert report["fixed_index"] is True
    assert report["total_issues"] >= 5
    assert (vault.root / "cores/demo/.lint_report.json").is_file()
    saved = json.loads((vault.root / "cores/demo/.lint_report.json").read_text(encoding="utf-8"))
    assert saved["core"] == "demo" and saved["issues"]
    # reviewed true note untouched; only INDEX.md was synchronised
    assert (vault.root / "cores/demo/wiki/entities/peer.md").read_bytes() == peer_before
    index_after = (vault.root / "cores/demo/INDEX.md").read_text(encoding="utf-8")
    assert index_after != index_before and "orphan.md" in index_after
    # fix-index re-run resolves desync issue count (no new fix issue)
    report_after = librarian.run_lint(core="demo", hermes_home=home, vault=vault)
    assert report_after["fixed_index"] is False
    assert not any(issue["type"] == "index_fix" for issue in report_after["issues"])


def test_lint_optional_llm_contradictions_and_budget(tmp_path):
    vault, home = _make_vault(tmp_path)
    vault.write_note("cores/demo/wiki/entities/a.md", "---\ntype: entity\ncore: demo\ntitle: Alpha\n---\n\nUses port 8080.\n")
    vault.write_note("cores/demo/wiki/entities/b.md", "---\ntype: entity\ncore: demo\ntitle: Beta\n---\n\nUses port 9090.\n")
    vault.refresh_core_index("demo")

    def aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        return json.dumps({"conflicts": [{"a": "cores/demo/wiki/entities/a.md", "b": "cores/demo/wiki/entities/b.md", "reason": "port mismatch"}]})

    report = librarian.run_lint(core="demo", use_llm=True, hermes_home=home, vault=vault, aux_call=aux)
    contradictions = [issue for issue in report["issues"] if issue["type"] == "contradiction"]
    assert len(contradictions) == 1 and contradictions[0]["other"].endswith("b.md")


def test_runner_dedup_retry_and_status(tmp_path, monkeypatch):
    _vault, home = _make_vault(tmp_path)
    attempts = {"job": 0, "aux": 0}
    original_ingest = librarian.run_ingest

    def flaky_aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        attempts["aux"] += 1
        return json.dumps({"cards": [_cards()[1]]})

    def flaky_ingest(*args, **kwargs):
        attempts["job"] += 1
        if attempts["job"] == 1:
            return {"ok": False, "status": "error", "error": "transient aux failure"}
        return original_ingest(*args, aux_call=flaky_aux, **kwargs)

    monkeypatch.setattr(librarian, "run_ingest", flaky_ingest)
    runner = librarian.LibrarianRunner(home)
    job1 = runner.submit("ingest", core="demo", params={"messages": [{"role": "user", "content": "decide"}]})
    job2 = runner.submit("ingest", core="demo", params={"messages": [{"role": "user", "content": "decide"}]})
    assert job1["ok"] and job1["job_id"]
    assert job2.get("deduplicated") is True and job2["job_id"] == job1["job_id"]
    finished = runner.wait(job1["job_id"], timeout=10)
    assert finished["status"] == "done" and finished["attempts"] >= 2
    assert attempts["job"] >= 2
    status = runner.status()
    assert status["ok"] and any(item["job_id"] == job1["job_id"] for item in status["jobs"])
    assert any(item["path"] == "cores/demo/wiki/decisions/parser-choice.md" for item in finished["result"]["cards"])


def test_triggers_and_post_llm_counter_are_cheap(tmp_path, monkeypatch):
    _vault, home = _make_vault(tmp_path)
    scheduled: list[dict] = []

    class DummyRunner:
        def submit(self, kind, **kwargs):
            scheduled.append({"kind": kind, **kwargs})
            return {"ok": True, "job_id": "job-1", "kind": kind}

        def status(self, **kwargs):
            return {"ok": True, "jobs": [], "active": [], "active_count": 0}

    monkeypatch.setattr(librarian, "get_runner", lambda *_a, **_kw: DummyRunner())
    messages = [
        {"role": "user", "content": "one"},
        {"role": "assistant", "content": "two"},
        {"role": "user", "content": "three"},
        {"role": "user", "content": "four"},
        {"role": "user", "content": "five"},
    ]
    # session-end is substantive and schedules a background ingest without an aux call
    job = librarian.on_session_end_hook(messages, session_id="sess-1", hermes_home=home)
    assert job and job["kind"] == "ingest"
    # short sessions do nothing
    assert librarian.on_session_end_hook([{"role": "user", "content": "hi"}], session_id="sess-2", hermes_home=home) is None
    # post_llm_call counter only schedules every N turns
    cfg = librarian.DEFAULT_LIBRARIAN_CONFIG
    for _ in range(int(cfg["review_every_turns"]) - 1):
        assert librarian.post_llm_call_hook(session_id="counter-session", conversation_history=messages) is None
    librarian.post_llm_call_hook(session_id="counter-session", conversation_history=messages)
    assert any(item["kind"] == "ingest" and item.get("params", {}).get("source") == "background_review" for item in scheduled)
    # idle lint is due only after idle threshold and min interval
    assert librarian.maybe_lint_on_idle(home, now=1000, submit=False, force=True) == {"ok": True, "due": True}
    librarian._update_state(home, last_activity_at=1000, last_lint_at=1000, last_lint_requested_at=0)
    assert librarian.maybe_lint_on_idle(home, now=1100, submit=False) is None
    assert librarian.maybe_lint_on_idle(home, now=1000 + 86400 + 10, submit=False) == {"ok": True, "due": True}


def test_raw_watcher_picks_up_new_and_changed_files(tmp_path):
    vault, _home = _make_vault(tmp_path)
    raw_dir = vault.root / "cores" / "demo" / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    (raw_dir / "note.txt").write_text("raw fact one", encoding="utf-8")
    first = librarian.scan_raw_sources(vault, "demo")
    assert first["total"] == 1 and len(first["changed"]) == 1
    librarian.mark_raw_processed(vault, "demo", first["changed"], first["files"])
    second = librarian.scan_raw_sources(vault, "demo")
    assert second["changed"] == []
    (raw_dir / "note.txt").write_text("raw fact two changed", encoding="utf-8")
    third = librarian.scan_raw_sources(vault, "demo")
    assert len(third["changed"]) == 1 and "changed" in third["changed"][0]["text"]


def test_ingest_from_raw_and_slash_ingest_lint(tmp_path, monkeypatch):
    vault, home = _make_vault(tmp_path)
    raw_dir = vault.root / "cores" / "demo" / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    (raw_dir / "decision.md").write_text("We chose SQLite for the local index.", encoding="utf-8")
    aux, _ = _aux_returning([_cards()[1]])
    monkeypatch.setattr(librarian, "call_aux_model", aux)
    result = librarian.run_ingest(core="demo", hermes_home=home, vault=vault, source="raw")
    assert result["ok"] and result["created"] == 1 and result["raw_files"] == 1
    text = slash.run_atlas_command("ingest demo", hermes_home=home, vault=vault)
    assert "Atlas ingest:" in text
    lint_text = slash.run_atlas_command("lint demo", hermes_home=home, vault=vault)
    assert "Atlas lint:" in lint_text and "demo:" in lint_text


def _substantive_messages() -> list[dict]:
    return [
        {"role": "user", "content": "How does the quasar parser work?"},
        {"role": "assistant", "content": "It tokenizes quasar input."},
        {"role": "user", "content": "Why did we choose it?"},
        {"role": "assistant", "content": "Because it is deterministic."},
        {"role": "user", "content": "Any traps?"},
        {"role": "assistant", "content": "Large files time out unless chunked."},
    ]


def test_ingest_falls_back_to_a_general_core_outside_a_project(tmp_path, monkeypatch):
    """A session with no project core still writes: cards land in ``cores/general``."""
    vault, home = _make_vault(tmp_path)
    monkeypatch.setattr(
        librarian, "get_librarian_config",
        lambda hermes_home=None: dict(librarian.DEFAULT_LIBRARIAN_CONFIG))
    aux, _ = _aux_returning(_cards())
    result = librarian.run_ingest(
        messages=_substantive_messages(), hermes_home=home, vault=vault,
        aux_call=aux, respect_threshold=True)
    assert result["ok"], result
    assert result["core"] == "general"
    assert (vault.root / "cores" / "general" / "INDEX.md").is_file()
    notes = [i for i in vault.index.all_note_meta()
             if i["core"] == "general" and "/wiki/" in i["path"]]
    assert len(notes) == 3, notes


def test_ingest_logs_a_core_resolution_failure_when_the_fallback_is_off(tmp_path, monkeypatch):
    """A refused ingest must leave a journal line instead of failing silently."""
    vault, home = _make_vault(tmp_path)
    config = dict(librarian.DEFAULT_LIBRARIAN_CONFIG)
    config["core_fallback"] = ""
    monkeypatch.setattr(librarian, "get_librarian_config", lambda hermes_home=None: config)
    result = librarian.run_ingest(
        messages=[{"role": "user", "content": "hi"}], hermes_home=home, vault=vault)
    assert result["ok"] is False, result
    log = (vault.root / "_core" / "LOG.md").read_text(encoding="utf-8")
    assert "librarian_ingest_error" in log, log


def test_ingest_logs_a_too_short_noop(tmp_path, monkeypatch):
    vault, home = _make_vault(tmp_path)
    monkeypatch.setattr(
        librarian, "get_librarian_config",
        lambda hermes_home=None: dict(librarian.DEFAULT_LIBRARIAN_CONFIG))
    result = librarian.run_ingest(
        core="demo", messages=[{"role": "user", "content": "ok"}],
        hermes_home=home, vault=vault, respect_threshold=True)
    assert result["status"] == "noop", result
    log = (vault.root / "cores" / "demo" / "LOG.md").read_text(encoding="utf-8")
    assert "reason=too_short" in log, log
