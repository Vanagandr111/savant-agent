"""pytest-тесты детектора дегенерации quasar-v0.2 и авто-fallback.

Запуск:
    python -m pytest plugins/model-providers/savant/tests/test_degenerate_guard.py -q

Примеры мусора взяты из реальных срывов 25.12 (13:31, 13:44, 14:54, 15:02,
15:20, 17:01) — reasoning_content и content из state.db.
"""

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
lc = importlib.util.module_from_spec(_spec)
sys.modules["savant_core"] = lc
_spec.loader.exec_module(lc)

_SAVANT_CORE_PATH = os.path.abspath(os.path.join(PLUGIN_DIR, "savant_core.py"))


def _fresh():
    """Гарантировать, что тестируемый savant_core — локальный, а не runtime-копия.

    Загрузчик provider-плагинов Hermes перезагружает модуль `savant_core` из
    ~/.hermes/runtime/... (старая копия без наших правок). Перед каждым тестом
    перечитываем локальный файл в тот же объект модуля.
    """
    current = os.path.abspath(getattr(lc, "__file__", "") or "")
    if os.path.normcase(current) != os.path.normcase(_SAVANT_CORE_PATH):
        reload_spec = importlib.util.spec_from_file_location("savant_core", _SAVANT_CORE_PATH)
        reload_spec.loader.exec_module(lc)  # type: ignore[union-attr]
    return lc


# ───────────────────────── реальные примеры мусора из логов 25.12 ─────────────

GARBAGE_REASONING = [
    # 15:02 — пунктуационная каша + вмурованное thinking0
    ":66**</.png/index:1thinking0 !==#####</;\\n;\\n**...\",Update8::3...\",\\n:2:.update0::::::"
    " с сервер38**л updates ** сервер об',\\nов**0**-- ******** ===**</ cant:3::;</.js: =**::>e:::"
    " ===</</ ===.js===:>> ( ===** === ===:=new>>>>>     :",
    # 15:20 — наклонная черта с двойным двоеточием
    "-. -.\n\n::\n:\n\n:: (5:\n\n:\n,200,",
    # 15:20 — reasoning «каша» из тире и слэшей
    ",/ by-\n\n — → —, - —. —: k.,:::",
    # 15:02 — сырые хвосты tool-разметки
    "1061...\n\n.0.\n\n0.\n\n<thinking>...}",
]

GARBAGE_CONTENT = [
    "— —.\n\n —;。, to: —\n\n with: (..#### — —.+ ( —: (—.\n\n —:\n:. ( -: - -",
    ". -.\n\n::\n:\n:\n\n",
]

GARBAGE_FROM_TASK = [
    ".:: the0 with ( ... <thinking>",
    ":66**</.png/index:1thinking0 !==#####",
    "415thinkingNow12thinkingthinking...panel</parameter></invoke>",
    "--ph--thinking1",
]

NORMAL_OUTPUT = [
    'def build(args):\n    return {"schemaVersion": 1}',
    "--- a/foo.py\n+++ b/foo.py\n@@ -1 +1 @@\n-x=1\n+x=2",
    '<root><item id="1"><name>Example</name></item></root>',
    "import os\nfor i in range(10):\n    print(i, os.sep)\n",
    "pytest -q tests/ 2>&1 | tail -5",
    '{"version":"1.0.68","shellVersion":"electron-44.10.2"}',
    "Ответ: ошибка в reconcileFeedAvailability — поле error пришло из пробы, а не из фида.",
    "The model is rethinking the approach; thinking_tokens counter went up.",
]


# ───────────────────────────── детектор ─────────────────────────────


@pytest.mark.parametrize("sample", GARBAGE_REASONING)
def test_garbage_reasoning_is_detected(sample: str) -> None:
    assert lc.degenerate_reason("", sample) is not None


@pytest.mark.parametrize("sample", GARBAGE_CONTENT)
def test_garbage_content_is_detected(sample: str) -> None:
    assert lc.degenerate_reason(sample) is not None


