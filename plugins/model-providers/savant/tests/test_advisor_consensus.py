"""Консенсус с советником (advisor_consensus): 2 раунда, лимиты, ступени, трейс и бейдж."""

from __future__ import annotations

import copy
import importlib.util
import json
import os
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN_DIR = os.path.dirname(HERE)
HERMES_SRC = os.path.abspath(os.path.join(PLUGIN_DIR, "..", "..", ".."))

for path in (PLUGIN_DIR, HERMES_SRC):
    if path not in sys.path:
        sys.path.insert(0, path)

_spec = importlib.util.spec_from_file_location("savant_core", os.path.join(PLUGIN_DIR, "savant_core.py"))
assert _spec is not None and _spec.loader is not None
lc = importlib.util.module_from_spec(_spec)
sys.modules["savant_core"] = lc
_spec.loader.exec_module(lc)

_SAVANT_CORE_PATH = os.path.abspath(os.path.join(PLUGIN_DIR, "savant_core.py"))


def _fresh():
    current = os.path.abspath(getattr(lc, "__file__", "") or "")
    if os.path.normcase(current) != os.path.normcase(_SAVANT_CORE_PATH):
        reload_spec = importlib.util.spec_from_file_location("savant_core", _SAVANT_CORE_PATH)
        assert reload_spec is not None and reload_spec.loader is not None
        lc.__file__ = _SAVANT_CORE_PATH  # PLUGIN_DIR/read_protocol считаются от __file__
        reload_spec.loader.exec_module(lc)  # type: ignore[union-attr]
    return lc


class _Delta:
    def __init__(self, content: str) -> None:
        self.content = content


class _Choice:
    def __init__(self, content: str) -> None:
        self.delta = _Delta(content)


class _Chunk:
    def __init__(self, content: str) -> None:
        self.choices = [_Choice(content)]


class _FakeClient:
    """Клиент-заглушка: _forward отдаёт заранее заготовленные ответы советника."""

    def __init__(self, replies: list[str]) -> None:
        self.replies = list(replies)
        self.calls: list[dict] = []

    def _forward(self, kwargs: dict, cfg: dict, model: str, level: dict | None = None):
        self.calls.append({"kwargs": kwargs, "model": model})
        reply = self.replies.pop(0) if self.replies else ""
        return iter([_Chunk(reply)])


def _setup(core, tmp_path, replies: list[str], level_name: str = "plus", key: str = "turn-1"):
    cfg = copy.deepcopy(core.DEFAULT_CONFIG)
    cfg["consensus"] = {"enabled": True, "max_rounds": 2, "max_evidence_chars": 6000,
                        "max_tokens": 2000, "timeout": 40}
    cfg["trace_log"] = True
    cfg["trace_path"] = str(tmp_path / "savant_trace.jsonl")
    level = dict(cfg["levels"][level_name])
    client = _FakeClient(replies)
    reg = core._consensus_registry()
    reg["state"].clear()
    reg["active"].clear()
    reg["fallback"] = {"key": key, "client": client, "cfg": cfg, "level": level,
                       "level_name": level_name, "branch": "dev", "messages": []}
    return cfg, level, client


def test_round1_need_data_then_round2_compromise(tmp_path) -> None:
    core = _fresh()
    _cfg, _level, client = _setup(core, tmp_path, ["NEED_DATA\nнужен файл x.py:10-40", "COMPROMISE\nгибрид: оставить A и B"])

    first = core.handle_advisor_consensus({"claim": "A ломает B", "evidence": "log: ok", "question": "Кто прав?"})
    assert "VERDICT=NEED_DATA" in first
    core = _fresh()  # ядро могло подменить модуль после первого импорта провайдера
    second = core.handle_advisor_consensus({"claim": "A ломает B", "evidence": "x.py:10 def f(): ...",
                                            "question": "Кто прав?"})
    assert "VERDICT=COMPROMISE" in second

    events = core.consensus_trace("turn-1")
    assert [e["round"] for e in events] == [1, 2]
    assert [e["verdict"] for e in events] == ["NEED_DATA", "COMPROMISE"]
    assert all(isinstance(e["ms"], int) and e["status"] == "ok" for e in events)
    # История append-only: во 2-м раунде советник видит свой ответ 1-го раунда.
    second_messages = client.calls[1]["kwargs"]["messages"]
    assert any(m["role"] == "assistant" and "NEED_DATA" in m["content"] for m in second_messages)
    assert "FINAL round" in second_messages[-1]["content"]
    assert "NEED_DATA is forbidden" in second_messages[-1]["content"]


