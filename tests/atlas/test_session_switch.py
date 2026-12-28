from __future__ import annotations

from types import SimpleNamespace

from atlas import provider as provider_mod
from atlas.provider import AtlasMemoryProvider, build_prefetch_context
from atlas.session_flag import filter_atlas_tools, is_atlas_enabled, set_atlas_enabled


def test_flag_defaults_true_and_persists(tmp_path):
    db = tmp_path / "state.db"
    assert is_atlas_enabled("missing", db_path=db) is True
    set_atlas_enabled("s1", False, db_path=db)
    assert is_atlas_enabled("s1", db_path=db) is False
    set_atlas_enabled("s1", True, db_path=db)
    assert is_atlas_enabled("s1", db_path=db) is True


def test_disabled_session_skips_prefetch_and_tools(tmp_path, monkeypatch):
    set_atlas_enabled("s1", False, db_path=tmp_path / "state.db")
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    called = []
    monkeypatch.setattr(provider_mod, "resolve_active_core", lambda **kw: called.append(1))
    ctx = build_prefetch_context("hello", "s1", hermes_home=tmp_path)
    assert ctx["text"] == "" and ctx["notes"] == [] and not called
    tools = [
        {"function": {"name": "atlas_search"}},
        {"function": {"name": "atlas_read"}},
        {"function": {"name": "read_file"}},
    ]
    assert [t["function"]["name"] for t in filter_atlas_tools(tools, "s1", hermes_home=tmp_path)] == ["read_file"]


def test_enabled_session_returns_structured_prefetch_notes(tmp_path, monkeypatch):
    set_atlas_enabled("s1", True, db_path=tmp_path / "state.db")
    monkeypatch.setattr(provider_mod, "resolve_active_core", lambda **kw: {
        "slug": "demo", "name": "Demo core", "core_exists": True,
        "architecture_path": tmp_path / "ARCHITECTURE.md", "architecture_status": "fresh",
    })
    monkeypatch.setattr(provider_mod, "_relevant_notes", lambda vault, query, slug: [
        {"path": "cores/demo/wiki/a.md", "title": "Note A", "core": slug},
        {"path": "cores/demo/wiki/b.md", "title": "Note B", "core": slug},
    ])
    ctx = build_prefetch_context("question", "s1", hermes_home=tmp_path, vault=SimpleNamespace(root=tmp_path))
    assert ctx["core"] == "demo" and ctx["core_name"] == "Demo core"
    assert ctx["notes"] == [
        {"path": "cores/demo/wiki/a.md", "title": "Note A"},
        {"path": "cores/demo/wiki/b.md", "title": "Note B"},
    ]
    assert "Atlas memory" in ctx["text"]


def test_provider_skips_pre_compress_and_session_end_when_disabled(tmp_path, monkeypatch):
    set_atlas_enabled("s1", False, db_path=tmp_path / "state.db")
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    p = AtlasMemoryProvider()
    p.initialize("s1", hermes_home=tmp_path)
    called = []
    import atlas.librarian as librarian
    monkeypatch.setattr(librarian, "on_session_end_hook", lambda *a, **k: called.append("end"))
    assert p.on_pre_compress([{"role": "user", "content": "hi"}]) == ""
    p.on_session_end([])
    assert called == []


def test_background_review_ingest_skips_disabled_session(tmp_path, monkeypatch):
    set_atlas_enabled("s-bg", False, db_path=tmp_path / "state.db")
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    from agent.background_review import _schedule_atlas_librarian_ingest
    import atlas.librarian as librarian
    called = []
    monkeypatch.setattr(librarian, "schedule_after_review", lambda **kw: called.append(kw) or {"id": 1})
    agent = SimpleNamespace(session_id="s-bg", hermes_home=tmp_path)
    assert _schedule_atlas_librarian_ingest(agent, [{"role": "user", "content": "x"}], explicit=False) is None
    assert called == []


def test_custom_prompt_is_per_session_and_optional(tmp_path, monkeypatch):
    from atlas.session_flag import get_custom_system_prompt, set_custom_system_prompt
    db = tmp_path / "state.db"
    assert get_custom_system_prompt("s1", db_path=db) == ""
    set_custom_system_prompt("s1", "  отвечай кратко  ", db_path=db)
    assert get_custom_system_prompt("s1", db_path=db) == "отвечай кратко"
    assert get_custom_system_prompt("s2", db_path=db) == ""
    long = "x" * 20000
    assert len(set_custom_system_prompt("s1", long, db_path=db)) == 16000


def test_system_prompt_parts_adds_chat_instructions_only_for_that_session(tmp_path, monkeypatch):
    from atlas.session_flag import set_custom_system_prompt
    set_custom_system_prompt("s1", "только для первого чата", db_path=tmp_path / "state.db")
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    from types import SimpleNamespace
    from agent.system_prompt import build_system_prompt_parts
    agent = SimpleNamespace(
        session_id="s1", hermes_home=tmp_path, valid_tool_names=set(), model="test", provider="test",
        platform="cli", _memory_manager=None, _memory_store=None, context_compressor=None,
        ephemeral_system_prompt=None, working_directory=None, _identity_name=None,
        _cached_system_prompt=None, _cached_system_prompt_static=None,
        load_soul_identity=False, skip_context_files=True, context_files=None,
        _context_engine=None, _context_engine_tool_names=set(), platform_config=None,
        prefill_messages=None, personality=None, response_style=None, yolo_mode=False,
        _prompt_cache_scope=None, tool_progress_mode="all", _persist_disabled=True,
        _session_db=None, _user_name=None, profile_name="default", pass_session_id=False, _bot_chat_timeless_prompt=False,
    )
    parts = build_system_prompt_parts(agent)
    assert "<chat_instructions>" in parts["context"]
    assert "только для первого чата" in parts["context"]
    other = SimpleNamespace(**{**agent.__dict__, "session_id": "s2"})
    parts2 = build_system_prompt_parts(other)
    assert "только для первого чата" not in parts2["context"]