@pytest.mark.parametrize("sample", GARBAGE_FROM_TASK)
def test_garbage_examples_from_task_are_detected(sample: str) -> None:
    assert lc.degenerate_reason(sample) is not None


@pytest.mark.parametrize("sample", NORMAL_OUTPUT)
def test_normal_code_diff_xml_python_do_not_false_positive(sample: str) -> None:
    assert lc.degenerate_reason(sample) is None


def test_empty_final_content_only_counts_at_stream_end() -> None:
    reasoning = "думал, но не ответил"
    # промежуточный tool-ход с пустым content — не деградация
    assert lc.degenerate_reason("", reasoning, final=False) is None
    assert lc.degenerate_reason("", reasoning, final=True) == "empty"


def test_tag_leak_has_priority() -> None:
    assert lc.degenerate_reason("x", "хвост </parameter></invoke>") == "tags"
    assert lc.degenerate_reason("...", "... panel</parameter></invoke>") == "tags"


def test_thinking_spam_3plus_is_detected() -> None:
    assert lc.degenerate_reason("думаю  thinking  thinking  thinking ...") == "think"


# ──────────────────────── авто-fallback на резервной модели ────────────────────────


class _Delta:
    def __init__(self, content=None, reasoning=None, tool_calls=None):
        self.content = content
        self.reasoning_content = reasoning
        self.tool_calls = tool_calls


class _Choice:
    def __init__(self, delta):
        self.delta = delta
        self.finish_reason = "stop"


class _Chunk:
    def __init__(self, content=None, reasoning=None, tool_calls=None):
        self.choices = [_Choice(_Delta(content, reasoning, tool_calls))]


def test_stream_degenerate_falls_back_to_reserve_model(tmp_path) -> None:
    core = _fresh()
    cfg = copy.deepcopy(core.load_config())
    cfg["trace_log"] = True
    cfg["trace_path"] = str(tmp_path / "trace.jsonl")
    cfg["debug_badge"] = False
    cfg["router"]["endpoint"] = ""  # не ходить в systemone в тесте
    cfg["router"]["protocol"] = ""
    cfg["levels"]["plus"]["reference"] = None  # советник ходит через тот же _forward

    calls: list[str] = []

    def fake_forward(kwargs, config, model, level):
        calls.append(model)
        if len(calls) == 1:
            # первый ответ — мусорный стрим: reasoning-каша, content пуст
            return iter([
                _Chunk(reasoning=":66**</.png/index:1thinking0 !==#####</;"),
                _Chunk(reasoning="\n;... кант:3::;</.js: ===**"),
            ])
        # резервная модель отвечает нормально
        return iter([
            _Chunk(content="Готово: "),
            _Chunk(content="исправлено, тесты зелёные."),
        ])

    client = lc.SavantClient(config=cfg, client_kwargs={})
    client._forward = fake_forward
    out = list(client.create({
        "model": lc.MAIN_ID,
        "messages": [{"role": "user", "content": "#quasar:plus проверка дегенерации"}],
        "stream": True,
    }))

    text = "".join(c.choices[0].delta.content or "" for c in out)
    assert "исправлено, тесты зелёные" in text
    # мусор наружу не ушёл
    assert "thinking0" not in text
    # резервная модель — та, что в конфиге
    assert calls == ["quasar-main", "quasar-subagent"]

    trace_files = list(tmp_path.glob("trace.jsonl"))
    assert trace_files, "трейс должен быть записан"
    rec = json.loads(trace_files[0].read_text(encoding="utf-8").splitlines()[-1])
    deg = (rec.get("main") or {}).get("degenerate") or {}
    assert deg.get("reason") in {"think", "punct", "tags"}
    assert deg.get("fallback") == "quasar-subagent"


class _RespMsg:
    def __init__(self, content=None, tool_calls=None):
        self.content = content
        self.tool_calls = tool_calls
        self.reasoning_content = ""


class _Resp:
    def __init__(self, content=None, tool_calls=None):
        self.choices = [type("C", (), {"message": _RespMsg(content, tool_calls)})()]
        self.usage = None


