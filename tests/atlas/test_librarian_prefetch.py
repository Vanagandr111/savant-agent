"""Hybrid Atlas prefetch: smart FTS shortlist, background Librarian, explicit tool."""

from __future__ import annotations

import copy
import json
import time
from pathlib import Path
from types import SimpleNamespace

from atlas import librarian, service
from atlas.session_flag import set_atlas_enabled
from atlas.vault import AtlasVault, dump_frontmatter, parse_frontmatter

NOISE = "я перезапустил пк запустил приолжение и оно снова подрезает меню как первый раз"
OPENSKYDIVE_PATH = "cores/demo/wiki/entities/openskydive.md"
CTX = {"title": "OpenSkyDive launcher", "previous_message": "openskydive.exe не запускается"}


def _make_vault(tmp_path: Path) -> tuple[Path, AtlasVault]:
    home = tmp_path / "home"
    home.mkdir()
    vault = AtlasVault(home / "atlas")
    vault.init()
    vault.ensure_core("demo", name="Demo Project", root=str(tmp_path / "demo-project"))
    notes = [
        ("Qwen4", "qwen4", "Qwen4 is a language model served by the aggregator."),
        ("Barotrauma", "barotrauma", "Barotrauma is a cooperative submarine simulation."),
        ("Direct Connect", "directconnect", "Direct Connect is a peer-to-peer file sharing protocol."),
        ("OpenSkyDive", "openskydive", "OpenSkyDive launcher uses openskydive.exe for game profiles."),
    ]
    for title, slug, body in notes:
        vault.write_note(
            f"cores/demo/wiki/entities/{slug}.md",
            dump_frontmatter(
                {
                    "title": title,
                    "type": "entity",
                    "core": "demo",
                    "tags": ["test"],
                    "links": [],
                    "reviewed": False,
                }
            )
            + f"# {title}\n\n{body}\n",
        )
    vault.refresh_core_index("demo")
    return home, vault


def _aux_selecting(selection: list[str]):
    calls = {"prompt": ""}

    def _call(system_prompt: str, user_prompt: str, **kwargs) -> str:
        calls["prompt"] = user_prompt
        return json.dumps({"paths": selection})

    return _call, calls


def _agent(session_id: str, home: Path) -> SimpleNamespace:
    return SimpleNamespace(
        session_id=session_id,
        hermes_home=home,
        atlas_prefetch_callback=None,
    )


def test_noise_without_context_returns_empty_without_an_llm_call(tmp_path):
    home, vault = _make_vault(tmp_path)
    librarian.clear_prefetch_state()
    aux, calls = _aux_selecting([OPENSKYDIVE_PATH])

    job = librarian.start_prefetch_job(
        NOISE, {}, session_id="sess-noise", hermes_home=home, vault=vault, aux_call=aux, timeout=1.0
    )
    assert job is not None
    assert job.wait(2.0) == []
    assert job.trivial is True
    assert calls["prompt"] == ""

    explicit = service.atlas_librarian(
        NOISE, core="demo", session_context={}, hermes_home=home, vault=vault, aux_call=aux, timeout=1.0
    )
    assert explicit["ok"] is True and explicit["notes"] == []
    assert calls["prompt"] == ""


def test_context_anchor_reaches_openskydive_and_rejects_unrelated_notes(tmp_path):
    home, vault = _make_vault(tmp_path)
    librarian.clear_prefetch_state()

    shortlist = librarian.shortlist_for_librarian(
        NOISE, CTX, limit=15, core="demo", hermes_home=home, vault=vault
    )
    paths = [item["path"] for item in shortlist]
    assert OPENSKYDIVE_PATH in paths
    assert not any("qwen4" in path.lower() or "barotrauma" in path.lower() for path in paths)
    assert all(set(("path", "title", "snippet", "score")) <= set(item) for item in shortlist)

    aux, calls = _aux_selecting([OPENSKYDIVE_PATH])
    chosen = librarian.select_librarian_notes(
        NOISE, CTX, core="demo", hermes_home=home, vault=vault, aux_call=aux, timeout=1.0
    )
    assert chosen["count"] == 1
    assert [note["path"] for note in chosen["notes"]] == [OPENSKYDIVE_PATH]
    assert "openskydive" in calls["prompt"].lower()
    assert "OpenSkyDive" in chosen["notes"][0]["title"]

    typo = librarian.shortlist_for_librarian(
        "openskydve", {"title": "OpenSkyDive launcher"}, limit=15, core="demo",
        hermes_home=home, vault=vault,
    )
    assert [item["path"] for item in typo] == [OPENSKYDIVE_PATH]