def test_round_limit_third_call_hits_no_api(tmp_path) -> None:
    core = _fresh()
    _cfg, _level, client = _setup(core, tmp_path, ["CONCEDE\nсогласен", "HOLD\nстою на своём"])
    core.handle_advisor_consensus({"claim": "c", "question": "q"})
    core = _fresh()
    core.handle_advisor_consensus({"claim": "c", "evidence": "new", "question": "q"})
    assert len(client.calls) == 2

    core = _fresh()
    third = core.handle_advisor_consensus({"claim": "c", "question": "q"})

    assert "round limit 2/2 reached" in third
    assert "tie-breaker" in third
    assert len(client.calls) == 2  # API не дёргался


def test_evidence_is_clipped(tmp_path) -> None:
    core = _fresh()
    _cfg, _level, client = _setup(core, tmp_path, ["CONCEDE\nок"])
    long_evidence = "x" * 7000

    core.handle_advisor_consensus({"claim": "c", "evidence": long_evidence, "question": "q"})
    assert client.calls, "советник не вызван"
    sent = client.calls[0]["kwargs"]["messages"][-1]["content"]
    assert "[обрезано: evidence > 6000 символов]" in sent
    assert "x" * 6001 not in sent  # больше 6000 символов evidence не уходит
    assert core.clip_evidence(long_evidence, 6000).startswith("x" * 6000)


def test_round2_need_data_coerced_to_hold(tmp_path) -> None:
    core = _fresh()
    _cfg, _level, _client = _setup(core, tmp_path, ["NEED_DATA\nдай лог", "NEED_DATA\nвсё ещё нужен лог"])
    core.handle_advisor_consensus({"claim": "c", "question": "q"})
    core = _fresh()

    second = core.handle_advisor_consensus({"claim": "c", "evidence": "лог", "question": "q"})

    assert "VERDICT=HOLD" in second
    assert "NEED_DATA запрещён в финальном раунде" in second
    assert core.consensus_trace("turn-1")[-1]["verdict"] == "HOLD"


@pytest.mark.parametrize("level_name", ["life", "easy", "base", "fast"])
def test_tool_gated_out_of_other_levels(level_name: str) -> None:
    core = _fresh()
    cfg = copy.deepcopy(core.DEFAULT_CONFIG)
    tool = {"type": "function", "function": {"name": core.ADVISOR_CONSENSUS_TOOL}}
    other = {"type": "function", "function": {"name": "read_file"}}

    gated = core._gate_consensus_tools([other, tool], cfg, level_name)

    assert gated == [other]
    reg = core._consensus_registry()
    reg["active"].clear()
    reg["fallback"] = {"key": "k", "client": _FakeClient([]), "cfg": cfg,
                       "level": dict(cfg["levels"][level_name]), "level_name": level_name}
    assert "доступен только на ступенях plus/ultra" in core.handle_advisor_consensus({"claim": "c", "question": "q"})


@pytest.mark.parametrize("level_name", ["plus", "ultra"])
def test_tool_present_on_plus_and_ultra(level_name: str) -> None:
    core = _fresh()
    cfg = copy.deepcopy(core.DEFAULT_CONFIG)
    other = {"type": "function", "function": {"name": "read_file"}}

    gated = core._gate_consensus_tools([other], cfg, level_name)

    assert [t["function"]["name"] for t in gated] == ["read_file", core.ADVISOR_CONSENSUS_TOOL]

    # Уже есть в списке — не дублируем.
    with_tool = [other, {"type": "function", "function": {"name": core.ADVISOR_CONSENSUS_TOOL}}]
    assert core._gate_consensus_tools(with_tool, cfg, level_name) is with_tool