def test_non_stream_degenerate_also_falls_back(tmp_path) -> None:
    core = _fresh()
    cfg = copy.deepcopy(core.load_config())
    cfg["trace_log"] = False
    cfg["debug_badge"] = False
    cfg["router"]["endpoint"] = ""
    cfg["router"]["protocol"] = ""
    cfg["levels"]["plus"]["reference"] = None

    calls: list[str] = []

    def fake_forward(kwargs, config, model, level):
        calls.append(model)
        if len(calls) == 1:
            return _Resp(content="— —.\n\n —;。, to: —\n\n with: (..####")
        return _Resp(content="Нормальный ответ после ретрая.")

    client = lc.SavantClient(config=cfg, client_kwargs={})
    client._forward = fake_forward
    resp = client.create({
        "model": lc.MAIN_ID,
        "messages": [{"role": "user", "content": "#quasar:plus проверка"}],
        "stream": False,
    })

    assert "Нормальный ответ" in (resp.choices[0].message.content or "")
    assert calls == ["quasar-main", "quasar-subagent"]


def test_tool_call_turn_is_not_treated_as_degenerate(tmp_path) -> None:
    core = _fresh()
    cfg = copy.deepcopy(core.load_config())
    cfg["trace_log"] = False
    cfg["debug_badge"] = False
    cfg["router"]["endpoint"] = ""
    cfg["router"]["protocol"] = ""
    cfg["levels"]["plus"]["reference"] = None

    def fake_forward(kwargs, config, model, level):
        return iter([_Chunk(content=None, tool_calls=[object()])])

    client = lc.SavantClient(config=cfg, client_kwargs={})
    client._forward = fake_forward
    out = list(client.create({
        "model": lc.MAIN_ID,
        "messages": [{"role": "user", "content": "#quasar:plus вызов тула"}],
        "stream": True,
    }))
    assert out and out[0].choices[0].delta.tool_calls


# ───────────── счётная петля повторения (repetition_loop) ─────────────


def _java_loop(count: int) -> str:
    """Реальная петля 25.12: один и тот же фрагмент с растущим номером."""
    parts = []
    for number in range(66, 66 + count):
        parts.append(
            f"I'll also check the GunItemModelPartRendererFactoryImpl${number}.java "
            f"and verify the renderer call path."
        )
    return "\n".join(parts)


def test_repetition_loop_numbered_java_is_detected() -> None:
    core = _fresh()
    assert core.repetition_loop(_java_loop(5)) is True
    # три повтора — ещё не петля
    assert core.repetition_loop(_java_loop(3)) is False


def test_repetition_loop_counts_numbers_as_same_fragment() -> None:
    core = _fresh()
    text = _java_loop(4)
    # числа разные, поэтому «строгое» сравнение строк не нашло бы петлю
    assert len(set(text.splitlines())) == 4
    assert core.repetition_loop(text) is True


def test_repetition_loop_detected_in_content_only() -> None:
    core = _fresh()
    assert core.degenerate_reason(_java_loop(5)) == "repetition_loop"


def test_repetition_loop_no_false_positive_on_code_table_logs() -> None:
    core = _fresh()
    legit = [
        # код
        "def build(args):\n    return {'schemaVersion': 1}\n",
        # таблица markdown
        "| u | mode |\n| --- | --- |\n| a | rw |\n| b | ro |\n| c | rw |\n| d | ro |\n",
        # лог с разными строками
        "2026-12-25 10:00:01 INFO start\n2026-12-25 10:00:02 INFO step 1 ok\n"
        "2026-12-25 10:00:03 WARN retry\n2026-12-25 10:00:04 INFO done\n",
        # короткие повторяющиеся строки (не петля)
        "ok\n" * 40,
        "| item | ok |\n" * 6,
    ]
    for sample in legit:
        assert core.repetition_loop(sample) is False, sample[:60]
        assert core.degenerate_reason(sample) is None, sample[:60]
    # «---» x40 — не петля (хотя как пунктуационная каша помечается punct)
    assert core.repetition_loop("---\n" * 40) is False


# ───────────── контроль середины стрима (после отпускания головы) ─────────────


