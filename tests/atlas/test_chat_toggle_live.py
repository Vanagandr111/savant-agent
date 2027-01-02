"""Live per-chat Atlas switch: one open chat, tip row vs gateway root.

The desktop settings pane PATCHes the visible session row (the compression tip)
while a gateway agent stays keyed by the logical root.  Turning the switch OFF
must act on the very next turn: no prefetch, no warm block, no librarian block,
no atlas_* tools and no background ingest.  Turning it back ON restores it.
"""

from __future__ import annotations

import asyncio
import copy
import json
import sqlite3
import time
from pathlib import Path
from types import SimpleNamespace

from atlas import librarian, provider as provider_mod
from atlas.provider import AtlasMemoryProvider
from atlas.session_flag import (
    atlas_guidance_matches,
    filter_atlas_tool_names,
    filter_atlas_tools,
    is_atlas_enabled,
)
from atlas.vault import AtlasVault, dump_frontmatter

NOISE = "я перезапустил пк запустил приолжение и оно снова подрезает меню как первый раз"
NOTE_PATH = "cores/demo/wiki/entities/openskydive.md"
CTX = {"title": "OpenSkyDive launcher", "previous_message": "openskydive.exe не запускается"}


def _seed_chat(tmp_path: Path) -> tuple[Path, AtlasVault, str, str]:
    home = tmp_path / "home"
    home.mkdir()
    db = home / "state.db"
    conn = sqlite3.connect(db)
    conn.execute(
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, "
        "end_reason TEXT, source TEXT, model_config TEXT, started_at REAL)"
    )
    # Compression continuation: gateway logical owner is the root; desktop lists
    # and PATCHes the visible tip row.
    conn.execute(
        "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)",
        ("chat-root", None, "compression", "desktop", "{}", 1.0),
    )
    conn.execute(
        "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)",
        ("chat-tip", "chat-root", None, "desktop", "{}", 2.0),
    )
    conn.commit()
    conn.close()

    vault = AtlasVault(home / "atlas")
    vault.init()
    vault.ensure_core("demo", name="Demo Project", root=str(tmp_path / "demo-project"))
    vault.write_note(
        NOTE_PATH,
        dump_frontmatter(
            {
                "title": "OpenSkyDive",
                "type": "entity",
                "core": "demo",
                "tags": ["test"],
                "links": [],
                "reviewed": False,
            }
        )
        + "# OpenSkyDive\n\nOpenSkyDive launcher uses openskydive.exe for game profiles.\n",
    )
    vault.refresh_core_index("demo")
    return home, vault, "chat-root", "chat-tip"


def _aux_note():
    calls = {"n": 0}

    def _call(system_prompt: str, user_prompt: str, **kwargs) -> str:
        calls["n"] += 1
        return json.dumps({"paths": [NOTE_PATH]})

    _call.calls = calls
    return _call


def _toggle_via_settings_endpoint(monkeypatch, home: Path, session_id: str, enabled: bool):
    from hermes_cli.web_models import SessionRename
    from hermes_cli.web_routers import sessions as sessions_router

    monkeypatch.setattr(
        sessions_router,
        "_session_db_path_for_profile",
        lambda profile: home / "state.db",
    )
    res = asyncio.run(
        sessions_router.rename_session_endpoint(
            session_id, SessionRename(atlas_enabled=enabled), None
        )
    )
    assert res["ok"] is True and res["atlas_enabled"] is enabled


def test_patch_extra_fields_save_without_revision_on_new_and_compressed_aliases(
    tmp_path: Path, monkeypatch
):
    from atlas.session_flag import get_custom_system_prompt
    from hermes_cli.web_models import SessionRename
    from hermes_cli.web_routers import sessions as sessions_router

    home, vault, root, tip = _seed_chat(tmp_path)
    monkeypatch.setattr(
        sessions_router, "_session_db_path_for_profile", lambda profile: home / "state.db"
    )
    librarian.clear_prefetch_state()
    asyncio.run(sessions_router.rename_session_endpoint(
        tip,
        SessionRename(atlas_enabled=False, custom_system_prompt="  отвечай кратко  "),
        None,
    ))
    assert get_custom_system_prompt(root, hermes_home=home) == "отвечай кратко"
    assert get_custom_system_prompt(tip, hermes_home=home) == "отвечай кратко"
    assert is_atlas_enabled(root, hermes_home=home) is False
    assert is_atlas_enabled(tip, hermes_home=home) is False

    # A runtime id with no sessions row must still accept both extra fields.
    asyncio.run(sessions_router.rename_session_endpoint(
        "draft-runtime-only",
        SessionRename(atlas_enabled=True, custom_system_prompt="  только это  "),
        None,
    ))
    assert is_atlas_enabled("draft-runtime-only", hermes_home=home) is True
    assert get_custom_system_prompt("draft-runtime-only", hermes_home=home) == "только это"


