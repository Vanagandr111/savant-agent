from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent.memory_provider import is_trivial_prompt
from agent.turn_context import _memory_turn_start_and_prefetch, compose_user_api_content
from atlas import arch_tool
from atlas.prefetch_fallback import build_fallback_context
from atlas.provider import (
    PREFETCH_CHAR_BUDGET,
    PREFETCH_MAX_NOTES,
    PREFETCH_MAX_TOKENS,
    AtlasMemoryProvider,
    build_prefetch_context,
    estimate_prefetch_tokens,
)
from atlas.resolve import is_real_project, load_projects, resolve_active_core, resolve_location
from atlas.vault import AtlasVault
from hermes_cli import projects_db as pdb
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_seed import seed_session


def _seed_home(tmp_path: Path) -> dict:
    home = tmp_path / "home"
    home.mkdir()
    project = tmp_path / "demo-app"
    project.mkdir()
    (project / "package.json").write_text('{"name": "demo-app"}\n', encoding="utf-8")
    (project / ".git").mkdir()
    conn = pdb.connect(home / "projects.db")
    try:
        project_id = pdb.create_project(
            conn,
            name="Demo App",
            folders=[str(project)],
            primary_path=str(project),
        )
    finally:
        conn.close()
    store = open_persistence(profile_scope(home=home))
    try:
        seed_session(
            store,
            "sess-1",
            "cli",
            cwd=str(project),
            git_repo_root=str(project),
            title="Demo session",
        )
    finally:
        store.close()
    return {"home": home, "project": project, "project_id": project_id, "slug": "demo-app"}


def _make_vault(info: dict) -> AtlasVault:
    vault = AtlasVault(info["home"] / "atlas")
    vault.init()
    vault.ensure_core(info["slug"], name="Demo App", root=str(info["project"]), project_id=info["project_id"])
    return vault


def _write_notes(vault: AtlasVault, slug: str) -> None:
    notes = [
        ("entities/parser.md", "# Parser entity\n\nParser configuration controls tokenization and quasar parsing."),
        ("decisions/adr-parser.md", "# Parser decision\n\nDecision: parser configuration stays deterministic."),
        ("gotchas/parser-cache.md", "# Parser cache gotcha\n\nParser cache invalidates when configuration changes."),
        ("concepts/tokenization.md", "# Tokenization\n\nHow parser configuration affects tokenization."),
        ("entities/indexer.md", "# Indexer\n\nIndexer rebuilds from parser output."),
    ]
    for rel, body in notes:
        vault.write_note(
            f"cores/{slug}/wiki/{rel}",
            f"---\nid: {rel.split('/')[-1]}\ntype: {rel.split('/')[0]}\ncore: {slug}\ntags: [parser]\n"
            f"reviewed: false\n---\n\n{body}\n",
        )


def _setup_ready(tmp_path: Path) -> tuple[dict, AtlasVault]:
    info = _seed_home(tmp_path)
    vault = _make_vault(info)
    _write_notes(vault, info["slug"])
    arch_tool.generate_architecture(
        info["project"],
        atlas_root=info["home"] / "atlas",
        slug=info["slug"],
        exclude_git=False,
        generated_at="2026-01-02T03:04:05Z",
    )
    return info, vault


def test_provider_is_bundled_and_available():
    from plugins.memory import discover_memory_providers, load_memory_provider

    providers = {name: (ok, desc) for name, desc, ok in discover_memory_providers()}
    assert "atlas" in providers
    ok, description = providers["atlas"]
    assert ok is True and "Atlas memory provider" in description
    loaded = load_memory_provider("atlas", register_skills=False)
    assert isinstance(loaded, AtlasMemoryProvider)
    assert loaded.system_prompt_block() == ""


