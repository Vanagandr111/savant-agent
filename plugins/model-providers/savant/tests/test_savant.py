"""Смоук-тест Savant без сети: python tests/test_savant.py"""

from __future__ import annotations

import copy
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN_DIR = os.path.dirname(HERE)
HERMES_SRC = os.path.abspath(os.path.join(PLUGIN_DIR, "..", "..", ".."))

for path in (PLUGIN_DIR, HERMES_SRC):
    if path not in sys.path:
        sys.path.insert(0, path)

import importlib.util

# Editable Hermes installs can expose a cached `savant_core` via a meta-path
# finder that wins over sys.path; load this copy explicitly for the smoke test.
_spec = importlib.util.spec_from_file_location("savant_core", os.path.join(PLUGIN_DIR, "savant_core.py"))
lc = importlib.util.module_from_spec(_spec)
sys.modules["savant_core"] = lc
_spec.loader.exec_module(lc)

FAILURES: list[str] = []


def _user_text(messages) -> str:
    """Текст последнего user-сообщения: system-блок теперь занимает индекс 0."""
    for message in reversed(messages or []):
        if isinstance(message, dict) and message.get("role") == "user":
            return str(message.get("content") or "")
    return ""


class _AdvChunk:
    """Чанк openai-стрима с текстом (советник теперь стримит)."""

    def __init__(self, text: str) -> None:
        self.choices = [type("C", (), {"delta": type("D", (), {"content": text})()})()]


class _AdvUsageChunk:
    """Финальный чанк стрима с usage (без choices)."""

    choices: list = []

    def __init__(self, usage: dict) -> None:
        self.usage = usage


def _adv_stream(text: str, usage: dict | None = None) -> object:
    """Советник-стрим из текста: один content-чанк, опционально usage-чанк."""
    chunks = []
    if text:
        chunks.append(_AdvChunk(text))
    if usage:
        chunks.append(_AdvUsageChunk(usage))
    return iter(chunks)


def ok(name: str, condition: bool, extra: object = "") -> None:
    if condition:
        print(f"  PASS  {name}")
    else:
        print(f"  FAIL  {name} :: {extra}")
        FAILURES.append(name)