def test_background_injection_is_non_blocking_before_step_two_and_gated_by_switch(tmp_path):
    home, vault = _make_vault(tmp_path)
    librarian.clear_prefetch_state()
    release = SimpleNamespace(done=False)

    def slow_aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        deadline = time.monotonic() + 0.5
        while time.monotonic() < deadline:
            if release.done:
                break
            time.sleep(0.005)
        return json.dumps({"paths": [OPENSKYDIVE_PATH]})

    agent = _agent("sess-bg", home)
    events = []
    agent.atlas_prefetch_callback = lambda meta: events.append(meta)
    started = time.monotonic()
    job = librarian.start_prefetch_job(
        NOISE, CTX, session_id="sess-bg", hermes_home=home, vault=vault, aux_call=slow_aux, timeout=2.0
    )
    assert job is not None
    assert time.monotonic() - started < 0.2  # step 1 does not wait for the Librarian
    messages = [
        {"role": "user", "content": NOISE},
        {"role": "assistant", "content": "", "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "terminal", "arguments": "{}"}}
        ]},
        {"role": "tool", "tool_call_id": "c1", "content": "tool result"},
    ]
    prefix = copy.deepcopy(messages)
    assert librarian.inject_ready_librarian(agent, messages, current_turn_user_idx=0) is False  # not ready yet
    release.done = True
    assert [n["path"] for n in job.wait(2.0)] == [OPENSKYDIVE_PATH]

    assert librarian.inject_ready_librarian(agent, messages, current_turn_user_idx=0) is True
    assert messages[: len(prefix)] == prefix  # the prefix before step 2 is byte-identical
    block = messages[-1]["content"]
    assert messages[-1]["_atlas_librarian_context"] is True
    assert "<atlas_librarian>" in block and OPENSKYDIVE_PATH in block
    assert "atlas_librarian" in block and "atlas_read" in block and "atlas_search" in block
    assert events and events[0]["notes"][0]["path"] == OPENSKYDIVE_PATH
    assert librarian.inject_ready_librarian(agent, messages, current_turn_user_idx=0) is False

    # The chat switch stops the background job before any aux/model call is spawned.
    set_atlas_enabled("sess-off", False, hermes_home=home)
    calls = {"n": 0}

    def never_called(*args, **kwargs):
        calls["n"] += 1
        return "{}"

    assert librarian.start_prefetch_job(
        NOISE, CTX, session_id="sess-off", hermes_home=home, vault=vault, aux_call=never_called
    ) is None
    off_messages = [{"role": "user", "content": NOISE}, {"role": "tool", "tool_call_id": "c", "content": "x"}]
    assert librarian.inject_ready_librarian(_agent("sess-off", home), off_messages, current_turn_user_idx=0) is False
    assert calls["n"] == 0


def test_explicit_librarian_uses_shortlist_and_degrades_on_timeout(tmp_path):
    home, vault = _make_vault(tmp_path)
    librarian.clear_prefetch_state()
    aux, _ = _aux_selecting([OPENSKYDIVE_PATH])

    result = service.atlas_librarian(
        NOISE, core="demo", session_context=CTX, hermes_home=home, vault=vault, aux_call=aux, timeout=1.0
    )
    assert result["ok"] is True and result["count"] == 1
    assert result["notes"][0]["path"] == OPENSKYDIVE_PATH

    def slow_aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        time.sleep(1.0)
        return json.dumps({"paths": [OPENSKYDIVE_PATH]})

    started = time.monotonic()
    timed_out = service.atlas_librarian(
        NOISE, core="demo", session_context=CTX, hermes_home=home, vault=vault, aux_call=slow_aux, timeout=0.05
    )
    assert time.monotonic() - started < 0.5
    assert timed_out["ok"] is True and timed_out["notes"] == []
    assert timed_out["degraded"] is True and timed_out["error"] == "timeout"

    def broken_aux(*args, **kwargs):
        raise RuntimeError("network down")

    failed = service.atlas_librarian(
        NOISE, core="demo", session_context=CTX, hermes_home=home, vault=vault, aux_call=broken_aux, timeout=0.5
    )
    assert failed["ok"] is True and failed["notes"] == []
    assert failed["degraded"] is True