def test_session_project_resolution_and_fallbacks(tmp_path):
    info = _seed_home(tmp_path)
    home, project = info["home"], info["project"]

    active = resolve_active_core("sess-1", hermes_home=home)
    assert active is not None
    assert active["slug"] == "demo-app"
    assert active["source"] == "project_path"
    assert Path(active["root"]) == project.resolve()
    assert active["core_exists"] is False  # vault has no core yet

    # Explicit project_id membership wins over path matching.
    with sqlite3.connect(str(home / "state.db")) as conn:
        conn.execute("UPDATE sessions SET project_id = ? WHERE id = ?", (info["project_id"], "sess-1"))
    active = resolve_active_core("sess-1", hermes_home=home)
    assert active is not None and active["source"] == "project_id" and active["slug"] == "demo-app"

    # Longest-prefix folder match when there is no git repo root / explicit project id.
    sub = project / "sub"
    sub.mkdir()
    conn = pdb.connect(home / "projects.db")
    try:
        sub_id = pdb.create_project(conn, name="Sub Project", folders=[str(sub)], primary_path=str(sub))
    finally:
        conn.close()
    store = open_persistence(profile_scope(home=home))
    try:
        seed_session(store, "sess-sub", "cli", cwd=str(sub))
    finally:
        store.close()
    active = resolve_active_core("sess-sub", hermes_home=home)
    assert active is not None
    assert active["slug"] == "sub-project"
    assert active["project_id"] == sub_id
    assert active["source"] == "project_path"

    # No projects.db match -> slug from cwd/repo basename.
    loose = tmp_path / "loose-dir"
    loc = resolve_location(cwd=str(loose), hermes_home=home)
    assert loc is not None and loc["slug"] == "loose-dir" and loc["source"] == "fallback"

    # Unknown session / plain folder handling.
    assert resolve_active_core("does-not-exist", hermes_home=home) is None
    plain = tmp_path / "plain"
    plain.mkdir()
    assert not is_real_project(plain)
    assert is_real_project(project)
    assert not is_real_project(Path.home())
    projects = load_projects(home)
    assert any(item["slug"] == "demo-app" for item in projects)


def test_prefetch_block_is_bounded_and_tracks_architecture_status(tmp_path):
    info, _vault = _setup_ready(tmp_path)
    provider = AtlasMemoryProvider()
    provider.initialize("sess-1", hermes_home=str(info["home"]), platform="cli")
    assert provider.system_prompt_block() == ""
    text = build_prefetch_context(
        "parser configuration tokenization", "sess-1", hermes_home=str(info["home"])
    )["text"]
    assert "Atlas memory" in text
    assert "Demo App (demo-app)" in text
    assert "cores/demo-app/INDEX.md" in text.replace("\\", "/")
    assert "ARCHITECTURE.md" in text and "[up to date]" in text
    assert 3 <= text.count("\n- [[") <= PREFETCH_MAX_NOTES
    assert len(text) <= PREFETCH_CHAR_BUDGET
    assert estimate_prefetch_tokens(text) <= PREFETCH_MAX_TOKENS

    arch = info["project"] / "ARCHITECTURE.md"
    arch.write_text(arch.read_text(encoding="utf-8") + "\nstale edit\n", encoding="utf-8")
    stale = build_prefetch_context(
        "parser configuration tokenization", "sess-1", hermes_home=str(info["home"])
    )["text"]
    assert "[stale]" in stale and "[up to date]" not in stale

    # Deterministic output for identical state.
    provider2 = build_prefetch_context(
        "parser configuration tokenization", "sess-1", hermes_home=str(info["home"])
    )["text"]
    provider3 = build_prefetch_context(
        "parser configuration tokenization", "sess-1", hermes_home=str(info["home"])
    )["text"]
    assert provider2 == provider3 == stale


def test_prefetch_hint_only_for_real_unindexed_project(tmp_path):
    info = _seed_home(tmp_path)
    # project has a marker + a projects.db row, but no Atlas core yet
    provider = AtlasMemoryProvider()
    provider.initialize("sess-1", hermes_home=str(info["home"]), platform="cli")
    hint = provider.prefetch("hello there", session_id="sess-1")
    assert hint and "/atlas scan" in hint and "\n" not in hint
    assert provider.recall_status() is None

    plain_home = tmp_path / "home-plain"
    (plain_home / "atlas").mkdir(parents=True)
    seed = open_persistence(profile_scope(home=plain_home))
    try:
        seed_session(seed, "sess-plain", "cli", cwd=str(plain_home))
    finally:
        seed.close()
    plain_provider = AtlasMemoryProvider()
    plain_provider.initialize("sess-plain", hermes_home=str(plain_home), platform="cli")
    assert plain_provider.prefetch("hello there", session_id="sess-plain") == ""


class _StubMemoryManager:
    def __init__(self, provider: AtlasMemoryProvider):
        self.provider = provider
        self.prefetch_queries: list[str] = []

    def on_turn_start(self, *args, **kwargs):
        return None

    def prefetch_all(self, query: str, *, session_id: str = "") -> str:
        self.prefetch_queries.append(query)
        return self.provider.prefetch(query, session_id=session_id)

    def describe_recall(self) -> str:
        return ""