def _cfg_for_client(tmp_path=None) -> dict:
    core = _fresh()
    cfg = copy.deepcopy(core.load_config())
    cfg["trace_log"] = bool(tmp_path)
    if tmp_path is not None:
        cfg["trace_path"] = str(tmp_path / "trace.jsonl")
    cfg["debug_badge"] = False
    cfg["router"]["endpoint"] = ""
    cfg["router"]["protocol"] = ""
    cfg["levels"]["plus"]["reference"] = None
    return cfg


def test_stream_repetition_loop_is_cut_mid_stream(tmp_path) -> None:
    core = _fresh()
    cfg = _cfg_for_client(tmp_path)

    def fake_forward(kwargs, config, model, level):
        return iter([_Chunk(content=line + "\n") for line in _java_loop(8).splitlines()])

    client = core.SavantClient(config=cfg, client_kwargs={})
    client._forward = fake_forward
    out = list(client.create({
        "model": core.MAIN_ID,
        "messages": [{"role": "user", "content": "#quasar:plus проверка петли"}],
        "stream": True,
    }))
    text = "".join(c.choices[0].delta.content or "" for c in out)
    # голова ушла, дальше петля отрезана
    assert "GunItemModelPartRendererFactoryImpl$66.java" in text
    assert "$77.java" not in text
    assert len(text.splitlines()) < 8

    rec = json.loads((tmp_path / "trace.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    deg = (rec.get("main") or {}).get("degenerate") or {}
    assert deg.get("reason") == "repetition_loop"
    assert deg.get("mid_stream") is True


def test_stream_mid_stream_tag_burst_is_cut(tmp_path) -> None:
    core = _fresh()
    cfg = _cfg_for_client(tmp_path)

    def fake_forward(kwargs, config, model, level):
        return iter([
            _Chunk(content="def solve(x):\n    return x + 1\n"),
            _Chunk(content="\n</parameter> thinking thinking"),
        ])

    client = core.SavantClient(config=cfg, client_kwargs={})
    client._forward = fake_forward
    out = list(client.create({
        "model": core.MAIN_ID,
        "messages": [{"role": "user", "content": "#quasar:plus проверка середины"}],
        "stream": True,
    }))
    text = "".join(c.choices[0].delta.content or "" for c in out)
    assert "def solve(x)" in text
    assert "</parameter>" not in text
    assert "thinking thinking" not in text

    rec = json.loads((tmp_path / "trace.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    deg = (rec.get("main") or {}).get("degenerate") or {}
    assert deg.get("mid_stream") is True
    assert deg.get("reason") in {"tags", "think"}


def test_stream_legit_code_and_table_not_cut(tmp_path) -> None:
    core = _fresh()
    cfg = _cfg_for_client(tmp_path)
    legit = "\n".join(
        [
            "| field | value |",
            "| --- | --- |",
            "| a | 1 |",
            "| b | 2 |",
            "```python",
            "def sum_all(items):",
            "    return sum(items)",
            "```",
        ]
        + ["ok"] * 6
    )

    def fake_forward(kwargs, config, model, level):
        return iter([_Chunk(content=part) for part in legit.split("\n")])

    client = core.SavantClient(config=cfg, client_kwargs={})
    client._forward = fake_forward
    out = list(client.create({
        "model": core.MAIN_ID,
        "messages": [{"role": "user", "content": "#quasar:plus проверка нормы"}],
        "stream": True,
    }))
    text = "".join(c.choices[0].delta.content or "" for c in out)
    assert "def sum_all(items)" in text
    assert text.count("ok") >= 5


def test_strip_badges_drops_mid_stream_broken_turn() -> None:
    core = _fresh()
    messages = [
        {"role": "user", "content": "задача"},
        {"role": "assistant",
         "content": "def solve(x):\n    return x + 1\n</parameter> thinking thinking"},
        {"role": "user", "content": "дальше"},
    ]
    kept = core.strip_badges(messages)
    assert [m.get("role") for m in kept].count("assistant") == 0
    assert "</parameter>" not in json.dumps(kept, ensure_ascii=False)