def main() -> int:
    print("== конфигурация")
    disk_cfg = lc.load_config()
    # Рабочая копия для тестов: боевой трейс не сорим (иначе фейковые вызовы
    # попадают в logs/savant_trace.jsonl и портят замеры бенчмарка).
    cfg = copy.deepcopy(disk_cfg)
    cfg["trace_log"] = False
    cfg["trace_path"] = os.path.join(tempfile.gettempdir(), "savant_trace_tests_silent.jsonl")
    ok("шесть уровней", set(cfg["levels"]) == {"life", "easy", "base", "fast", "plus", "ultra"},
       cfg["levels"].keys())
    ok("life: quasar-subagent с high reasoning",
       cfg["levels"]["life"]["model"] == "quasar-subagent"
       and cfg["levels"]["life"].get("effort") == "high", cfg["levels"]["life"])
    ok("life: reasoning_effort нормализован в effort",
       "reasoning_effort" not in cfg["levels"]["life"], cfg["levels"]["life"])
    ok("life без советника", "reference" not in cfg["levels"]["life"], cfg["levels"]["life"])
    ok("easy: quasar-main", cfg["levels"]["easy"]["model"] == "quasar-main", cfg["levels"]["easy"])
    ok("base: quasar-main + советник quasar-subagent low",
       cfg["levels"]["base"]["model"] == "quasar-main"
       and cfg["levels"]["base"].get("reference") == "quasar-subagent"
       and cfg["levels"]["base"].get("reference_effort") == "low", cfg["levels"]["base"])
    ok("fast: quasar-subagent", cfg["levels"]["fast"]["model"] == "quasar-subagent", cfg["levels"]["fast"])
    ok("plus: quasar-main + советник quasar-subagent low",
       cfg["levels"]["plus"]["model"] == "quasar-main"
       and cfg["levels"]["plus"].get("reference") == "quasar-subagent"
       and cfg["levels"]["plus"].get("reference_effort") == "low", cfg["levels"]["plus"])
    ok("ultra: quasar-main + советник high + effort max",
       cfg["levels"]["ultra"]["model"] == "quasar-main"
       and cfg["levels"]["ultra"].get("reference") == "quasar-subagent"
       and cfg["levels"]["ultra"].get("reference_effort") == "high"
       and cfg["levels"]["ultra"].get("effort") == "max", cfg["levels"]["ultra"])
    ok("роутер Savant: quasar-zero", cfg["router"]["model"] == "quasar-zero", cfg["router"])
    ok("роутер: systemone-протокол", cfg["router"].get("protocol") == "systemone", cfg["router"])
    ok("роутер: portal System One endpoint",
       str(cfg["router"].get("endpoint", "")).endswith("/v1/systemone"), cfg["router"])
    ok("провайдер", cfg["provider"] == "custom", cfg["provider"])

    print("== id уровней")
    ok("tier_id", lc.tier_id("base") == "quasar-base")
    ok("tier_name", lc.tier_name("quasar-base") == "base")
    ok("чужая модель не уровень", lc.tier_name("pulsar-v0.2") == "")
    ok("список id", lc.level_ids(cfg) == ["quasar-life", "quasar-easy", "quasar-base",
                                           "quasar-fast", "quasar-plus", "quasar-ultra"],
       lc.level_ids(cfg))

    print("== триггеры: правила ловят только команды")
    ok("/lplan → режим plan", lc.trigger_mode("/lplan сделай план по модулю") == "plan")
    ok("/plan тоже триггер", lc.trigger_mode("   /plan") == "plan")
    ok("/grill-me → режим grill", lc.trigger_mode("/grill-me разбери идею") == "grill")
    ok("/grillme → grill", lc.trigger_mode("/grillme x") == "grill")
    light_text = "Привет! Что такое быстрый протокол? Объясни коротко"
    ok("лёгкое сообщение — триггера нет", lc.trigger_mode(light_text) is None, lc.trigger_mode(light_text))
    heavy_text = "Спроектируй архитектуру плагина для интеграции, перепиши систему с нуля и базу данных"
    ok("тяжёлое сообщение — триггера нет", lc.trigger_mode(heavy_text) is None, lc.trigger_mode(heavy_text))
    ok("слово plan внутри не триггер", lc.trigger_mode("сделай plan-файл") is None)
    ok("принудительный уровень", lc._forced_level("#quasar:ultra сделай то-то") == ("ultra", "none"))
    ok("без протокола — нет", lc._forced_level("сделай то-то") is None)
    # Префикс отправителя в Telegram: "[:)] #quasar:fast ..." — триггер обязан сработать после него.
    ok("[:)] #quasar:fast → forced fast",
       lc._forced_level("[:)] #quasar:fast диагностика") == ("fast", "none"),
       lc._forced_level("[:)] #quasar:fast диагностика"))
    ok("два префикса подряд → forced",
       lc._forced_level("[Имя] [10:22] #quasar:base x") == ("base", "none"),
       lc._forced_level("[Имя] [10:22] #quasar:base x"))
    ok("[:)] /lplan → режим plan", lc.trigger_mode("[:)] /lplan сделай план") == "plan")
    ok("[:)] /grill-me → режим grill", lc.trigger_mode("[:)] /grill-me разбери идею") == "grill")
    ok("префикс без команды — не forced", lc._forced_level("[:)] просто сообщение") is None)
    ok("route_decision: [:)] #quasar:fast → source=forced",
       lc.route_decision([{"role": "user", "content": "[:)] #quasar:fast диагностика"}], cfg)
       .get("source") == "forced",
       lc.route_decision([{"role": "user", "content": "[:)] #quasar:fast диагностика"}], cfg))

    print("== роутинг: обычные запросы решает System One-роутер, не правила")
    router_calls = {"n": 0}

    def fake_systemone(messages, config, client_kwargs=None, meta=None):
        router_calls["n"] += 1
        return ("fast", "none")

    real_systemone = lc.systemone_route
    lc.systemone_route = fake_systemone
    try:
        lc.route([{"role": "user", "content": light_text}], cfg)
        ok("лёгкое сообщение идёт в роутер", router_calls["n"] == 1, router_calls)
        lc.route([{"role": "user", "content": heavy_text}], cfg)
        ok("тяжёлое сообщение идёт в роутер", router_calls["n"] == 2, router_calls)
        got = lc.route([{"role": "user", "content": "/lplan сделай план"}], cfg)
        ok("команда задаёт режим поверх роутера", got == ("fast", "plan"), got)
        got = lc.route([{"role": "user", "content": "/grill-me разбери"}], cfg)
        ok("grill-me задаёт режим поверх роутера", got == ("fast", "grill"), got)
        got = lc.route([{"role": "user", "content": "#quasar:ultra только отладка"}], cfg)
        ok("префикс задаёт уровень без роутера", got == ("ultra", "none"), got)
        ok("роутер не звался для префикса", router_calls["n"] == 4, router_calls)
    finally:
        lc.systemone_route = real_systemone

    print("== ключ хода")
    msgs = [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": "задача"},
        {"role": "assistant", "content": None, "tool_calls": [{"id": "1", "function": {"name": "t", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "1", "content": "ok"},
    ]
    first = lc.turn_key(msgs[:2])
    round2 = lc.turn_key(msgs)
    ok("tool-раунды того же хода — тот же ключ", first == round2, (first, round2))
    other = lc.turn_key(msgs[:1] + [{"role": "user", "content": "другая задача"}])
    ok("другая задача — другой ключ", first != other, (first, other))

    print("== инъекция директив")
    base_messages = [{"role": "user", "content": "сделай лёгкую задачу"}]
    once = lc._inject(base_messages, "[quasar:plan]", "ПРАВИЛО ПЛАНА")
    twice = lc._inject(once, "[quasar:plan]", "ПРАВИЛО ПЛАНА")
    ok("инъекция добавилась", "[quasar:plan]" in once[0]["content"], once)
    ok("повтор не дублирует", twice[0]["content"].count("[quasar:plan]") == 1, twice)
    ok("оригинал не тронут", "[quasar:plan]" not in base_messages[0]["content"], base_messages)
    block_content = [{"role": "user", "content": [{"type": "text", "text": "привет"}]}]
    block_out = lc._inject(block_content, "[quasar:grill]", "ПРАВИЛО ГРИЛЛ")
    ok("блок-контент тоже работает", len(block_out[0]["content"]) == 2, block_out)
    ok("нет user — без изменений", lc._inject([{"role": "assistant", "content": "x"}], "[quasar:plan]", "y") ==
       [{"role": "assistant", "content": "x"}])

    print("== ветки промптов dev/general")
    ok("is_dev >= 0.5 → dev", lc.planning_branch(0.9, cfg) == "dev", lc.planning_branch(0.9, cfg))
    ok("is_dev < 0.5 → general", lc.planning_branch(0.2, cfg) == "general",
       lc.planning_branch(0.2, cfg))
    ok("порог тот же, что у life: 0.5 → dev", lc.planning_branch(0.5, cfg) == "dev",
       lc.planning_branch(0.5, cfg))
    ok("is_dev неизвестен → default dev",
       lc.planning_branch(None, cfg) == "dev" and lc.planning_branch("мусор", cfg) == "dev")
    ok("default_branch настраивается",
       lc.planning_branch(None, {"planning": {"default_branch": "general"}}) == "general")
    ok("адреса веток в yaml",
       cfg["planning"]["branches"] == {"dev": "planning/dev", "general": "planning/general"},
       cfg["planning"]["branches"])
    ok("advisor_read общий в корне, не в ветке",
       cfg["planning"]["advisor_read"] == "planning/advisor_read.md")

    dev_full = lc.advisor_prompt_path(cfg, cfg["levels"]["plus"], "dev")
    gen_full = lc.advisor_prompt_path(cfg, cfg["levels"]["plus"], "general")
    dev_short = lc.advisor_prompt_path(cfg, cfg["levels"]["base"], "dev")
    ok("plus/dev → planning/dev/advisor_full.md",
       dev_full == "planning/dev/advisor_full.md"
       and os.path.isfile(os.path.join(PLUGIN_DIR, dev_full)), dev_full)
    ok("plus/general → planning/general/advisor_full.md",
       gen_full == "planning/general/advisor_full.md"
       and os.path.isfile(os.path.join(PLUGIN_DIR, gen_full)), gen_full)
    ok("base/dev → advisor_short.md в ветке",
       dev_short == "planning/dev/advisor_short.md", dev_short)
    ok("файла нет в ветке → фолбэк, не крэш",
       lc.advisor_prompt_path(cfg, {"advisor_prompt": "nope.md"}, "dev") == "nope.md")
    dev_text = lc.read_protocol(dev_full)
    gen_text = lc.read_protocol(gen_full)
    ok("dev-текст: вердикт и кодовые линзы",
       "VERDICT" in dev_text and "test traps" in dev_text and "DELEGATION" in dev_text,
       len(dev_text))
    ok("general-текст: вердикт и универсальные линзы",
       "VERDICT" in gen_text and "premises & boundaries" in gen_text
       and "verification traps" in gen_text and "2-3 counterexamples" in gen_text,
       len(gen_text))
    ok("обе ветки держат потолок 400-650 words",
       "400-650 words" in dev_text and "400-650 words" in gen_text,
       (dev_text.count("400-650"), gen_text.count("400-650")))
    ok("адвайзер обеих веток про факты, не выдумывать",
       "never invent" in dev_text and "never invent" in gen_text)
    ok("строка DELEGATION ровно один раз в каждой ветке",
       dev_text.count("DELEGATION:") == 1 and gen_text.count("DELEGATION:") == 1,
       (dev_text.count("DELEGATION:"), gen_text.count("DELEGATION:")))
    ok("мини-копий протоколов больше нет",
       not os.path.exists(os.path.join(PLUGIN_DIR, "planning", "plan.md"))
       and not os.path.exists(os.path.join(PLUGIN_DIR, "planning", "grill.md")))

    print("== директивы режимов: оригинальные скиллы вместо копий")
    ok("mode_skills лежит в корне yaml, не в planning",
       cfg.get("mode_skills") == {"plan": "plan", "grill": "grill-me"}, cfg.get("mode_skills"))
    ok("старого planning.skills больше нет", "skills" not in (cfg.get("planning") or {}),
       cfg.get("planning"))
    ok("имена скиллов из yaml, не хардкод",
       lc.skill_name(cfg, "plan") == "plan" and lc.skill_name(cfg, "grill") == "grill-me")
    ok("скилл plan установлен в профиль", lc._skill_available("plan"))
    ok("скилл grill-me установлен в профиль", lc._skill_available("grill-me"))
    ok("чужого имени нет в профиле", not lc._skill_available("no-such-skill-anywhere"))
    tools = [{"type": "function", "function": {"name": "skill_view", "parameters": {}}}]
    fresh = [{"role": "user", "content": "/lplan сделай план"}]
    directive = lc.mode_directive(cfg, "plan", fresh, tools)
    ok("директива строго формата ТЗ",
       directive.startswith('[quasar:mode=plan] First call skill_view(name="plan")')
       and directive.endswith("Do not write code or answer before loading it."), directive)
    ok("маркер режима нового формата",
       lc.mode_marker("plan") == "[quasar:mode=plan]"
       and lc.mode_marker("grill") == "[quasar:mode=grill]", lc.mode_marker("plan"))
    ok("без тула skill_view директивы нет", lc.mode_directive(cfg, "plan", fresh, None) == "")
    ok("с чужим тулом директивы нет",
       lc.mode_directive(cfg, "plan", fresh,
                         [{"type": "function", "function": {"name": "terminal"}}]) == "")
    injected = lc._inject(list(fresh), lc.mode_marker("plan"), directive)
    ok("после инжекта повторная директива не нужна",
       lc.mode_directive(cfg, "plan", injected, tools) == "",
       lc.mode_directive(cfg, "plan", injected, tools))
    ok("маркер один раз в сообщении",
       _user_text(injected).count("[quasar:mode=plan]") == 1, _user_text(injected))
    loaded = [{"role": "user", "content": "задача"},
              {"role": "assistant", "content": None,
               "tool_calls": [{"id": "c1", "function": {
                   "name": "skill_view", "arguments": '{"name": "plan"}'}}]},
              {"role": "tool", "tool_call_id": "c1", "content": "# plan SKILL.md"}]
    ok("после skill_view директива не дублируется",
       lc.mode_directive(cfg, "plan", loaded, tools) == "")
    # Ломающий негатив: чужой skill_view не считается загрузкой нашего скилла
    foreign = [{"role": "user", "content": "задача"},
               {"role": "assistant", "content": None,
                "tool_calls": [{"id": "c2", "function": {
                    "name": "skill_view", "arguments": {"name": "skills_list"}}}]}]
    ok("чужой skill_view не считается загрузкой нашего скилла",
       bool(lc.mode_directive(cfg, "grill", foreign, tools)),
       lc.mode_directive(cfg, "grill", foreign, tools))
    ok("другой скилл при этом не блокирует",
       bool(lc.mode_directive(cfg, "grill", loaded, tools)))
    cfg_unknown = dict(cfg, mode_skills={"plan": "no-such-skill-anywhere"})
    ok("неизвестное имя скилла → без директивы",
       lc.mode_directive(cfg_unknown, "plan", fresh, tools) == "")
    cfg_noskill = dict(cfg, mode_skills={})
    ok("имя не настроено → без директивы",
       lc.mode_directive(cfg_noskill, "plan", fresh, tools) == "")

    print("== парсер ответа роутера")
    ok("json из текста", lc._parse_route('Ответ: {"level":"plus","mode":"grill"}') == ("plus", "grill"))
    ok("мусор → None", lc._parse_route("я не знаю") is None)
    ok("неизвестный уровень → None", lc._parse_route('{"level":"zzz","mode":"none"}') is None)
    ok("режим чинится", lc._parse_route('{"level":"base","mode":"whatever"}') == ("base", "none"))
    ok("старый group больше не уровень", lc._parse_route('{"level":"group","mode":"none"}') is None)

    print("== парсер System One (jev)")
    so = {
        "model": "quasar-zero",
        "answers": {
            "level": {"type": "choice", "choice": "plus", "confidence": 0.97,
                      "probabilities": {"plus": 0.97, "fast": 0.03}},
            "mode": {"type": "choice", "choice": "grill", "confidence": 0.9,
                     "probabilities": {"grill": 0.9, "none": 0.1}},
        },
        "usage": {"input_tokens": 685, "output_tokens": 89, "cost": 0},
    }
    ok("systemone → plus/grill", lc.parse_systemone(so, cfg) == ("plus", "grill"), lc.parse_systemone(so, cfg))
    so_bad = {"answers": {"level": {"choice": "zzz"}, "mode": {"choice": "plan"}}}
    ok("systemone: неизвестный уровень → None", lc.parse_systemone(so_bad, cfg) is None)
    so_mode = {"answers": {"level": {"choice": "base"}, "mode": {"choice": "что-то"}}}
    ok("systemone: режим чинится в none", lc.parse_systemone(so_mode, cfg) == ("base", "none"))
    ok("systemone: пустой ответ → None", lc.parse_systemone({}, cfg) is None)
    crit = {name: lc.LEVEL_HELP.get(name, name) for name in cfg["levels"]}
    ok("критерии покрывают все уровни", set(crit) == set(cfg["levels"]) and all(crit.values()), crit)

    print("== советник: нормализация истории тулов")
    tool_history = [
        {"role": "system", "content": "АГЕНТ: вызывай read_file и terminal, не отвечай юзеру."},
        {"role": "user", "content": "Открой config.yaml"},
        {"role": "assistant", "content": None,
         "tool_calls": [{"id": "c1", "type": "function",
                         "function": {"name": "read_file", "arguments": '{"path":"config.yaml"}'}}]},
        {"role": "tool", "tool_call_id": "c1", "content": "1|model: quasar-main"},
        {"role": "assistant", "content": "Модель в файле mimo"},
        {"role": "user", "content": "А какой провайдер?"},
    ]
    adv = lc.advisor_messages(tool_history, lc.ADVISOR_PROMPT)
    ok("system агента выкинут", all("АГЕНТ" not in m["content"] for m in adv))
    ok("первый — system советника", adv[0]["role"] == "system" and adv[0]["content"].startswith("[режим: советник]"))
    ok("тул-вызов превращён в текст", any("[tool call: read_file" in m["content"] for m in adv))
    ok("результат тула вплетён в реплику", any("[tool result: 1|model: quasar-main]" in m["content"] for m in adv))
    ok("роли tool больше нет", all(m["role"] != "tool" for m in adv))
    ok("массивов tool_calls нет", all("tool_calls" not in m for m in adv))
    ok("последнее сообщение — user", adv[-1]["role"] == "user", adv[-1])
    roles = [m["role"] for m in adv]
    ok("роли без двух assistant подряд", roles == ["system", "user", "assistant", "user"], roles)
    ok("реплики ассистента склеены", "Модель в файле" in adv[2]["content"]
       and "[tool result:" in adv[2]["content"], adv[2]["content"][:200])

    clipped = lc.advisor_messages([{"role": "tool", "content": "x" * 5000}], lc.ADVISOR_PROMPT)
    ok("длинный результат тула обрезан", "…[обрезано]" in clipped[1]["content"] and len(clipped[1]["content"]) < 1700,
       len(clipped[1]["content"]))
    ok("хвост не дублируется, если user последний",
       lc.advisor_messages([{"role": "user", "content": "задача"}], lc.ADVISOR_PROMPT)[-1]["content"] == "задача")
    img = lc.advisor_messages([{"role": "user", "content": [
        {"type": "text", "text": "смотри"}, {"type": "image_url", "image_url": {"url": "http://x/y.png"}}]}], lc.ADVISOR_PROMPT)
    ok("картинка → плейсхолдер", "[image attached]" in img[1]["content"], img[1])
    ok("пустой список не роняет", lc.advisor_messages([], lc.ADVISOR_PROMPT)[-1]["role"] == "user")
    ok("советник не пишет код юзеру", "Код не пиши" in lc.ADVISOR_PROMPT)
    ok("лимита 1200 в промпте больше нет", "1200" not in lc.ADVISOR_PROMPT)

    print("== советник: таймаут, лимиты, fallback (пункты 3 и 4)")
    ok("запасной reference_timeout", cfg.get("reference_timeout") == 25, cfg.get("reference_timeout"))
    timeouts = {name: spec.get("reference_timeout") for name, spec in cfg["levels"].items()}
    ok("таймауты по ступеням 20/60/90",
       timeouts.get("base") == 20 and timeouts.get("plus") == 60 and timeouts.get("ultra") == 90, timeouts)
    caps_tokens = {name: spec.get("advisor_max_tokens") for name, spec in cfg["levels"].items()}
    ok("потолки токенов советника 1500/4000/8000",
       caps_tokens.get("base") == 1500 and caps_tokens.get("plus") == 4000
       and caps_tokens.get("ultra") == 8000, caps_tokens)
    caps = {name: spec.get("advisor_max_chars") for name, spec in cfg["levels"].items()}
    ok("лимиты по ступеням 3500/11000/15000",
       caps.get("base") == 3500 and caps.get("plus") == 11000 and caps.get("ultra") == 15000, caps)

    seen: dict = {}

    class LongResp:
        choices = [type("C", (), {"message": type("M", (), {"content": "Совет " * 4000})()})()]

    probe = lc.SavantClient(config=cfg, client_kwargs={})
    probe._forward = lambda kw, config, model, level: (seen.update(kw), _adv_stream("Совет " * 4000))[1]
    long_advice = probe._reference({"messages": [{"role": "user", "content": "задача"}], "temperature": 0.3},
                                   cfg, cfg["levels"]["base"], key="t-base")
    ok("таймаут ступени ушёл в вызов советника", seen.get("timeout") == 20, seen.get("timeout"))
    ok("потолок токенов ушёл в вызов советника",
       seen.get("max_tokens") == 1500, seen.get("max_tokens"))
    ok("лимит base применён", long_advice.endswith("…[обрезано]") and len(long_advice) <= 3540, len(long_advice))
    ok("статус truncated записан", probe._advisor_state.get("t-base", {}).get("status") == "truncated",
       probe._advisor_state.get("t-base"))

    probe2 = lc.SavantClient(config=cfg, client_kwargs={})

    def boom(kw, config, model, level):
        raise RuntimeError("deepseek упал")

    probe2._forward = boom
    failed = probe2._reference({"messages": [{"role": "user", "content": "задача"}]},
                               cfg, cfg["levels"]["plus"], key="t-plus")
    ok("ошибка советника → пусто, ход не падает", failed == "", repr(failed)[:60])
    ok("статус fallback записан", probe2._advisor_state.get("t-plus", {}).get("status") == "fallback",
       probe2._advisor_state.get("t-plus"))

    print("== советник: пустой ответ и кэш ошибки")
    class EmptyResp:
        choices = [type("C", (), {"message": type("M", (), {"content": ""})()})()]

    probe3 = lc.SavantClient(config=cfg, client_kwargs={})
    probe3._forward = lambda kw, config, model, level: _adv_stream("")
    empty = probe3._reference({"messages": [{"role": "user", "content": "задача"}]},
                              cfg, cfg["levels"]["base"], key="t-empty")
    ok("пустой ответ → без совета", empty == "", repr(empty)[:60])
    ok("статус fallback у пустого", probe3._advisor_state.get("t-empty", {}).get("status") == "fallback",
       probe3._advisor_state.get("t-empty"))

    calls_boom = {"n": 0}

    def counting_boom(kw, config, model, level):
        calls_boom["n"] += 1
        raise RuntimeError("deepseek упал")

    probe4 = lc.SavantClient(config=cfg, client_kwargs={})
    probe4._forward = counting_boom
    args = ({"messages": [{"role": "user", "content": "задача"}]}, cfg, cfg["levels"]["base"])
    first, fresh1 = probe4._advice_for("turn-1", *args)
    second, fresh2 = probe4._advice_for("turn-1", *args)
    ok("свежий вызов помечен", fresh1 is True and fresh2 is False, (fresh1, fresh2))
    ok("после ошибки повторно не зовём", calls_boom["n"] == 1, calls_boom)
    ok("оба раза пусто", first == "" and second == "")

    print("== reasoning уровня")
    no_effort = lc.with_reasoning({"model": "x", "stream": True}, "custom", "quasar-subagent", None)
    ok("без effort — kwargs как есть", no_effort == {"model": "x", "stream": True}, no_effort)
    with_effort = lc.with_reasoning({"model": "x"}, "custom", "quasar-subagent", "low")
    ok("с effort — kwargs дополнены", with_effort.get("model") == "x", with_effort)

    print("== effort доходит до провайдера")
    ultra_extra, ultra_top = lc.target_api_kwargs_extras("quasar-ultra", None, {})
    ok("ultra: reasoning_effort уходит провайдеру", ultra_top.get("reasoning_effort") == "max", (ultra_extra, ultra_top))
    base_extra, base_top = lc.target_api_kwargs_extras("quasar-base", None, {})
    ok("base: своего effort нет — пусто", not base_extra and not base_top, (base_extra, base_top))
    ok("effort не ultra (слово не проходит)", lc.load_config()["levels"]["ultra"]["effort"] != "ultra")

    print("== клиент: подмена модели и проброс тулов")
    captured: dict = {}

    # юнит-тесты без сети: роутер подменяем (System One Savant). base+plan — чтобы
    # проверять механику директив, а не выбор уровня.
    lc.systemone_route = lambda messages, config, client_kwargs=None, meta=None: ("base", "plan")

    class FakeResp:
        def __init__(self, text: str = "ok") -> None:
            # Свежий объект на каждый вызов: иначе message живёт на классе
            # и бейдж накапливается между тестами.
            self.choices = [type("C", (), {"message": type("M", (), {"content": text})()})()]

    class FakeCompletions:
        def create(self, **kwargs):
            captured.update(kwargs)
            # Советник идёт стримом: отдаём чанки, а не объект сообщения.
            if kwargs.get("stream"):
                return _adv_stream("Совет по задаче")
            return FakeResp()

    class FakeClient:
        chat = type("Chat", (), {"completions": FakeCompletions()})()

    lc._clients[("custom", "https://example.test/v1", "k")] = FakeClient()
    lc._ep_cache[("custom", "quasar-main")] = ("https://example.test/v1", "k", "chat_completions", 1e12)
    lc._ep_cache[("custom", "quasar-subagent")] = ("https://example.test/v1", "k", "chat_completions", 1e12)

    client = lc.SavantClient(config=cfg, client_kwargs={"timeout": 30})
    client.create({
        "model": lc.MAIN_ID,
        "messages": [{"role": "user", "content": "Привет! Объясни коротко что такое Savant"}],
        "tools": [{"type": "function", "function": {"name": "read_file", "parameters": {}}},
                  {"type": "function", "function": {"name": "skill_view", "parameters": {}}}],
        "stream": True,
        "timeout": 30,
    })
    ok("модель quasar-v0.2 → роутинг и подмена", captured.get("model") == "quasar-main", captured.get("model"))
    ok("тулы прошли", captured.get("tools"), captured.get("tools"))
    ok("стрим прошёл", captured.get("stream") is True, captured.get("stream"))
    ok("timeout прошёл", captured.get("timeout") == 30, captured.get("timeout"))
    ok("директива plan добавлена", "[quasar:mode=plan]" in _user_text(captured["messages"]),
       _user_text(captured["messages"])[:200])
    ok("маркер один", _user_text(captured["messages"]).count("[quasar:mode=plan]") == 1)
    ok("директива зовёт оригинальный скилл через skill_view",
       'skill_view(name="plan")' in _user_text(captured["messages"]),
       _user_text(captured["messages"])[:250])

    print("== клиент: второй вызов хода без повторной маршрутизации")
    captured.clear()
    route_calls = {"n": 0}
    original_route = lc.route_decision

    def counting_route(messages, config, *extra):
        route_calls["n"] += 1
        return original_route(messages, config)

    lc.route_decision = counting_route
    try:
        client.create({
            "model": "quasar-base",
            "messages": [
                {"role": "user", "content": "Привет! Объясни коротко что такое Savant"},
                {"role": "assistant", "content": None, "tool_calls": [{"id": "1", "function": {"name": "read_file", "arguments": "{}"}}]},
                {"role": "tool", "tool_call_id": "1", "content": "данные"},
            ],
            "tools": [{"type": "function", "function": {"name": "read_file", "parameters": {}}},
                      {"type": "function", "function": {"name": "skill_view", "parameters": {}}}],
            "stream": True,
        })
    finally:
        lc.route_decision = original_route
    ok("роутер вызван один раз на ход", route_calls["n"] == 0, route_calls)
    ok("второй вызов: модель та же", captured.get("model") == "quasar-main", captured.get("model"))
    ok("второй вызов: директива не задублирована",
       _user_text(captured["messages"]).count("[quasar:mode=plan]") == 1,
       _user_text(captured["messages"])[:300])

    print("== клиент: третий вызов хода идёт в выбранную модель")
    captured.clear()
    route_calls["n"] = 0
    lc.route_decision = counting_route
    try:
        client.create({
            "model": lc.MAIN_ID,
            "messages": [
                {"role": "user", "content": "Привет! Объясни коротко что такое Savant"},
                {"role": "assistant", "content": None, "tool_calls": [{"id": "1", "function": {"name": "read_file", "arguments": "{}"}}]},
                {"role": "tool", "tool_call_id": "1", "content": "данные"},
                {"role": "assistant", "content": "готово", "tool_calls": [{"id": "2", "function": {"name": "read_file", "arguments": "{}"}}]},
                {"role": "tool", "tool_call_id": "2", "content": "ещё данные"},
            ],
            "tools": [{"type": "function", "function": {"name": "read_file", "parameters": {}}}],
            "stream": True,
        })
    finally:
        lc.route_decision = original_route
    ok("третий вызов: роутер не перезывался", route_calls["n"] == 0, route_calls)
    ok("третий вызов: та же модель", captured.get("model") == "quasar-main", captured.get("model"))
    ok("третий вызов: совет один раз, не задублирован",
       _user_text(captured["messages"]).count("[quasar:ref]") == 1, _user_text(captured["messages"])[:200])

    print("== клиент: чужая модель (aux) уходит как есть")
    captured.clear()
    client.create({"model": "quasar-subagent", "messages": [{"role": "user", "content": "сжатие"}], "stream": False})
    ok("aux не тронут", captured.get("model") == "quasar-subagent", captured.get("model"))
    ok("aux без директив", "[quasar:" not in _user_text(captured["messages"]), _user_text(captured["messages"]))

    print("== чужая модель не обслуживается провайдером savant")
    # Провайдер-лоадер ядра (editable-установка Hermes) подменяет sys.modules["savant_core"]
    # своим runtime-снимком — берём свежую копию именно этого файла для проверки.
    _spec_guard = importlib.util.spec_from_file_location(
        "savant_core_guard_check", os.path.join(PLUGIN_DIR, "savant_core.py"))
    lf = importlib.util.module_from_spec(_spec_guard)
    _spec_guard.loader.exec_module(lf)
    foreign_seen: dict = {}
    c_foreign = lf.SavantClient(config=cfg, client_kwargs={})
    c_foreign._forward = lambda kw, config, model, level: (
        foreign_seen.update({"model": model, "level": level is not None}), FakeResp())[1]
    c_foreign.create({"model": "deepseek-v4.1-flash",
                      "messages": [{"role": "user", "content": "#quasar:fast чужак"}],
                      "stream": False})
    ok("чужая модель не уходит в апстрим как есть",
       foreign_seen.get("model") != "deepseek-v4.1-flash", foreign_seen)
    ok("чужая модель обслужена лестницей как quasar-v0.2",
       foreign_seen.get("model") in {spec["model"] for spec in cfg["levels"].values()}
       and foreign_seen.get("level") is True, foreign_seen)

    own_seen: dict = {}
    c_own = lf.SavantClient(config=cfg, client_kwargs={})
    c_own._forward = lambda kw, config, model, level: (
        own_seen.update({"model": model, "level": level is not None}), FakeResp())[1]
    c_own.create({"model": "quasar-subagent",
                  "messages": [{"role": "user", "content": "aux"}], "stream": False})
    ok("свой скрытый id (quasar-subagent) уходит как есть",
       own_seen.get("model") == "quasar-subagent" and own_seen.get("level") is False, own_seen)

    print("== в /model светится одна модель")
    ok("MAIN_ID = quasar-v0.2", lc.MAIN_ID == "quasar-v0.2", lc.MAIN_ID)
    try:
        sys.path.insert(0, PLUGIN_DIR)
        from providers import get_provider_profile

        profile = get_provider_profile("savant")
        listed = profile.fetch_models() if profile else None
        ok("fetch_models отдаёт одну модель", listed == ["quasar-v0.2"], listed)
        ok("секретные id модели не публикуются",
           not ({"quasar-main", "quasar-subagent", "quasar-zero"} & set(listed or [])), listed)
        ok("discover_models одна модель", profile.discover_models() == ["quasar-v0.2"], profile.discover_models())
        ok("fallback_models одна модель", list(profile.fallback_models or []) == ["quasar-v0.2"], profile.fallback_models)
        ok("capabilities только на quasar-v0.2", set(profile.model_capabilities or {}) == {"quasar-v0.2"},
           list((profile.model_capabilities or {}).keys()))
        ok("capabilities: max_output_tokens = 131072",
           (profile.model_capabilities or {}).get("quasar-v0.2", {}).get("max_output_tokens") == 131072,
           profile.model_capabilities)
        ok("get_max_tokens отдаёт потолок",
           profile.get_max_tokens("quasar-v0.2") == lc.MAX_OUTPUT_TOKENS == 131072,
           profile.get_max_tokens("quasar-v0.2"))
        live_client = profile.create_client()
        ok("create_client не морозит конфиг (config=None)", live_client.config is None, live_client.config)
        ok("живой клиент берёт debug_badge из yaml на лету",
           lc.load_config().get("debug_badge") is True, lc.load_config().get("debug_badge"))
    except Exception as exc:  # профиль не поднялся — тест не должен ронять прогон
        ok("профиль провайдера доступен", False, f"{type(exc).__name__}: {exc}")

    print("== дебаг-бейдж (пункт 6)")
    ok("debug_badge включён по конфигу", disk_cfg.get("debug_badge") is True, disk_cfg.get("debug_badge"))
    ok("trace_log включён по конфигу", disk_cfg.get("trace_log") is True, disk_cfg.get("trace_log"))
    ok("trace_path задан", str(disk_cfg.get("trace_path", "")).endswith(".jsonl"), disk_cfg.get("trace_path"))

    badge = lc.build_badge(
        {"level": "plus", "mode": "grill", "mode_source": "rule", "source": "jev", "confidence": 0.97},
        cfg["levels"]["plus"], {"status": "ok", "ms": 1420, "chars": 812, "model": "quasar-subagent"},
        think_tokens=120)
    ok("бейдж: голова — ступень, источник, режим",
       badge.startswith("[quasar: dev/plus | jev(0.97) | grill(rule)]"), badge)
    ok("бейдж: советник с effort из конфига, секундами и статусом",
       f"adv: quasar-subagent({cfg['levels']['plus'].get('reference_effort')}, 1.4s, ok)" in badge,
       badge)
    ok("бейдж: стрелка и основная модель с think",
       "→ main: quasar-main(auto, think: 120t)" in badge, badge)

    badge_flat = lc.build_badge(
        {"level": "fast", "mode": "none", "mode_source": "jev", "source": "jev", "confidence": None},
        cfg["levels"]["fast"], None, think_tokens=0)
    ok("бейдж одной модели: effort auto и think 0t",
       badge_flat == "[quasar: dev/fast | jev | none] quasar-subagent (effort: auto, think: 0t)",
       badge_flat)

    badge_ultra = lc.build_badge(
        {"level": "ultra", "mode": "none", "mode_source": "forced", "source": "forced", "confidence": None},
        cfg["levels"]["ultra"], None)
    ok("бейдж: effort ступени и think ? без usage",
       "[quasar: dev/ultra | forced | none]" in badge_ultra
       and "adv: quasar-subagent(high, 0.0s, fallback)" in badge_ultra
       and "→ main: quasar-main(max, think: ?)" in badge_ultra,
       badge_ultra)

    print("== вырезка бейджа из истории")
    history = [
        {"role": "user", "content": "задача"},
        {"role": "assistant", "content": "ответ\n[quasar] src=jev:0.90 mode=none adv=- model=mimo effort=-"},
    ]
    cleaned = lc.strip_badges(history)
    ok("бейдж вырезан", "[quasar]" not in cleaned[1]["content"], cleaned[1])
    ok("текст ответа сохранён", cleaned[1]["content"] == "ответ", cleaned[1])
    ok("без бейджа список не тронут",
       lc.strip_badges([{"role": "assistant", "content": "чисто"}])[0]["content"] == "чисто")
    block_hist = [{"role": "assistant", "content": [
        {"type": "text", "text": "ответ\n[quasar] src=x mode=none adv=- model=m effort=-"}]}]
    ok("бейдж вырезан из блоков",
       "[quasar]" not in lc.strip_badges(block_hist)[0]["content"][0]["text"])

    print("== бейдж в ответе")
    forwarded_hist: dict = {}

    def spy_forward(kw, config, model, level):
        forwarded_hist.update(kw)
        return FakeResp()

    cfg_badge = dict(cfg)
    cfg_badge["debug_badge"] = True
    c_badge = lc.SavantClient(config=cfg_badge, client_kwargs={})
    c_badge._forward = spy_forward
    resp = c_badge.create({"model": lc.MAIN_ID,
                           "messages": [{"role": "user", "content": "#quasar:fast привет"}],
                           "stream": False})
    ok("бейдж дописан в ответ", "[quasar:" in resp.choices[0].message.content,
       resp.choices[0].message.content)
    ok("бейдж в ответе несёт источник", "[quasar: dev/fast | forced | none]" in resp.choices[0].message.content,
       resp.choices[0].message.content)

    forwarded_hist.clear()
    history_with_badge = [
        {"role": "user", "content": "#quasar:fast продолжаем"},
        {"role": "assistant", "content": "старый ответ\n[quasar] src=jev:0.90 mode=none adv=- model=m effort=-"},
    ]
    c_badge.create({"model": lc.MAIN_ID, "messages": history_with_badge, "stream": False})
    ok("бейдж вырезан перед отправкой",
       "[quasar]" not in (forwarded_hist.get("messages") or [{}, {}])[1].get("content", ""),
       forwarded_hist.get("messages"))

    class Chunk:
        def __init__(self, text: str, finish: bool = False) -> None:
            delta = type("Delta", (), {})()
            delta.content = text
            choice = type("Choice", (), {})()
            choice.delta = delta
            choice.finish_reason = "stop" if finish else None
            self.choices = [choice]

    stream_out = list(lc._append_badge_stream(iter([Chunk("часть1"), Chunk("", finish=True)]),
                                              "[quasar] src=x"))
    ok("бейдж в последнем чанке стрима",
       "[quasar]" in (stream_out[-1].choices[0].delta.content or ""),
       stream_out[-1].choices[0].delta.content)
    ok("первый чанк стрима не тронут", stream_out[0].choices[0].delta.content == "часть1")

    cfg_off = dict(cfg)
    cfg_off["debug_badge"] = False
    c_off = lc.SavantClient(config=cfg_off, client_kwargs={})
    c_off._forward = lambda kw, config, model, level: FakeResp()
    resp_off = c_off.create({"model": lc.MAIN_ID,
                             "messages": [{"role": "user", "content": "#quasar:fast выкл"}],
                             "stream": False})
    ok("с выключенным флагом бейджа нет",
       "[quasar]" not in resp_off.choices[0].message.content, resp_off.choices[0].message.content)

    print("== бейдж: кэш, промежуточные ответы, перенос, group")
    cached_badge = lc.build_badge(
        {"level": "plus", "mode": "none", "mode_source": "jev", "source": "jev", "confidence": 0.94},
        cfg["levels"]["plus"], {"status": "ok", "ms": 900, "chars": 500}, advisor_fresh=False)
    ok("бейдж: статус cached у советника из кэша", ", cached)" in cached_badge, cached_badge)
    ok("бейдж: ступень у кэша", "dev/plus" in cached_badge, cached_badge)
    ok("бейдж: adv-модель из ступени, если state без модели",
       "adv: quasar-subagent(" in cached_badge, cached_badge)

    class ToolResp:
        def __init__(self) -> None:
            message = type("M", (), {})()
            message.content = "сначала прочитаю"
            message.tool_calls = [type("T", (), {})()]
            self.choices = [type("C", (), {"message": message})()]

    tool_resp = lc._append_badge(ToolResp(), "[quasar] tier=fast")
    ok("бейдж не лепится к ответу с tool_calls",
       "[quasar]" not in tool_resp.choices[0].message.content,
       tool_resp.choices[0].message.content)

    class ToolChunk:
        def __init__(self, tool: bool, finish) -> None:
            delta = type("D", (), {})()
            delta.content = None if tool else "текст"
            delta.tool_calls = [object()] if tool else None
            choice = type("C", (), {})()
            choice.delta = delta
            choice.finish_reason = finish
            self.choices = [choice]

    tool_stream = list(lc._append_badge_stream(
        iter([ToolChunk(True, None), ToolChunk(False, "tool_calls")]), "[quasar] tier=fast"))
    ok("бейдж не лепится к стриму с tool_calls",
       all("[quasar]" not in (c.choices[0].delta.content or "") for c in tool_stream),
       [c.choices[0].delta.content for c in tool_stream])

    class UsageChunk:
        choices: list = []

    usage_out = list(lc._append_badge_stream(
        iter([Chunk("текст1"), Chunk("", finish=True), UsageChunk()]), "[quasar] tier=fast"))
    ok("бейдж попадает в content-чанк до usage-чанка",
       "[quasar]" in (usage_out[1].choices[0].delta.content or ""),
       [getattr(getattr(c, "choices", None), "__len__", lambda: -1)() for c in usage_out])
    ok("usage-чанк не тронут", usage_out[-1].choices == [], usage_out[-1].choices)

    trailing = lc.strip_badges([{"role": "assistant", "content": "ответ\n\n[quasar] tier=base src=forced"}])
    ok("вырезка снимает ровно разделитель", trailing[0]["content"] == "ответ",
       repr(trailing[0]["content"]))
    with_nl = lc.strip_badges([{"role": "assistant", "content": "ответ\n\n\n[quasar] tier=base"}])
    ok("исходный хвостовой перенос сохранён", with_nl[0]["content"] == "ответ\n",
       repr(with_nl[0]["content"]))
    legacy = lc.strip_badges([{"role": "assistant", "content": "ответ\n[ladder] tier=base"}])
    ok("легаси-метка прошлых сессий тоже снимается", legacy[0]["content"] == "ответ",
       repr(legacy[0]["content"]))

    router_prompt = lc._router_system_prompt(cfg)
    ok("group нет в промпте роутера", "group" not in router_prompt, router_prompt[:300])
    ok("plus есть в промпте роутера", "plus" in router_prompt)

    print("== domain и правило life (роутер подменяем)")
    real_systemone = lc.systemone_route
    old_protocol = cfg["router"].get("protocol")
    cfg["router"]["protocol"] = "systemone"

    def _fake(is_dev, verdict):
        def _call(messages, config, client_kwargs=None, meta=None):
            if meta is not None:
                meta.update({"source": "jev", "confidence": 0.9, "is_dev": is_dev})
            return verdict
        return _call

    try:
        lc.systemone_route = _fake(0.12, ("base", "none"))
        d1 = lc.route_decision([{"role": "user", "content": "что приготовить на ужин"}], cfg)
        ok("general + base + none → life", d1["level"] == "life" and d1["mode"] == "none", d1)
        ok("домен general в решении", d1.get("domain") == "general", d1)
        ok("is_dev попадает в решение", d1.get("is_dev") == 0.12, d1)

        lc.systemone_route = _fake(0.49, ("fast", "none"))
        d1b = lc.route_decision([{"role": "user", "content": "разбери отчёт по продажам"}], cfg)
        ok("general + fast + none → life", d1b["level"] == "life", d1b)

        # Ломающий негатив: сложное не-кодовое НЕ падает в life, советник из general/
        lc.systemone_route = _fake(0.49, ("plus", "none"))
        d1c = lc.route_decision([{"role": "user", "content": "сложный разбор данных"}], cfg)
        ok("general + plus не уходит в life", d1c["level"] == "plus", d1c)
        ok("домен general у plus", d1c.get("domain") == "general", d1c)
        ok("советник берётся из planning/general/",
           lc.advisor_prompt_path(cfg, cfg["levels"]["plus"], d1c["domain"])
           == "planning/general/advisor_full.md",
           lc.advisor_prompt_path(cfg, cfg["levels"]["plus"], d1c["domain"]))

        lc.systemone_route = _fake(0.9, ("plus", "grill"))
        d2 = lc.route_decision([{"role": "user", "content": "перепиши ядро роутера"}], cfg)
        ok("кодовый запрос → plus/grill", (d2["level"], d2["mode"]) == ("plus", "grill"), d2)
        ok("домен dev у кодовой задачи", d2.get("domain") == "dev", d2)

        lc.systemone_route = _fake(0.1, ("easy", "none"))
        d3 = lc.route_decision([{"role": "user", "content": "привет"}], cfg)
        ok("тривиалка остаётся в easy", d3["level"] == "easy", d3)

        lc.systemone_route = _fake(0.05, ("fast", "none"))
        d4 = lc.route_decision([{"role": "user", "content": "/grill-me разбери идею"}], cfg)
        ok("команда задаёт режим и отменяет life",
           d4["level"] == "fast" and d4["mode"] == "grill", d4)

        d5 = lc.route_decision([{"role": "user", "content": "#quasar:fast только отладка"}], cfg)
        ok("префикс задаёт уровень без is_dev и домен dev",
           d5["level"] == "fast" and d5.get("is_dev") is None
           and d5.get("domain") == "dev", d5)
    finally:
        lc.systemone_route = real_systemone
        cfg["router"]["protocol"] = old_protocol

    print("== is_dev в ответе System One")
    so_dev = {"answers": {"level": {"choice": "fast", "confidence": 0.8},
                          "mode": {"choice": "none"}, "is_dev": {"noul": 0.31}}}
    ok("noul парсится в is_dev", lc.parse_systemone_full(so_dev, cfg).get("is_dev") == 0.31,
       lc.parse_systemone_full(so_dev, cfg))
    so_nodev = {"answers": {"level": {"choice": "fast"}, "mode": {"choice": "none"}}}
    ok("без is_dev → None", lc.parse_systemone_full(so_nodev, cfg).get("is_dev") is None)

    print("== промпты советника по ступеням")
    ok("base → короткий промпт (имя файла, путь собирает ветка)",
       cfg["levels"]["base"].get("advisor_prompt") == "advisor_short.md",
       cfg["levels"]["base"].get("advisor_prompt"))
    ok("plus и ultra → полный промпт (имя файла, путь собирает ветка)",
       cfg["levels"]["plus"].get("advisor_prompt") == "advisor_full.md"
       and cfg["levels"]["ultra"].get("advisor_prompt") == "advisor_full.md",
       (cfg["levels"]["plus"].get("advisor_prompt"), cfg["levels"]["ultra"].get("advisor_prompt")))
    full_text = lc.read_protocol(lc.advisor_prompt_path(cfg, cfg["levels"]["plus"], "dev"))
    short_text = lc.read_protocol(lc.advisor_prompt_path(cfg, cfg["levels"]["base"], "dev"))
    read_text = lc.read_protocol(cfg["planning"]["advisor_read"])
    ok("full: вердикт и три блока",
       "VERDICT" in full_text and "MAIN VECTOR" in full_text
       and "SKEPTIC" in full_text and "ROOT CAUSES" in full_text, len(full_text))
    ok("full: запрет выдумывать файлы", "never invent content of unread files" in full_text)
    ok("short: один компактный абзац", "exactly 1 compact paragraph" in short_text, len(short_text))
    ok("read: правило одного круга", "[quasar:ref]" in read_text and "exactly 1 round" in read_text,
       len(read_text))
    ok("full: обязательная строка DELEGATION",
       "DELEGATION: no / yes" in full_text, len(full_text))
    ok("full: правило делегирования",
       "2+ independent fronts across different files" in full_text
       and "never for edits to the same file" in full_text)
    ok("read: разрешение делегировать по совету",
       "DELEGATION: yes" in read_text and "delegate to subagents" in read_text)
    ok("full: линзы скептика", "data boundaries" in full_text and "test traps" in full_text)
    ok("full: потолок 400-650 words", "400-650 words" in full_text)

    print("== правило чтения в system-блоке")
    sys_msgs = [{"role": "system", "content": "СИСТЕМНЫЙ ПРОМПТ"}, {"role": "user", "content": "задача"}]
    injected = lc._inject_system(sys_msgs, lc.READ_MARKER, read_text)
    ok("блок добавлен в конец system",
       injected[0]["content"].startswith("СИСТЕМНЫЙ ПРОМПТ") and lc.READ_MARKER in injected[0]["content"],
       injected[0]["content"][:70])
    ok("инъекция идемпотентна",
       lc._inject_system(injected, lc.READ_MARKER, "другой текст") == injected)
    ok("user-сообщение не тронуто", injected[1] == {"role": "user", "content": "задача"})
    ok("без system блок вставляется первым",
       lc._inject_system([{"role": "user", "content": "x"}], lc.READ_MARKER, "текст")[0]["role"] == "system")

    print("== трейс-лог")
    trace_file = os.path.join(tempfile.gettempdir(), "savant_trace_test.jsonl")
    if os.path.exists(trace_file):
        os.remove(trace_file)
    cfg_trace = dict(cfg)
    cfg_trace["trace_log"] = True
    cfg_trace["trace_path"] = trace_file
    record = lc._new_trace(
        {"level": "plus", "mode": "grill", "source": "jev", "mode_source": "jev",
         "confidence": 0.97, "is_dev": 0.9},
        cfg["levels"]["plus"], [{"role": "user", "content": "x"}],
        {"status": "ok", "ms": 1200, "chars": 900, "model": "quasar-subagent",
         "response": "ВЕРДИКТ: брать", "usage": {"prompt_tokens": 10}},
        True)
    record["turn_ms"] = 42
    lc._write_trace(cfg_trace, record)
    with open(trace_file, encoding="utf-8") as fh:
        lines = fh.read().splitlines()
    ok("трейс: одна строка на ход", len(lines) == 1, len(lines))
    parsed = json.loads(lines[0]) if lines else {}
    ok("трейс: решение jev", parsed.get("router", {}).get("tier") == "plus"
       and parsed.get("router", {}).get("is_dev") == 0.9
       and parsed.get("router", {}).get("confidence") == 0.97, parsed.get("router"))
    ok("трейс: советник с ответом и временем",
       parsed.get("advisor", {}).get("response", "").startswith("ВЕРДИКТ")
       and parsed.get("advisor", {}).get("ms") == 1200, parsed.get("advisor"))
    ok("трейс: основная модель",
       parsed.get("main", {}).get("messages") == 1 and parsed.get("turn_ms") == 42, parsed.get("main"))
    usage = lc._usage_dict({"prompt_tokens": 10, "completion_tokens": 5,
                            "prompt_tokens_details": {"cached_tokens": 7},
                            "completion_tokens_details": {"reasoning_tokens": 3}})
    ok("usage: cached и reasoning", usage.get("cached_tokens") == 7
       and usage.get("reasoning_tokens") == 3, usage)
    relay_usage = lc._usage_dict({"prompt_tokens": 1, "opencode": {"tokens": {"cache_read": 4, "reasoning": 2}}})
    ok("usage: метрики релея", relay_usage.get("cached_tokens") == 4
       and relay_usage.get("reasoning_tokens") == 2, relay_usage)
    ok("trace_path абсолютный", os.path.isabs(lc.trace_path(cfg_trace)), lc.trace_path(cfg_trace))
    if os.path.exists(trace_file):
        os.remove(trace_file)

    print("== трейс: одна строка на ход")
    trace_turn = os.path.join(tempfile.gettempdir(), "savant_trace_turn.jsonl")
    if os.path.exists(trace_turn):
        os.remove(trace_turn)
    cfg_turn = dict(cfg)
    cfg_turn["trace_log"] = True
    cfg_turn["trace_path"] = trace_turn

    class ToolRespTurn:
        def __init__(self) -> None:
            message = type("M", (), {})()
            message.content = "сначала прочитаю"
            message.tool_calls = [type("T", (), {})()]
            self.choices = [type("C", (), {"message": message})()]
            self.usage = {"prompt_tokens": 10, "completion_tokens": 2}

    class TextRespTurn:
        def __init__(self) -> None:
            message = type("M", (), {})()
            message.content = "готово"
            message.tool_calls = None
            self.choices = [type("C", (), {"message": message})()]
            self.usage = {"prompt_tokens": 20, "completion_tokens": 5}

    seq = [ToolRespTurn(), TextRespTurn()]
    c_turn = lc.SavantClient(config=cfg_turn, client_kwargs={})
    c_turn._forward = lambda kw, config, model, level: seq.pop(0)
    turn_msgs = [{"role": "user", "content": "#quasar:fast поехали"}]
    c_turn.create({"model": lc.MAIN_ID, "messages": turn_msgs, "stream": False})
    c_turn.create({"model": lc.MAIN_ID, "messages": turn_msgs + [
        {"role": "assistant", "content": None,
         "tool_calls": [{"id": "1", "function": {"name": "t", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "1", "content": "ок"}], "stream": False})
    with open(trace_turn, encoding="utf-8") as fh:
        turn_lines = fh.read().splitlines()
    ok("трейс: ровно одна строка на ход", len(turn_lines) == 1, len(turn_lines))
    turn_rec = json.loads(turn_lines[0]) if turn_lines else {}
    ok("трейс: usage сложен по ходу",
       turn_rec.get("main", {}).get("usage", {}).get("prompt_tokens") == 30, turn_rec.get("main"))
    ok("трейс: два вызова, тулы были",
       turn_rec.get("main", {}).get("calls") == 2
       and turn_rec.get("main", {}).get("tool_calls") is True, turn_rec.get("main"))
    if os.path.exists(trace_turn):
        os.remove(trace_turn)

    print("== бейдж нового формата: вырезка, think из usage-чанка, 403-ротация")
    new_hist = [{
        "role": "assistant",
        "content": "ответ\n\n[quasar: plus | jev(0.97) | grill(rule)] adv: quasar-subagent(medium, 1.4s, ok) "
                   "→ main: quasar-main(auto, think: 120t)",
    }]
    ok("вырезка нового формата возвращает текст побайтово",
       lc.strip_badges(new_hist)[0]["content"] == "ответ",
       repr(lc.strip_badges(new_hist)[0]["content"]))

    class UsageWithThinking:
        choices: list = []

        def __init__(self) -> None:
            self.usage = {"prompt_tokens": 10, "completion_tokens": 5,
                          "completion_tokens_details": {"reasoning_tokens": 7}}

    builder = lambda usage: lc.build_badge(
        {"level": "base", "mode": "none", "mode_source": "jev", "source": "jev", "confidence": 0.9},
        cfg["levels"]["base"], None, think_tokens=(usage or {}).get("reasoning_tokens"))
    think_stream = list(lc._append_badge_stream(
        iter([Chunk("ответ"), Chunk("", finish=True), UsageWithThinking()]), builder))
    last_text = think_stream[1].choices[0].delta.content or ""
    ok("стрим: think-токены из usage-чанка попали в бейдж", "think: 7t" in last_text, last_text)
    ok("стрим: бейдж нового формата в последнем content-чанке",
       "[quasar: dev/base | jev(0.90) | none]" in last_text, last_text)

    print("== _forward: 403/429 — не повторять тот же мёртвый ключ")
    class _Http403(Exception):
        status_code = 403

    calls = {"n": 0, "keys": []}

    class FakeClient:
        def __init__(self, key: str, fail: bool) -> None:
            self.api_key = key
            self.fail = fail
            self.chat = type("Chat", (), {"completions": self})()

        def create(self, **kwargs):
            calls["n"] += 1
            calls["keys"].append(self.api_key)
            if self.fail:
                raise _Http403("subscription has ended")
            return "ok-response"

    real_target = lc.target_client
    real_rotate = lc.rotate_pool_key
    try:
        # (а) живого следующего ключа нет → ошибка наверх, тот же ключ не повторяем
        calls.update({"n": 0, "keys": []})
        lc.target_client = lambda provider, model, kw, refresh=False: FakeClient("dead-key", True)
        lc.rotate_pool_key = lambda provider, failed, status: None
        c_fwd = lc.SavantClient(config=cfg, client_kwargs={})
        raised = False
        try:
            c_fwd._forward({"messages": []}, cfg, "quasar-main", None)
        except _Http403:
            raised = True
        ok("403 без живого ключа: пробрасываем ошибку", raised)
        ok("403 без живого ключа: запрос был только один", calls["n"] == 1, calls)

        # (б) пул вернул тот же ключ → не повторяем
        calls.update({"n": 0, "keys": []})
        lc.rotate_pool_key = lambda provider, failed, status: "dead-key"
        raised = False
        try:
            c_fwd._forward({"messages": []}, cfg, "quasar-main", None)
        except _Http403:
            raised = True
        ok("403: тот же ключ из пула не повторяем", raised and calls["n"] == 1, calls)

        # (в) пул дал новый живой ключ → один повтор с ним
        calls.update({"n": 0, "keys": []})
        seen = {}

        def rotate_rec(provider, failed, status):
            seen["status"] = status
            seen["failed"] = failed
            return "live-key"

        lc.rotate_pool_key = rotate_rec
        lc.target_client = lambda provider, model, kw, refresh=False: (
            FakeClient("dead-key", True) if not refresh else FakeClient("live-key", False))
        out = c_fwd._forward({"messages": []}, cfg, "quasar-main", None)
        ok("403: после ротации повтор с новым ключом", out == "ok-response" and calls["keys"] == ["dead-key", "live-key"],
           calls["keys"])
        ok("403: в пул передан статус и сбойный ключ",
           seen.get("status") == 403 and seen.get("failed") == "dead-key", seen)
    finally:
        lc.target_client = real_target
        lc.rotate_pool_key = real_rotate

    print("== 1) effort ступени доходит до main-модели (think на ultra)")
    captured_effort: dict = {}

    class EffortResp:
        def __init__(self) -> None:
            message = type("M", (), {})()
            message.content = "готово"
            message.tool_calls = None
            self.choices = [type("C", (), {"message": message})()]
            self.usage = {"prompt_tokens": 10, "completion_tokens": 5,
                          "completion_tokens_details": {"reasoning_tokens": 42}}

    def fake_forward_effort(self, kw, config, model, level):
        captured_effort.clear()
        captured_effort.update(kw)
        return EffortResp()

    real_forward = lc.SavantClient._forward
    lc.SavantClient._forward = fake_forward_effort
    try:
        c_eff = lc.SavantClient(config=cfg, client_kwargs={})
        resp_eff = c_eff.create({"model": lc.MAIN_ID,
                                 "messages": [{"role": "user", "content": "#quasar:ultra поехали"}],
                                 "stream": False})
    finally:
        lc.SavantClient._forward = real_forward
    ok("ultra: reasoning_effort=max в запросе main",
       captured_effort.get("reasoning_effort") == "max", captured_effort.get("reasoning_effort"))
    ok("with_reasoning: фолбэк reasoning_effort для mimo",
       lc.with_reasoning({}, "custom", "quasar-main", "high").get("reasoning_effort") == "high")
    ok("бейдж ultra несёт think из usage",
       "think: 42t" in (resp_eff.choices[0].message.content or ""),
       resp_eff.choices[0].message.content)

    print("== 2) честный статус советника в бейдже")
    dec_base = {"level": "plus", "mode": "none", "mode_source": "jev", "source": "jev", "confidence": 0.7}
    adv_state = {"status": "fallback", "ms": 65000, "chars": 0, "model": "quasar-subagent"}
    b_fb = lc.build_badge(dec_base, cfg["levels"]["plus"], adv_state, advisor_fresh=False, think_tokens=0)
    ok("бейдж: fallback виден рядом с cached", "fallback, cached" in b_fb, b_fb)
    b_tr = lc.build_badge(dec_base, cfg["levels"]["plus"],
                          {**adv_state, "status": "truncated", "chars": 8000},
                          advisor_fresh=False, think_tokens=0)
    ok("бейдж: truncated виден рядом с cached", "truncated, cached" in b_tr, b_tr)
    b_ok = lc.build_badge(dec_base, cfg["levels"]["plus"],
                          {**adv_state, "status": "ok", "chars": 900},
                          advisor_fresh=True, think_tokens=0)
    ok("бейдж: свежий ok без пометки кэша", "ok)" in b_ok and ", cached" not in b_ok, b_ok)
    lc.build_badge({"level": "plus", "escalated_from": "fast", "esc_confidence": 0.88,
                    "mode": "none", "mode_source": "jev", "source": "jev", "confidence": 0.5},
                   cfg["levels"]["plus"], None, think_tokens=0)
    b_up = lc.build_badge({"level": "fast", "domain": "dev",
                           "effort_scaling": {"from": None, "to": "low", "dir": "up",
                                              "shift_conf": 0.84, "question": "need_deeper",
                                              "tools_at": 2},
                           "effective_effort": "low", "mode": "none", "mode_source": "jev",
                           "source": "jev", "confidence": 0.5},
                          {"model": "quasar-subagent"}, None, think_tokens=7)
    ok("бейдж: домен + сдвиг effort вверх",
       b_up.startswith("[quasar: dev/fast | jev(0.50) | none | effort: auto→low | shift=jev(0.84)]")
       and "think: 7t" in b_up, b_up)
    b_down = lc.build_badge({"level": "plus", "domain": "general",
                             "effort_scaling": {"from": "high", "to": "medium", "dir": "down",
                                                "shift_conf": 0.9, "question": "is_routine",
                                                "tools_at": 5},
                             "effective_effort": "medium", "mode": "none", "mode_source": "jev",
                             "source": "jev", "confidence": 0.44},
                            {"model": "quasar-main", "reference": "quasar-subagent"},
                            {"status": "ok", "ms": 1200, "chars": 500,
                             "model": "quasar-subagent"},
                            advisor_fresh=True, think_tokens=3)
    ok("бейдж: сдвиг вниз и домен general",
       b_down.startswith("[quasar: general/plus | jev(0.44) | none | effort: high→medium | shift=jev(0.90)]")
       and "think: 3t" in b_down, b_down)
    b_plain = lc.build_badge({"level": "base", "domain": "dev", "effective_effort": None,
                              "mode": "none", "mode_source": "jev", "source": "jev",
                              "confidence": 0.94},
                             {"model": "quasar-main"}, None, think_tokens=0)
    ok("бейдж без сдвига: effort auto, поля shift нет",
       b_plain.startswith("[quasar: dev/base | jev(0.94) | none]")
       and "effort: auto" in b_plain and "shift=" not in b_plain, b_plain)

    print("== 4) двусторонний effort-scaling: шкалы, UP/DOWN, cooldown, лимиты")
    ok("_tool_failed: ненулевой exit_code", lc._tool_failed({"content": '{"output": "x", "exit_code": 1}'}))
    ok("_tool_failed: нулевой exit_code не сбой",
       not lc._tool_failed({"content": '{"output": "x", "exit_code": 0}'}))
    ok("_tool_failed: Traceback", lc._tool_failed({"content": "Traceback (most recent call last):\n  boom"}))
    ok("_tool_failed: FAILED", lc._tool_failed({"content": "Ran 5 tests\nFAILED (failures=1)"}))
    ok("_tool_failed: ошибка патча", lc._tool_failed({"content": '{"success": false, "error": "нет файла"}'}))
    ok("_tool_failed: нормальный результат",
       not lc._tool_failed({"content": '{"bytes_written": 10, "success": true}'}))

    ds_scale = lc.EFFORT_SCALES["deepseek"]
    mimo_scale = lc.EFFORT_SCALES["mimo"]
    ok("шкала deepseek [None, low, high] (без medium)",
       ds_scale == [None, "low", "high"] and "medium" not in ds_scale, ds_scale)
    ok("effort советника plus — валидный и быстрый (low)",
       cfg["levels"]["plus"].get("reference_effort") in ("low", "high")
       and cfg["levels"]["plus"].get("reference_effort") == "low",
       cfg["levels"]["plus"].get("reference_effort"))
    ok("шкала mimo [None, low, medium, high, max]",
       mimo_scale == [None, "low", "medium", "high", "max"], mimo_scale)
    ok("семейство по имени модели",
       lc.effort_family("quasar-subagent") == "deepseek"
       and lc.effort_family("quasar-main") == "mimo"
       and lc.effort_family("glm-5.3-flash") is None,
       (lc.effort_family("quasar-subagent"), lc.effort_family("quasar-main"),
        lc.effort_family("glm-5.3-flash"), lc.__file__))
    ok("старт по effort ступени", lc.effort_index(ds_scale, "high") == 2)
    ok("effort вне шкалы модели → None/индекс 0", lc.effort_index(ds_scale, "max") == 0)
    ok("None → индекс 0", lc.effort_index(ds_scale, None) == 0)
    ok("max у mimo → последний индекс", lc.effort_index(mimo_scale, "max") == 4)

    real_shift = lc.systemone_shift
    shift_calls = {"n": 0, "q": [], "scores": []}

    def fake_shift(question, instructions, messages, config, client_kwargs=None):
        shift_calls["n"] += 1
        shift_calls["q"].append(question)
        return shift_calls["scores"].pop(0) if shift_calls["scores"] else None

    lc.systemone_shift = fake_shift
    try:
        # Для многошаговых проверок берём 5-ступенчатую шкалу mimo: у deepseek
        # теперь [None, low, high] и на ней не проверить три сдвига подряд.
        ds_level = {"model": "quasar-main", "provider": "custom"}
        plus_level = {"model": "quasar-main", "provider": "custom",
                      "reference": "quasar-subagent"}

        def state_of(idx=0, shifts=0, seen=0, last=-100, refresh=False):
            return {"tier": "fast", "model": "quasar-main", "idx": idx,
                    "shifts": shifts, "tools_seen": seen, "last_shift_at": last,
                    "fail_streak": 0, "ok_streak": 0, "advisor_refresh_used": refresh}

        def user():
            return [{"role": "user", "content": "#quasar:fast задача"}]

        def fails(n):
            return user() + [{"role": "tool", "content": '{"exit_code": 1, "output": "x"}'}
                             for _ in range(n)]

        def oks(n):
            return user() + [{"role": "tool", "content": '{"exit_code": 0}'} for _ in range(n)]

        def dec(domain="dev", level="fast"):
            return {"level": level, "mode": "none", "source": "jev", "mode_source": "jev",
                    "confidence": 0.5, "domain": domain}

        # (а) UP: 2 сбоя подряд → jev need_deeper ≥ порога → None→low
        c1 = lc.SavantClient(config=cfg, client_kwargs={})
        c1._turn_state["k1"] = state_of()
        d1 = dec()
        shift_calls.update({"n": 0, "q": [], "scores": [0.9]})
        c1._maybe_shift_effort("k1", d1, fails(2), cfg, ds_level)
        ok("UP: 2 сбоя подряд → jev need_deeper",
           shift_calls["n"] == 1 and shift_calls["q"] == ["need_deeper"], shift_calls)
        ok("UP: None→low и запись сдвига в decision",
           c1._turn_state["k1"]["idx"] == 1 and d1.get("effective_effort") == "low"
           and (d1.get("effort_scaling") or {}).get("dir") == "up"
           and (d1.get("effort_scaling") or {}).get("question") == "need_deeper",
           (c1._turn_state["k1"], d1.get("effort_scaling")))
        ok("скейлер не меняет домен и модель",
           d1.get("domain") == "dev" and c1._turn_state["k1"]["model"] == "quasar-main",
           d1)

        # (б) cooldown: новый сбой через 1 тул — jev не зван
        c1._maybe_shift_effort("k1", d1, fails(3), cfg, ds_level)
        ok("cooldown: до shift_cooldown_tools второй сдвиг невозможен",
           shift_calls["n"] == 1 and c1._turn_state["k1"]["idx"] == 1,
           (shift_calls, c1._turn_state["k1"]))

        # (в) после cooldown — второй сдвиг low→medium
        shift_calls["scores"] = [0.9]
        c1._maybe_shift_effort("k1", d1, fails(4), cfg, ds_level)
        ok("после cooldown второй сдвиг проходит",
           c1._turn_state["k1"]["idx"] == 2 and shift_calls["n"] == 2,
           (shift_calls, c1._turn_state["k1"]))

        # (г) лимит max_effort_shifts=3
        shift_calls["scores"] = [0.9]
        c1._maybe_shift_effort("k1", d1, fails(6), cfg, ds_level)
        shift_calls["scores"] = [0.9]
        c1._maybe_shift_effort("k1", d1, fails(8), cfg, ds_level)
        ok("лимит max_effort_shifts=3: третьего сдвига нет",
           c1._turn_state["k1"]["shifts"] == 3 and c1._turn_state["k1"]["idx"] == 3
           and shift_calls["n"] == 3, (shift_calls, c1._turn_state["k1"]))

        # (д) UP при максимуме: сдвига нет, советник сбрасывается ровно один раз
        c2 = lc.SavantClient(config=cfg, client_kwargs={})
        c2._turn_state["k2"] = state_of(idx=4, last=-100)
        c2._advice["k2"] = "старый совет"
        c2._advisor_state["k2"] = {"status": "ok"}
        d2 = dec(level="plus")
        shift_calls.update({"n": 0, "q": [], "scores": [0.9]})
        c2._maybe_shift_effort("k2", d2, fails(2), cfg, plus_level)
        ok("на максимуме: сдвига нет, кэш советника сброшен",
           c2._turn_state["k2"]["idx"] == 4 and "k2" not in c2._advice
           and "k2" not in c2._advisor_state and shift_calls["n"] == 1,
           (c2._turn_state["k2"], list(c2._advice), shift_calls))
        c2._advice["k2"] = "повторный совет"
        c2._advisor_state["k2"] = {"status": "ok"}
        c2._maybe_shift_effort("k2", d2, fails(4), cfg, plus_level)
        ok("второй UP при максимуме: ни jev, ни сброса советника",
           shift_calls["n"] == 1 and c2._advice.get("k2") == "повторный совет",
           (shift_calls, c2._advice))

        # (е) DOWN: 3 чистых подряд → jev is_routine → high→medium
        c3 = lc.SavantClient(config=cfg, client_kwargs={})
        c3._turn_state["k3"] = state_of(idx=3, last=-100)
        d3 = dec()
        shift_calls.update({"n": 0, "q": [], "scores": [0.85]})
        c3._maybe_shift_effort("k3", d3, oks(3), cfg, ds_level)
        ok("DOWN: 3 чистых подряд → is_routine, high→medium",
           c3._turn_state["k3"]["idx"] == 2 and shift_calls["q"] == ["is_routine"]
           and (d3.get("effort_scaling") or {}).get("dir") == "down",
           (shift_calls, c3._turn_state["k3"], d3.get("effort_scaling")))

        # (ж) DOWN с effort=None (пол) — jev не зван
        c4 = lc.SavantClient(config=cfg, client_kwargs={})
        c4._turn_state["k4"] = state_of(idx=0, last=-100)
        d4 = dec()
        shift_calls.update({"n": 0, "q": [], "scores": [0.99]})
        c4._maybe_shift_effort("k4", d4, oks(3), cfg, ds_level)
        ok("на None DOWN не срабатывает и jev не зван",
           shift_calls["n"] == 0 and c4._turn_state["k4"]["idx"] == 0,
           (shift_calls, c4._turn_state["k4"]))

        # (з) jev не ответил → сдвига нет, ход не падает
        c5 = lc.SavantClient(config=cfg, client_kwargs={})
        c5._turn_state["k5"] = state_of(last=-100)
        d5 = dec()
        shift_calls.update({"n": 0, "q": [], "scores": [None]})
        c5._maybe_shift_effort("k5", d5, fails(2), cfg, ds_level)
        ok("jev не ответил → сдвига нет",
           c5._turn_state["k5"]["idx"] == 0 and not d5.get("effort_scaling"),
           (shift_calls, c5._turn_state["k5"]))

        # (и) выключенный скейлинг
        cfg_off = dict(cfg, effort_scaling_enabled=False)
        c6 = lc.SavantClient(config=cfg_off, client_kwargs={})
        c6._turn_state["k6"] = state_of(last=-100)
        d6 = dec()
        shift_calls.update({"n": 0, "q": [], "scores": [0.9]})
        c6._maybe_shift_effort("k6", d6, fails(2), cfg_off, ds_level)
        ok("effort_scaling_enabled=false ничего не делает",
           c6._turn_state["k6"]["idx"] == 0 and shift_calls["n"] == 0,
           (shift_calls, c6._turn_state["k6"]))

        # (к) фактические kwargs и бейдж после сдвига
        shift_calls.update({"n": 0, "q": [], "scores": [0.9]})
        captured_shift: dict = {}

        def fake_forward_shift(self, kw, config, model, level):
            captured_shift.clear()
            captured_shift.update(kw)
            captured_shift["model"] = model
            return EffortResp()

        real_forward_shift = lc.SavantClient._forward
        lc.SavantClient._forward = fake_forward_shift
        try:
            c7 = lc.SavantClient(config=cfg, client_kwargs={})
            resp7 = c7.create({"model": lc.MAIN_ID, "messages": fails(2), "stream": False})
        finally:
            lc.SavantClient._forward = real_forward_shift
        ok("после сдвига в kwargs main уходит reasoning_effort=low",
           captured_shift.get("reasoning_effort") == "low", captured_shift.get("reasoning_effort"))
        ok("модель в ходе осталась той же",
           captured_shift.get("model") == "quasar-subagent", captured_shift.get("model"))
        badge7 = resp7.choices[0].message.content or ""
        ok("бейдж несёт домен и сдвиг effort",
           "[quasar: dev/fast" in badge7 and "effort: auto→low" in badge7
           and "shift=jev(0.90)" in badge7, badge7)
    finally:
        lc.systemone_shift = real_shift

    print("== советник: wall-clock отсечка стрима")
    import time as _time

    class TrackedStream:
        def __init__(self, gen):
            self.gen = gen
            self.closed = False

        def __iter__(self):
            return self.gen

        def close(self):
            self.closed = True
            self.gen.close()

    fast_level = {"model": "quasar-subagent", "provider": "custom",
                  "reference": "quasar-subagent", "reference_effort": "low",
                  "reference_timeout": 0.05, "advisor_max_chars": 4000,
                  "advisor_max_tokens": 1500, "advisor_prompt": "advisor_short.md"}

    def text_then_silence():
        yield _AdvChunk("Совет по задаче один")
        _time.sleep(0.25)
        yield _AdvChunk(" и хвост, который уже не нужен")

    stream_cut = TrackedStream(text_then_silence())
    c_cut = lc.SavantClient(config=cfg, client_kwargs={})
    c_cut._forward = lambda kw, config, model, level: stream_cut
    cut_result = c_cut._reference({"messages": [{"role": "user", "content": "задача"}]},
                                  cfg, fast_level, key="t-cut")
    st_cut = c_cut._advisor_state["t-cut"]
    ok("wall-clock: обрезка по таймауту → truncated с маркером",
       st_cut.get("status") == "truncated" and "[truncated]" in cut_result
       and "хвост, который" not in cut_result, (st_cut.get("status"), cut_result))
    ok("wall-clock: стрим закрыт", stream_cut.closed is True, stream_cut.closed)

    def silence_then_text():
        _time.sleep(0.25)
        yield _AdvChunk("совет пришёл слишком поздно")

    stream_late = TrackedStream(silence_then_text())
    c_late = lc.SavantClient(config=cfg, client_kwargs={})
    c_late._forward = lambda kw, config, model, level: stream_late
    late_result = c_late._reference({"messages": [{"role": "user", "content": "задача"}]},
                                    cfg, fast_level, key="t-late")
    st_late = c_late._advisor_state["t-late"]
    ok("wall-clock: текста нет → fallback, ход идёт без совета",
       late_result == "" and st_late.get("status") == "fallback"
       and "wall-clock" in str(st_late.get("error")), (late_result, st_late))
    ok("wall-clock: и тут стрим закрыт", stream_late.closed is True, stream_late.closed)

    print("== картинки не уходят в jev и в советника")
    big_data_url = "data:image/png;base64," + "A" * 120000
    img_msgs = [{"role": "user", "content": [
        {"type": "text", "text": "#quasar:fast что на скрине?"},
        {"type": "image_url", "image_url": {"url": big_data_url}}]}]
    jev_payload = lc._router_payload(img_msgs, cfg)
    ok("jev: base64 отсутствует в payload",
       "data:image" not in jev_payload and "AAAA" not in jev_payload, jev_payload[:120])
    ok("jev: стоит маркер [image attached]", lc.IMAGE_MARKER in jev_payload, jev_payload[:120])
    adv_msgs = lc.advisor_messages(img_msgs, lc.ADVISOR_PROMPT)
    adv_flat = json.dumps(adv_msgs, ensure_ascii=False)
    ok("советник: base64 отсутствует",
       "data:image" not in adv_flat and "AAAA" not in adv_flat, adv_flat[:120])
    ok("советник: стоит маркер [image attached]", lc.IMAGE_MARKER in adv_flat)

    captured_img: dict = {}

    def fake_forward_img(self, kw, config, model, level):
        captured_img.clear()
        captured_img.update(kw)
        return EffortResp()

    real_forward_img = lc.SavantClient._forward
    lc.SavantClient._forward = fake_forward_img
    try:
        c_img = lc.SavantClient(config=cfg, client_kwargs={})
        c_img.create({"model": lc.MAIN_ID, "messages": img_msgs, "stream": False})
    finally:
        lc.SavantClient._forward = real_forward_img
    ok("main: картинка остаётся в запросе основной модели",
       "AAAA" in json.dumps(captured_img.get("messages"), ensure_ascii=False))
    ok("main: маркер совета при этом не подмешан",
       lc.IMAGE_MARKER not in json.dumps(captured_img.get("messages"), ensure_ascii=False))

    print("== обычные ходы без штрафов даже на >300k")
    # Живая проба 19.12: custom принимает presence/frequency_penalty у mimo,
    # но в обычный ход они НЕ уходят — чистый дефолт, KV-кэш и качество не трогаем.
    # Штрафы добавляет только запрос ретрая при петле (см. ниже).
    captured_heavy: dict = {}

    def fake_forward_heavy(self, kw, config, model, level):
        captured_heavy.clear()
        captured_heavy.update(kw)
        return FakeResp()

    real_forward_heavy = lc.SavantClient._forward
    lc.SavantClient._forward = fake_forward_heavy
    try:
        c_heavy = lc.SavantClient(config=cfg, client_kwargs={})
        c_heavy.create({"model": lc.MAIN_ID,
                        "messages": [{"role": "user", "content": "х" * (400000 * 4)}],
                        "stream": False})
    finally:
        lc.SavantClient._forward = real_forward_heavy
    ok("тяжёлый вход (1.6 млн симв.): штрафов нет",
       "presence_penalty" not in captured_heavy
       and "frequency_penalty" not in captured_heavy, sorted(captured_heavy))
    ok("конфиг: блока heavy_context больше нет, штрафы только в runaway_retry",
       "heavy_context" not in cfg
       and cfg["runaway_retry"]["presence_penalty"] == 0.2
       and cfg["runaway_retry"]["frequency_penalty"] == 0.2
       and "fallback_model" not in cfg["runaway_retry"], cfg.get("runaway_retry"))

    print("== guard от петли reasoning")

    class _Delta:
        """Дельта чанка: атрибуты экземпляра, чтобы deepcopy копировал их по-настоящему."""

        def __init__(self, reasoning: str | None = None, content: str | None = None) -> None:
            self.reasoning_content = reasoning
            self.content = content
            self.tool_calls = None

    class _Choice:
        def __init__(self, delta: _Delta) -> None:
            self.delta = delta

    class _RC:
        """Чанк только с reasoning."""

        def __init__(self, text: str) -> None:
            self.choices = [_Choice(_Delta(reasoning=text))]

    class _CC:
        """Чанк с контентом."""

        def __init__(self, text: str) -> None:
            self.choices = [_Choice(_Delta(content=text))]

    loop_unit = "повторяющийся фрагмент логики "  # 30 символов, точный эхо-цикл

    def _loop_stream(times: int = 300):
        return (_RC(loop_unit) for _ in range(times))

    clean_text = "обычное рассуждение без петли " * 3
    retry_clean = {"n": 0}

    def _no_retry():
        retry_clean["n"] += 1
        return iter([])

    out_clean = list(lc.runaway_guard_stream(
        iter([_RC(clean_text), _CC("ответ")]), _no_retry, hold_chars=50, max_retries=1))
    ok("guard: чистый стрим без ретраев", retry_clean["n"] == 0, retry_clean)
    ok("guard: хвост отдан, текст не потерян",
       "".join(lc._reasoning_of(c) for c in out_clean) == clean_text,
       repr("".join(lc._reasoning_of(c) for c in out_clean)))

    retry_calls = {"n": 0}
    trace_rp = {"main": {}}

    def _retry_factory():
        retry_calls["n"] += 1
        return iter([_RC("чистое рассуждение после ретрая"), _CC("итог")])

    out_loop = list(lc.runaway_guard_stream(
        _loop_stream(), _retry_factory, hold_chars=3000, max_retries=1,
        trace=trace_rp, retry_note={"model": "quasar-main", "presence_penalty": 0.2}))
    ok("guard: петля поймана, ретрай ровно один", retry_calls["n"] == 1, retry_calls)
    ok("guard: петля не ушла ядру",
       not any(loop_unit in (lc._reasoning_of(c) or "") for c in out_loop))
    ok("guard: после ретрая поток чист",
       "чистое рассуждение после ретрая" in "".join(lc._reasoning_of(c) for c in out_loop))
    ok("guard: ретрай записан в трейс (модель + штрафы)",
       (trace_rp["main"].get("runaway_retry") or {}).get("model") == "quasar-main"
       and trace_rp["main"]["runaway_retry"].get("presence_penalty") == 0.2
       and trace_rp["main"]["runaway_retry"].get("attempt") == 1, trace_rp)

    retry_twice = {"n": 0}

    def _retry_always_loop():
        retry_twice["n"] += 1
        return _loop_stream()

    out_twice = list(lc.runaway_guard_stream(
        _loop_stream(), _retry_always_loop, hold_chars=3000, max_retries=1))
    ok("guard: после повторной петли новых ретраев нет", retry_twice["n"] == 1, retry_twice)
    ok("guard: и после ретрая петля не ушла ядру",
       not any(loop_unit in (lc._reasoning_of(c) or "") for c in out_twice))

    retry_blocked = {"n": 0}

    def _retry_blocked():
        retry_blocked["n"] += 1
        return iter([_RC("не должен появиться")])

    # Контент уже ушёл downstream → ретрай запрещён: два ответа не склеиваем.
    stream_blocked = iter([_CC("первый кусок текста")] + [_RC(loop_unit)] * 300)
    out_blocked = list(lc.runaway_guard_stream(
        stream_blocked, _retry_blocked, hold_chars=3000, max_retries=1))
    ok("content уже ушёл → ретрай заблокирован", retry_blocked["n"] == 0, retry_blocked)
    ok("петля не ушла ядру и в этом случае",
       not any(loop_unit in (lc._reasoning_of(c) or "") for c in out_blocked))
    ok("отданный контент дошёл", any(getattr(c.choices[0].delta, "content", None)
                                     for c in out_blocked))

    print("== guard в create(): ретрай на той же модели со штрафами")
    forward_calls: list = []

    def fake_forward_loop(self, kw, config, model, level):
        forward_calls.append((model, dict(kw)))
        if model != "quasar-main":
            return iter([_CC("совет")])  # советник (deepseek)
        # Первая main-попытка закручивается в петлю, ретрай — чистый.
        if any(m == "quasar-main" for m, _ in forward_calls[:-1]):
            return iter([_RC("спокойное рассуждение"), _CC("готово")])
        return _loop_stream()

    real_forward_loop = lc.SavantClient._forward
    lc.SavantClient._forward = fake_forward_loop
    try:
        c_loop = lc.SavantClient(config=cfg, client_kwargs={})
        res_loop = c_loop.create({"model": lc.MAIN_ID,
                                  "messages": [{"role": "user", "content": "задача"}],
                                  "stream": True})
        chunks_loop = list(res_loop)
        first_n = len(forward_calls)
        res_next = c_loop.create({"model": lc.MAIN_ID,
                                  "messages": [{"role": "user", "content": "задача продолжение"}],
                                  "stream": True})
        list(res_next)
    finally:
        lc.SavantClient._forward = real_forward_loop
    calls_first = forward_calls[:first_n]
    calls_next = forward_calls[first_n:]
    mimo_first = [kw for m, kw in calls_first if m == "quasar-main"]
    ok("create: ретрай на ТОЙ ЖЕ main-модели (KV-кэш не теряем)",
       len(mimo_first) == 2, [m for m, _ in calls_first])
    ok("create: первый main-запрос без штрафов",
       bool(mimo_first) and "presence_penalty" not in mimo_first[0]
       and "frequency_penalty" not in mimo_first[0],
       sorted(mimo_first[0]) if mimo_first else None)
    ok("create: штрафы ровно на запросе ретрая",
       len(mimo_first) == 2 and mimo_first[1].get("presence_penalty") == 0.2
       and mimo_first[1].get("frequency_penalty") == 0.2,
       sorted(mimo_first[1]) if len(mimo_first) > 1 else None)
    ok("create: следующий вызов снова без штрафов (не sticky)",
       bool(calls_next) and all("presence_penalty" not in kw for _, kw in calls_next),
       [(m, sorted(kw)) for m, kw in calls_next][-1:])
    ok("create: ядро не получило петлю",
       not any(loop_unit in (lc._reasoning_of(c) or "") for c in chunks_loop))
    joined_content = "".join(str(getattr(c.choices[0].delta, "content", "") or "")
                             for c in chunks_loop)
    ok("create: ответ после ретрая дошёл", "готово" in joined_content, joined_content[:200])

    print()
    if FAILURES:
        print(f"ИТОГ: {len(FAILURES)} провалено: {', '.join(FAILURES)}")
        return 1
    print("ИТОГ: все проверки прошли")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