def test_host_prefetch_gate_trivial_prompts_and_system_prompt_unchanged(tmp_path):
    info, _ = _setup_ready(tmp_path)
    provider = AtlasMemoryProvider()
    provider.initialize("sess-1", hermes_home=str(info["home"]), platform="cli")
    manager = _StubMemoryManager(provider)
    agent = SimpleNamespace(
        _memory_manager=manager,
        _user_turn_count=1,
        model="test-model",
        session_id="sess-1",
        system_prompt="SYSTEM-PROMPT-BYTES",
        _emit_status=lambda *args, **kwargs: None,
    )

    for trivial in ("ok", "/help"):
        assert is_trivial_prompt(trivial) is True
        assert _memory_turn_start_and_prefetch(agent, trivial, None, "") == ""
    assert manager.prefetch_queries == []

    system_before = agent.system_prompt
    block = _memory_turn_start_and_prefetch(agent, "parser configuration tokenization", None, "")
    assert manager.prefetch_queries == ["parser configuration tokenization"]
    # The first model step is never blocked by the background Librarian.
    assert block == ""
    assert agent.system_prompt == system_before  # byte-for-byte unchanged
    assert provider.system_prompt_block() == ""
    composed = compose_user_api_content("user ask", "<memory-context>test</memory-context>", "")
    assert composed is not None
    assert composed.startswith("user ask\n\n<memory-context>")
    assert "SYSTEM-PROMPT-BYTES" not in composed


def test_pre_compress_writes_light_raw_checkpoint_without_llm(tmp_path):
    info, _ = _setup_ready(tmp_path)
    provider = AtlasMemoryProvider()
    provider.initialize("sess-1", hermes_home=str(info["home"]), platform="cli")
    messages = [
        {"role": "user", "content": "first question"},
        {"role": "assistant", "content": "answer", "tool_calls": [{"id": "1"}]},
        {"role": "tool", "content": "tool output", "tool_call_id": "1"},
        {"role": "user", "content": "second question"},
    ]
    assert provider.on_pre_compress(messages) == ""
    raw_dir = info["home"] / "atlas" / "cores" / "demo-app" / "raw"
    files = sorted(raw_dir.glob("precompress-*.jsonl"))
    assert files, "raw checkpoint file expected"
    lines = [json.loads(line) for line in files[-1].read_text(encoding="utf-8").splitlines()]
    assert lines[0] == {"role": "user", "content": "first question"}
    assert lines[-1] == {"role": "user", "content": "second question"}
    assert list(raw_dir.glob("*.md")) == []

    sub_provider = AtlasMemoryProvider()
    sub_provider.initialize("sess-1", hermes_home=str(info["home"]), platform="cli", agent_context="subagent")
    before = len(files)
    sub_provider.on_pre_compress(messages)
    assert len(sorted(raw_dir.glob("precompress-*.jsonl"))) == before


def test_pre_llm_call_fallback_hook_shape_and_no_double_injection(tmp_path, monkeypatch):
    info, _ = _setup_ready(tmp_path)
    from atlas import prefetch_fallback
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    token = set_hermes_home_override(str(info["home"]))
    try:
        monkeypatch.setattr(prefetch_fallback, "_configured_memory_provider", lambda: "honcho")
        result = prefetch_fallback.pre_llm_call_fallback(
            user_message="parser configuration tokenization",
            session_id="sess-1",
        )
        assert isinstance(result, dict) and "Atlas memory" in result["context"]

        monkeypatch.setattr(prefetch_fallback, "_configured_memory_provider", lambda: "atlas")
        assert (
            prefetch_fallback.pre_llm_call_fallback(
                user_message="parser configuration tokenization",
                session_id="sess-1",
            )
            is None
        )
        monkeypatch.setattr(prefetch_fallback, "_configured_memory_provider", lambda: "honcho")
        assert prefetch_fallback.pre_llm_call_fallback(user_message="ok", session_id="sess-1") is None
    finally:
        reset_hermes_home_override(token)


def test_prefetch_fallback_respects_active_provider_and_trivial_prompts(tmp_path):
    info, _ = _setup_ready(tmp_path)
    text = build_fallback_context(
        "parser configuration tokenization",
        "sess-1",
        hermes_home=info["home"],
        active_provider="honcho",
    )
    assert "Atlas memory" in text and "demo-app" in text
    assert (
        build_fallback_context(
            "parser configuration tokenization",
            "sess-1",
            hermes_home=info["home"],
            active_provider="atlas",
        )
        == ""
    )
    for trivial in ("ok", "/help"):
        assert (
            build_fallback_context(trivial, "sess-1", hermes_home=info["home"], active_provider="honcho")
            == ""
        )