def test_warm_cache_serves_the_next_turn_without_waiting_for_another_model_call(tmp_path, monkeypatch):
    home, vault = _make_vault(tmp_path)
    librarian.clear_prefetch_state()
    from atlas.provider import AtlasMemoryProvider

    aux, calls = _aux_selecting([OPENSKYDIVE_PATH])
    monkeypatch.setattr(librarian, "call_aux_model", aux)
    agent = _agent("sess-warm", home)
    provider = AtlasMemoryProvider()
    provider.initialize("sess-warm", hermes_home=str(home), platform="cli")

    query = "OpenSkyDive openskydive.exe launcher"
    assert provider.prefetch(query, session_id="sess-warm") == ""
    job = librarian.get_prefetch_job("sess-warm", home)
    assert job is not None and [n["path"] for n in job.wait(2.0)] == [OPENSKYDIVE_PATH]
    librarian.finish_librarian_turn(agent)  # one-step turn: nothing injected, store warm

    block = provider.prefetch(query, session_id="sess-warm")
    assert "<atlas_librarian>" in block and OPENSKYDIVE_PATH in block
    assert calls["prompt"] != ""  # the cache came from the first aux result


def test_warm_cache_refuses_empty_or_unrelated_current_tokens(tmp_path):
    home, vault = _make_vault(tmp_path)
    entry = {
        "notes": [{"path": OPENSKYDIVE_PATH, "title": "OpenSkyDive", "snippet": "", "score": 1.0}],
        "query": "OpenSkyDive openskydive.exe",
        "query_tokens": ["openskydive", "exe"],
        "created_at": time.time(),
        "core": "demo",
        "core_name": "Demo",
    }
    assert librarian._warm_cache_valid(entry, "ок", {}, home, vault) is False
    assert librarian._warm_cache_valid(entry, "совсем другая тема", {}, home, vault) is False
    assert librarian._warm_cache_valid(entry, "openskydive", {}, home, vault) is True