def test_live_chat_toggle_off_clears_warm_prefetch_and_tools_then_on_restores(
    tmp_path: Path, monkeypatch
):
    home, vault, root, tip = _seed_chat(tmp_path)
    librarian.clear_prefetch_state()
    aux = _aux_note()

    # ---- turn 1: Atlas ON, warming the Librarian cache under the gateway root
    job = librarian.start_prefetch_job(
        NOISE, CTX, session_id=root, hermes_home=home, vault=vault,
        aux_call=aux, timeout=2.0,
    )
    assert job is not None and job.wait(2.0) and job.notes
    job.mark_turn_ended()
    warm = librarian.warm_prefetch_block(
        NOISE, CTX, session_id=root, hermes_home=home, vault=vault
    )
    assert warm is not None and warm["notes"]

    agent = SimpleNamespace(
        session_id=root, hermes_home=home, valid_tool_names={"atlas_search", "atlas_librarian", "read_file"},
        atlas_prefetch_callback=None,
    )
    provider = AtlasMemoryProvider()
    provider.initialize(root, hermes_home=home)
    warm_text = provider.prefetch(NOISE, session_id=root)
    assert warm_text and "<atlas_librarian>" in warm_text and NOTE_PATH in warm_text
    assert provider.prefetch_metadata() and provider.prefetch_metadata()["notes"]
    guidance = "## Atlas shared knowledge base\nAtlas instructions"
    assert atlas_guidance_matches(agent, guidance) is True
    tool_defs = [
        {"function": {"name": "atlas_search"}},
        {"function": {"name": "atlas_librarian"}},
        {"function": {"name": "read_file"}},
    ]
    assert filter_atlas_tool_names(agent.valid_tool_names, root, hermes_home=home) == agent.valid_tool_names
    assert len(filter_atlas_tools(tool_defs, root, hermes_home=home)) == 3

    # ---- user flips the right-panel chat switch OFF through the settings PATCH
    calls_before_off = aux.calls["n"]
    _toggle_via_settings_endpoint(monkeypatch, home, tip, False)
    assert is_atlas_enabled(root, hermes_home=home) is False
    assert is_atlas_enabled(tip, hermes_home=home) is False
    assert job.cancelled is True
    assert librarian.get_prefetch_job(root, home) is None
    assert librarian.warm_prefetch_block(NOISE, CTX, session_id=root, hermes_home=home, vault=vault) is None

    # ---- turn 2 in the same open chat: no prefetch job, no meta, no blocks
    provider2 = AtlasMemoryProvider()
    provider2.initialize(root, hermes_home=home)
    assert provider2.prefetch(NOISE, session_id=root) == ""
    assert provider2.prefetch_metadata() is None
    meta_events = []
    agent.atlas_prefetch_callback = meta_events.append
    assert librarian.start_prefetch_job(
        NOISE, CTX, session_id=root, hermes_home=home, vault=vault, aux_call=aux
    ) is None
    messages = [
        {"role": "user", "content": NOISE},
        {"role": "tool", "tool_call_id": "c", "content": "tool result"},
    ]
    assert librarian.inject_ready_librarian(agent, messages, current_turn_user_idx=0) is False
    assert not any(m.get("_atlas_librarian_context") for m in messages)
    assert "<atlas_librarian>" not in json.dumps(messages)
    assert meta_events == []
    assert aux.calls["n"] == calls_before_off

    # atlas_* tools disappear from the request schemas and the validation set
    assert filter_atlas_tools(tool_defs, root, hermes_home=home) == [
        {"function": {"name": "read_file"}}
    ]
    assert filter_atlas_tool_names(agent.valid_tool_names, root, hermes_home=home) == {"read_file"}
    # system prompt guidance is stale on the OFF turn and would be rebuilt without it
    assert atlas_guidance_matches(agent, guidance) is False
    assert atlas_guidance_matches(agent, "plain prompt without atlas") is True

    # auto-indexing paths are closed: hooks, runner and direct ingest skip
    submitted = []
    monkeypatch.setattr(librarian, "get_runner", lambda home_arg=None: SimpleNamespace(
        submit=lambda *a, **kw: submitted.append((a, kw)) or {"ok": True}
    ))
    for _ in range(8):
        librarian.post_llm_call_hook(session_id=root, conversation_history=[
            {"role": "user", "content": "substantive question about architecture"},
            {"role": "assistant", "content": "substantive answer with decisions and commands"},
        ], hermes_home=home)
    assert submitted == []
    assert librarian.on_session_end_hook(
        [{"role": "user", "content": "x"}] * 20, session_id=root, hermes_home=home
    ) is None
    skipped = librarian.run_ingest(session_id=root, hermes_home=home, vault=vault)
    assert skipped["ok"] is True and skipped.get("skipped") == "atlas-disabled"

    # ---- user turns the same chat switch back ON (again at the visible tip)
    _toggle_via_settings_endpoint(monkeypatch, home, tip, True)
    assert is_atlas_enabled(root, hermes_home=home) is True
    assert is_atlas_enabled(tip, hermes_home=home) is True
    # old warm cache was cleared: next turn starts a fresh job with the root id
    starts = []
    monkeypatch.setattr(
        librarian,
        "start_prefetch_job",
        lambda *a, **kw: starts.append(kw) or SimpleNamespace(done=lambda: False),
    )
    provider3 = AtlasMemoryProvider()
    provider3.initialize(root, hermes_home=home)
    assert provider3.prefetch(NOISE, session_id=root) == ""
    assert starts and starts[-1]["session_id"] == root
    assert filter_atlas_tools(tool_defs, root, hermes_home=home) == tool_defs
    assert atlas_guidance_matches(agent, guidance) is True