def test_badge_and_trace_carry_consensus(tmp_path) -> None:
    core = _fresh()
    cfg, level, _client = _setup(core, tmp_path, ["NEED_DATA\nдай файл", "COMPROMISE\nгибрид"])
    core.handle_advisor_consensus({"claim": "c", "question": "q"})
    core = _fresh()
    core.handle_advisor_consensus({"claim": "c", "evidence": "e", "question": "q"})
    core = _fresh()

    badge = core.build_badge(
        {"level": "plus", "mode": "none", "mode_source": "jev", "source": "jev", "confidence": 0.9, "domain": "dev"},
        level, {"status": "ok", "ms": 900, "chars": 500},
        consensus=core.consensus_summary("turn-1"))
    assert "consensus: 2r(COMPROMISE)" in badge

    decision = {"level": "plus", "mode": "none", "source": "jev", "confidence": 0.9,
                "is_dev": True, "domain": "dev"}
    record = core._new_trace(decision, level, [{"role": "user", "content": "q"}], None, None)
    savant_client = core.SavantClient(config=cfg, client_kwargs={})
    savant_client._finish_trace(cfg, record, "turn-1", False)

    lines = (tmp_path / "savant_trace.jsonl").read_text(encoding="utf-8").strip().splitlines()
    written = json.loads(lines[-1])
    assert [e["verdict"] for e in written["consensus"]] == ["NEED_DATA", "COMPROMISE"]
    assert written["consensus"][0]["round"] == 1


def test_registration_adds_tool_to_telegram_and_api_server_bundles() -> None:
    """Telegram/api_server: default_toolset — hermes-telegram / hermes-api-server,
    а registry-тул лежит в hermes-cli; алиасы бандлов подмешивают его и туда."""
    core = _fresh()
    assert core.register_advisor_consensus_tool() is True

    from tools.toolsets import resolve_toolset
    for bundle in ("hermes-cli", "hermes-telegram", "hermes-api-server"):
        assert core.ADVISOR_CONSENSUS_TOOL in resolve_toolset(bundle), bundle


def test_provider_gate_hides_tool_from_other_providers() -> None:
    core = _fresh()
    assert core.register_advisor_consensus_tool() is True

    from types import SimpleNamespace
    from tools.registry import provider_gate_drops
    from tools.toolsets import agent_tool_drops

    assert core.ADVISOR_CONSENSUS_TOOL not in provider_gate_drops("savant")
    assert core.ADVISOR_CONSENSUS_TOOL in provider_gate_drops("opencode-go")

    savant_agent = SimpleNamespace(provider="savant", platform="telegram", side_agent=False)
    other_agent = SimpleNamespace(provider="opencode-go", platform="telegram", side_agent=False)
    assert core.ADVISOR_CONSENSUS_TOOL not in agent_tool_drops(savant_agent)
    assert core.ADVISOR_CONSENSUS_TOOL in agent_tool_drops(other_agent)


def test_active_turn_isolated_per_session(tmp_path) -> None:
    """Два параллельных чата в одном процессе не перезаписывают контекст хода."""
    core = _fresh()
    cfg, level, _client = _setup(core, tmp_path, [])
    reg = core._consensus_registry()
    reg["state"].clear()
    reg["active"].clear()
    reg["fallback"] = {}
    client_a = _FakeClient(["CONCEDE\nок"])
    client_b = _FakeClient(["HOLD\nстою на своём"])

    reg["pending"].session_id = "sess-A"
    core._remember_active_turn({"key": "turn-A", "client": client_a, "cfg": cfg, "level": level,
                                "level_name": "plus", "branch": "dev", "messages": []})
    assert getattr(reg["pending"], "session_id", "") == ""
    reg["pending"].session_id = "sess-B"
    core._remember_active_turn({"key": "turn-B", "client": client_b, "cfg": cfg, "level": level,
                                "level_name": "plus", "branch": "dev", "messages": []})

    out_a = core.handle_advisor_consensus({"claim": "c", "question": "q"}, session_id="sess-A")
    out_b = core.handle_advisor_consensus({"claim": "c", "question": "q"}, session_id="sess-B")

    assert "VERDICT=CONCEDE" in out_a
    assert "VERDICT=HOLD" in out_b
    assert len(client_a.calls) == 1 and len(client_b.calls) == 1
    assert core.consensus_summary("turn-A")["rounds"] == 1
    assert core.consensus_summary("turn-B")["rounds"] == 1
    # Без session_id (ядро не передало) — fallback на последний ход процесса.
    core.handle_advisor_consensus({"claim": "c", "question": "q"})
    assert len(client_b.calls) == 2 and len(client_a.calls) == 1