def test_index_fallback_prefers_quality_and_fresh_mtime_over_file_order(tmp_path):
    home, vault = _make_vault(tmp_path)
    files = {
        "old": "cores/demo/wiki/entities/oldmatch.md",
        "new": "cores/demo/wiki/entities/newmatch.md",
        "fuzzy": "cores/demo/wiki/entities/fuzzymatch.md",
    }
    for rel in files.values():
        vault.write_note(rel, dump_frontmatter({"title": rel, "type": "entity", "core": "demo"}) + "\n# note\n")
    (vault.root / "cores/demo/INDEX.md").write_text(
        "\n".join(
            [
                "# Core: Demo Project (demo)",
                "",
                "| path | title | type | tags | reviewed |",
                "|------|-------|------|------|----------|",
                f"| wiki/entities/fuzzymatch.md | UrbanSkyDive notes | entity | [] | false |",
                f"| wiki/entities/oldmatch.md | OpenSkyDive legacy | entity | [] | false |",
                f"| wiki/entities/newmatch.md | OpenSkyDive | entity | [] | false |",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    old_path = vault.root / files["old"]
    new_path = vault.root / files["new"]
    old_path.touch()
    new_path.touch()
    import os

    os.utime(old_path, (1000, 1000))
    os.utime(new_path, (2000, 2000))
    os.utime(vault.root / files["fuzzy"], (3000, 3000))

    candidates = vault.index._index_title_candidates("demo", ["openskydive"], limit=15, max_chars=1200)
    assert [item["path"] for item in candidates[:2]] == [files["new"], files["old"]]


def test_index_fallback_uses_matching_core_dir_when_active_core_has_no_hits(tmp_path):
    import os

    home, vault = _make_vault(tmp_path)
    vault.ensure_core("aden", name="Aden Project", root=str(tmp_path / "aden"))
    (vault.root / "cores/aden/INDEX.md").write_text(
        "\n".join(
            [
                "# Core: Aden Project (aden)",
                "",
                "| path | title | type | tags | reviewed |",
                "|------|-------|------|------|----------|",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    core_entities = vault.root / "_core/wiki/entities"
    core_entities.mkdir(parents=True, exist_ok=True)
    old_note = core_entities / "old-aden.md"
    new_note = core_entities / "new-aden.md"
    old_note.write_text("# old\n", encoding="utf-8")
    new_note.write_text("# new\n", encoding="utf-8")
    os.utime(old_note, (1_700_000_000, 1_700_000_000))
    os.utime(new_note, (1_700_000_100, 1_700_000_100))
    (vault.root / "_core/INDEX.md").write_text(
        "\n".join(
            [
                "# Core: _core",
                "",
                "| path | title | type | tags | reviewed |",
                "|------|-------|------|------|----------|",
                "| wiki/entities/old-aden.md | Aden old | entity | [] | false |",
                "| wiki/entities/new-aden.md | Aden new | entity | [] | false |",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    candidates = vault.index._index_title_candidates("aden", ["aden"], limit=15, max_chars=1200)
    assert [item["path"] for item in candidates[:2]] == [
        "_core/wiki/entities/new-aden.md",
        "_core/wiki/entities/old-aden.md",
    ]
    assert candidates[0]["title"] == "Aden new"
    assert (vault.root / candidates[0]["path"]).is_file()


def test_prefetch_default_timeout_is_10s_and_legacy_4_5_is_migrated(tmp_path):
    home, vault = _make_vault(tmp_path)
    assert librarian.DEFAULT_LIBRARIAN_CONFIG["prefetch_timeout_seconds"] == 10.0
    assert librarian.PREFETCH_TIMEOUT_SECONDS == 10.0
    assert librarian._prefetch_timeout_value({}) == 10.0
    assert librarian._prefetch_timeout_value({"prefetch_timeout_seconds": 4.5}) == 10.0
    assert librarian._prefetch_timeout_value({"prefetch_timeout_seconds": 120.0}) == 10.0
    assert librarian._prefetch_config(home)["timeout"] == 10.0

    captured = {}

    def aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        captured["timeout"] = kwargs.get("timeout")
        return '{"paths": []}'

    # Explicit atlas_librarian(...) passes timeout=None and must get the 10s default.
    result = service.atlas_librarian(
        NOISE, core="demo", session_context=CTX, hermes_home=home, vault=vault, aux_call=aux
    )
    assert result["ok"] is True and result["notes"] == []
    assert captured["timeout"] == 10.0


def test_rank_prompt_is_compact_and_caps_candidates_at_12(tmp_path):
    home, vault = _make_vault(tmp_path)
    candidates = [
        {
            "path": f"cores/demo/wiki/entities/very-long-candidate-name-{i:02d}.md",
            "title": "Long title " * 40,
            "snippet": "Long snippet " * 80,
            "score": 3.14159,
        }
        for i in range(15)
    ]
    captured = {}

    def aux(system_prompt: str, user_prompt: str, **kwargs) -> str:
        captured["system"], captured["user"] = system_prompt, user_prompt
        return '{"paths": ["cores/demo/wiki/entities/very-long-candidate-name-00.md"]}'

    notes, error = librarian._rank_librarian_candidates(
        "find candidate zero",
        {"title": "T" * 500, "previous_message": "P" * 5000, "current_message": "C" * 5000},
        candidates,
        aux_call=aux,
        timeout=1.0,
    )
    assert error is None and [n["path"] for n in notes] == [candidates[0]["path"]]
    lines = [line for line in captured["user"].splitlines() if line.startswith("- ")]
    assert len(lines) == librarian.PREFETCH_MAX_CANDIDATES == 12
    assert not any("candidate-name-12.md" in line for line in lines)
    assert len(captured["system"]) <= 260
    assert len(captured["user"]) <= 3100
    assert captured["user"].count("\n") <= 20
    # The compact contract stays explicit: only exact shortlist paths, empty on no match.
    assert '{"paths":[]}' in captured["system"]
    assert "never stretch unrelated topics" in captured["system"]


def test_compact_prompt_preserves_noise_rejection_and_relevant_path_validation(tmp_path):
    home, vault = _make_vault(tmp_path)

    def aux_for(payload: str):
        def _call(system_prompt: str, user_prompt: str, **kwargs) -> str:
            return payload
        return _call

    empty = service.atlas_librarian(
        NOISE, core="demo", session_context=CTX, hermes_home=home, vault=vault,
        aux_call=aux_for('{"paths": []}'),
    )
    assert empty["ok"] is True and empty["notes"] == [] and empty["count"] == 0

    invented = service.atlas_librarian(
        NOISE, core="demo", session_context=CTX, hermes_home=home, vault=vault,
        aux_call=aux_for('{"paths": ["cores/demo/wiki/entities/not-in-shortlist.md"]}'),
    )
    assert invented["ok"] is True and invented["notes"] == []

    good = service.atlas_librarian(
        NOISE, core="demo", session_context=CTX, hermes_home=home, vault=vault,
        aux_call=aux_for(json.dumps({"paths": [OPENSKYDIVE_PATH]})),
    )
    assert good["ok"] is True and good["count"] == 1
    assert good["notes"][0]["path"] == OPENSKYDIVE_PATH


def test_call_aux_model_passes_reasoning_disabled_temperature_and_compact_limit(monkeypatch):
    from types import SimpleNamespace

    import agent.auxiliary_client as aux_client

    captured = {}

    def fake_call_llm(**kwargs):
        captured.update(kwargs)
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content='{"paths": []}'))]
        )

    monkeypatch.setattr(aux_client, "call_llm", fake_call_llm)
    result = librarian.call_aux_model("system", "user", max_tokens=320, timeout=1.5)
    assert result == '{"paths": []}'
    assert captured["temperature"] == 0
    assert captured["max_tokens"] == 320
    assert captured["timeout"] == 1.5
    assert captured["reasoning_config"] == {"enabled": False}


def test_build_call_kwargs_disables_reasoning_on_custom_opencode_go_and_deepseek():
    from agent.auxiliary_client import _build_call_kwargs

    for provider, base_url in (
        ("custom", "https://client.subagent.bond/v1"),
        ("opencode-go", None),
        ("deepseek", None),
    ):
        kwargs = _build_call_kwargs(
            provider,
            "deepseek-v4.1-flash",
            [{"role": "user", "content": "hi"}],
            temperature=0,
            max_tokens=320,
            base_url=base_url,
            task="atlas_librarian",
            reasoning_config={"enabled": False},
        )
        assert kwargs["temperature"] == 0
        assert "reasoning_effort" not in kwargs
        assert kwargs["extra_body"] == {"thinking": {"type": "disabled"}}


def test_upsert_windows_title_backslash_is_idempotent(tmp_path):
    home, vault = _make_vault(tmp_path)
    title = r"D:\projects\test"
    first = service.atlas_upsert_note(
        core="demo",
        category="entities",
        slug="backslash-title",
        title=title,
        body="Body one.",
        hermes_home=home,
        vault=vault,
    )
    assert first["ok"] is True
    path = vault.root / first["path"]
    first_text = path.read_text(encoding="utf-8")
    assert f"title: {json.dumps(title, ensure_ascii=False)}" in first_text
    meta, _ = parse_frontmatter(first_text)
    assert meta["title"] == title

    second = service.atlas_upsert_note(
        core="demo",
        category="entities",
        slug="backslash-title",
        title=str(meta["title"]),
        body="Body two.",
        hermes_home=home,
        vault=vault,
    )
    assert second["ok"] is True
    second_text = path.read_text(encoding="utf-8")
    assert f"title: {json.dumps(title, ensure_ascii=False)}" in second_text
    second_meta, _ = parse_frontmatter(second_text)
    assert second_meta["title"] == title
