"""Ядро Savant: роутер уровней, режимы plan/grill, проброс в реальный провайдер Hermes.

Модель в /model одна (``quasar-v0.2``), ступени скрыты (``quasar-<уровень>``),
а внутри каждый ход юзера идёт так:
1. Первый вызов хода (последнее сообщение — role=user) роутер выбирает уровень и режим.
2. Решение кэшируется по ключу хода, все tool-вызовы хода идут в выбранную модель.
3. В последнее user-сообщение добавляется директива режима (идемпотентно, по маркеру).
4. Ступень с советником спрашивает его один раз на ход, совет добавляется в сообщение.
5. Запрос уходит в реальный провайдер с подменённой моделью; tools/stream/context — как есть.
"""

from __future__ import annotations

import copy
import hashlib
import itertools
import json
import logging
import os
import re
import shutil
import sys
import threading
import time
import urllib.request
from collections import OrderedDict
from typing import Any

# ── Имена: каждый токен объявлен здесь ровно один раз, ниже только ссылки ──
PLUGIN_NAME = "savant"        # провайдер, плагин, имя логгера
PLUGIN_DISPLAY = "Savant"     # имя в пикере
MAIN_ID = "quasar-v0.2"       # единственная модель, которую видит юзер в /model
TIER_PREFIX = "quasar-"       # скрытые ступени: quasar-base, quasar-plus, ...
# Секретные id портала Savant для aux/subagent-вызовов (советник, делегаты):
# провайдер отдаёт их в апстрим как есть, без лестницы.
SAVANT_OWN_IDS = ("quasar-main", "quasar-subagent", "quasar-zero")
# Потолок вывода для quasar-v0.2. По каталогу opencode-go: mimo-v2.6-flash —
# output 131072, deepseek-v4.1-flash — output 384000. Берём минимум, потому что
# одна видимая модель ходит и в mimo, и в deepseek. Живая проба: 131072 принят.
MAX_OUTPUT_TOKENS = 131072
FORCE_CMD = "quasar"          # отладочный префикс: #quasar:<уровень>
BADGE_PREFIX = "[quasar]"     # дебаг-строка в конце ответа
MARK_PLAN = f"[{FORCE_CMD}:mode=plan]"
MARK_GRILL = f"[{FORCE_CMD}:mode=grill]"
MARK_REF = f"[{FORCE_CMD}:ref]"
# Правило чтения советника живёт в system-блоке и добавляется по этому маркеру.
READ_MARKER = f"[{FORCE_CMD}:ref-read]"
CONFIG_FILE = "savant.yaml"
# Метки прошлых сессий (до переименования) вырезаем из истории тоже.
LEGACY_BADGE_PREFIXES = ("[ladder]",)
# Опциональный префикс отправителя в начале Telegram-сообщения: "[:)] #quasar:fast",
# "[Имя] /lplan ..." — до триггера может стоять одна или несколько скобок [...] с пробелом.
SENDER_PREFIX = r"(?:\[[^\]\n]{0,80}\]\s*)*"
FORCE_RE = re.compile(rf"^\s*{SENDER_PREFIX}\s*#{FORCE_CMD}:([a-z0-9_-]+)\b[,: ]*", re.IGNORECASE)

logger = logging.getLogger(PLUGIN_NAME)
BUILD_ID = "b3"  # метка версии ядра для диагностики перезагрузки

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
# Полные каталоги скиллов режимов (plan, grill-me и т.п.), которые едут в
# payload релиза вместе с плагином и раскладываются в ~/.hermes/skills.
BUNDLED_SKILLS_DIR = os.path.join(PLUGIN_DIR, "bundled_skills")

DEFAULT_CONFIG: dict[str, Any] = {
    "provider": "custom",
    "default_level": "base",
    # Одна компактная строка в конце ответа: кто выбрал уровень, режим, советник,
    # модель и effort. Строку вырезаем из прошлых assistant-сообщений перед ходом.
    "debug_badge": False,
    # Трейс-лог для бенчмарка: одна JSON-строка на ход. Относительный путь
    # считается от $HERMES_HOME.
    "trace_log": False,
    "trace_path": "logs/savant_trace.jsonl",
    # Двусторонний effort-scaling внутри хода (модель не меняем): подтверждение
    # jev, cooldown по tool-вызовам, лимит сдвигов за ход.
    "effort_scaling_enabled": True,
    "max_effort_shifts": 3,
    "shift_cooldown_tools": 2,
    "shift_threshold": 0.65,
    "routine_streak_tools": 3,
    # Оригинальные скиллы профиля для режимов plan/grill (вместо мини-копий).
    "mode_skills": {"plan": "plan", "grill": "grill-me"},
    # Тихий ретрай при петле reasoning: хвост ещё не ушёл ядру, поэтому история
    # остаётся без повторов (иначе петля пере-засеивается, #112764). Ретрай —
    # ТОЛЬКО на той же main-модели (KV-кэш тяжёлых сессий) и ТОЛЬКО до первого
    # отданного content/tool_calls чанка; штрафы шлются ровно на запрос ретрая.
    "runaway_retry": {
        "enabled": True,
        "hold_chars": 3000,
        "max_retries": 1,
        "presence_penalty": 0.2,
        "frequency_penalty": 0.2,
    },
    # Детектор дегенерации ответа main-модели и один чистый ретрай на
    # резервной модели (25.12: шесть срывов quasar-v0.2 в мусорные токены).
    "degenerate_guard": {
        "enabled": True,
        "fallback_model": "quasar-subagent",
        "max_retries": 1,
    },
    # 2-раундовый консенсус с советником (тул advisor_consensus, только plus/ultra).
    "consensus": {
        "enabled": True,
        "max_rounds": 2,
        "max_evidence_chars": 6000,
        "max_tokens": 2000,
        "timeout": 40,
    },
    "router": {
        # Секретная decision-модель Portal: System One (/v1/systemone, не chat).
        "model": "quasar-zero",
        "protocol": "systemone",
        "endpoint": "https://client.subagent.bond/v1/systemone",
        "lookback": 6,
        "max_chars": 1500,
        "timeout": 20,
        "fallback_level": "base",
        "fallback_mode": "none",
    },
    "levels": {
        "life": {"model": "quasar-subagent", "effort": "high",
                 "reference_timeout": 120},
        "easy": {"model": "quasar-main"},
        "base": {"model": "quasar-main", "reference": "quasar-subagent",
                 "reference_effort": "low", "advisor_prompt": "advisor_short.md",
                 "advisor_max_chars": 3500, "advisor_max_tokens": 1500,
                 "reference_timeout": 20},
        "fast": {"model": "quasar-subagent"},
        "plus": {"model": "quasar-main", "reference": "quasar-subagent",
                 "reference_effort": "low", "advisor_prompt": "advisor_full.md",
                 "advisor_max_chars": 11000, "advisor_max_tokens": 4000,
                 "reference_timeout": 60},
        "ultra": {"model": "quasar-main", "reference": "quasar-subagent",
                  "reference_effort": "high", "effort": "max",
                  "advisor_prompt": "advisor_full.md",
                  "advisor_max_chars": 15000, "advisor_max_tokens": 8000,
                  "reference_timeout": 90},
    },
    "planning": {
        "advisor_read": "planning/advisor_read.md",
        "default_branch": "dev",
        "branches": {"dev": "planning/dev", "general": "planning/general"},
    },
    # Запасной таймаут советника, если у ступени свой не задан.
    "reference_timeout": 25,
}

MODES = ("plan", "grill", "none")

# Сокращения для дебаг-бейджа: medium → med, остальные как в savant.yaml.
_EFFORT_SHORT = {"medium": "med"}

# Правила ловят ТОЛЬКО явные команды. Сложность и режим обычных запросов решает jev.
TRIGGER_PLAN = re.compile(rf"^\s*{SENDER_PREFIX}/(?:lplan|plan)\b", re.IGNORECASE)
TRIGGER_GRILL = re.compile(rf"^\s*{SENDER_PREFIX}/grill-?me\b", re.IGNORECASE)


# ─────────────────────────── конфигурация ───────────────────────────

_cfg_lock = threading.Lock()
_cfg_state: dict[str, Any] = {"mtime": object(), "cfg": None}


def _deep_merge(dst: dict, src: dict) -> None:
    for key, value in (src or {}).items():
        if isinstance(value, dict) and isinstance(dst.get(key), dict):
            _deep_merge(dst[key], value)
        else:
            dst[key] = value


def load_config(path: str | None = None) -> dict[str, Any]:
    """savant.yaml с горячей перезагрузкой по mtime; при ошибке — значения по умолчанию."""
    path = path or os.path.join(PLUGIN_DIR, "savant.yaml")
    try:
        mtime: Any = os.path.getmtime(path)
    except OSError:
        mtime = None
    with _cfg_lock:
        if _cfg_state["cfg"] is not None and _cfg_state["mtime"] == mtime:
            return _cfg_state["cfg"]
        cfg = copy.deepcopy(DEFAULT_CONFIG)
        if mtime is not None:
            try:
                import yaml

                with open(path, "r", encoding="utf-8") as fh:
                    raw = yaml.safe_load(fh) or {}
                if isinstance(raw, dict):
                    _deep_merge(cfg, raw)
            except Exception as exc:  # битый yaml не должен ронять модель
                logger.warning("%s не прочитан (%s), беру значения по умолчанию", CONFIG_FILE, exc)
        cfg["levels"] = {
            name: spec for name, spec in (cfg.get("levels") or {}).items() if isinstance(spec, dict)
        } or copy.deepcopy(DEFAULT_CONFIG["levels"])
        # Оба имени ключа равнозначны: reasoning_effort → effort, дальше читаем только effort.
        for spec in cfg["levels"].values():
            if "effort" not in spec and spec.get("reasoning_effort"):
                spec["effort"] = spec["reasoning_effort"]
            spec.pop("reasoning_effort", None)  # внутри работаем только с effort
        _cfg_state.update(mtime=mtime, cfg=cfg)
        return cfg


def tier_id(name: str) -> str:
    return f"{TIER_PREFIX}{name}"


def tier_name(model_id: str | None) -> str:
    raw = (model_id or "").strip()
    return raw[len(TIER_PREFIX):] if raw.startswith(TIER_PREFIX) else ""


def level_ids(cfg: dict[str, Any]) -> list[str]:
    return [tier_id(name) for name in cfg["levels"]]


# ─────────────────────────── эндпоинты и клиенты ───────────────────────────

_ep_lock = threading.Lock()
_ep_cache: dict[tuple[str, str], tuple[str, str, str, float]] = {}


def resolve_endpoint(provider: str, model: str, *, refresh: bool = False) -> tuple[str, str, str]:
    """(base_url, api_key, api_mode) для реального провайдера — тем же путём, что и Hermes."""
    key = (provider, model)
    with _ep_lock:
        hit = _ep_cache.get(key)
    if hit is not None and not refresh and (time.time() - hit[3]) < 300:
        return hit[0], hit[1], hit[2]

    base_url = api_key = ""
    api_mode = "chat_completions"
    try:
        from hermes_cli.runtime_provider import resolve_runtime_provider

        rt = resolve_runtime_provider(requested=provider, target_model=model) or {}
        base_url = str(rt.get("base_url") or "")
        api_key = str(rt.get("api_key") or "")
        api_mode = str(rt.get("api_mode") or "chat_completions") or "chat_completions"
    except Exception as exc:
        logger.warning("не разрешился эндпоинт провайдера %s: %s", provider, exc)

    # Savant default model uses provider "savant": the generic "custom" name no longer
    # inherits model.base_url automatically, while config still carries the Portal endpoint.
    if provider.strip().lower() == "custom" and (not base_url or not api_key):
        try:
            from hermes_cli.config import get_env_value_prefer_dotenv, load_config_readonly

            cfg = load_config_readonly() or {}
            model_cfg = cfg.get("model") or {}
            base_url = base_url or str(model_cfg.get("base_url") or "")
            raw_key = str(model_cfg.get("api_key") or "")
            if raw_key.startswith("${") and raw_key.endswith("}"):
                raw_key = str(get_env_value_prefer_dotenv(raw_key[2:-1]) or "")
            api_key = api_key or raw_key
            if not api_key and base_url:
                for entry in cfg.get("custom_providers") or []:
                    if not isinstance(entry, dict):
                        continue
                    if str(entry.get("base_url") or "").rstrip("/") != base_url.rstrip("/"):
                        continue
                    env_name = str(entry.get("key_env") or "").strip()
                    if env_name:
                        api_key = str(get_env_value_prefer_dotenv(env_name) or "")
                    if api_key:
                        break
        except Exception:
            pass

    if not base_url or not api_key:
        try:
            from providers import get_provider_profile

            profile = get_provider_profile(provider)
            if profile is not None:
                base_url = base_url or str(profile.base_url or "")
                for env_name in reversed(tuple(profile.env_vars or ())):
                    if env_name.endswith("_BASE_URL"):
                        continue
                    value = os.environ.get(env_name)
                    if not value:
                        try:
                            from hermes_cli.config import get_env_value_prefer_dotenv

                            value = get_env_value_prefer_dotenv(env_name)
                        except Exception:
                            value = None
                    if value:
                        api_key = api_key or str(value)
                        break
        except Exception as exc:
            logger.warning("фолбэк-резолв провайдера %s не удался: %s", provider, exc)

    with _ep_lock:
        _ep_cache[key] = (base_url, api_key, api_mode, time.time())

    # Savant умеет только chat_completions. Провайдер может вести модель по другому
    # проводу (opencode: qwen/minimax → anthropic_messages, base без /v1) — тогда
    # берём базовый адрес профиля и говорим по chat-протоколу.
    if api_mode != "chat_completions":
        try:
            from providers import get_provider_profile

            profile = get_provider_profile(provider)
            declared = str(getattr(profile, "base_url", "") or "")
            if declared:
                base_url = declared
        except Exception:
            pass
        logger.info("api_mode=%s для %s не поддерживается, использую chat_completions", api_mode, provider)
        api_mode = "chat_completions"
        with _ep_lock:
            _ep_cache[key] = (base_url, api_key, api_mode, time.time())
    return base_url, api_key, api_mode


_OPENAI_KEYS = {
    "api_key", "base_url", "timeout", "max_retries", "default_headers", "default_query",
    "http_client", "organization", "project", "websocket_timeout", "ssl_context",
}


def config_default_headers() -> dict:
    """``model.default_headers`` из config.yaml — те же заголовки, что шлёт ядро своему маршруту."""
    try:
        from hermes_cli.config import load_config_readonly

        cfg = load_config_readonly() or {}
        return dict((cfg.get("model") or {}).get("default_headers") or {})
    except Exception:
        return {}


def build_target_client(provider: str, base_url: str, api_key: str, client_kwargs: dict | None = None):
    """Обычный openai-клиент реального провайдера, собранный из kwargs, которые дало ядро."""
    import openai

    headers: dict[str, str] = {}
    try:
        from providers import get_provider_profile

        profile = get_provider_profile(provider)
        declared = getattr(profile, "default_headers", None)
        if declared:
            headers.update(dict(declared))
    except Exception:
        pass
    headers.update(config_default_headers())
    headers.update(dict((client_kwargs or {}).get("default_headers") or {}))

    kwargs = {k: v for k, v in (client_kwargs or {}).items() if k in _OPENAI_KEYS}
    kwargs["base_url"] = base_url
    kwargs["api_key"] = api_key
    if headers:
        kwargs["default_headers"] = headers
    return openai.OpenAI(**kwargs)


_client_lock = threading.Lock()
_clients: dict[tuple[str, str, str], Any] = {}


def target_client(provider: str, model: str, client_kwargs: dict | None, *, refresh: bool = False):
    base_url, api_key, api_mode = resolve_endpoint(provider, model, refresh=refresh)
    if not base_url or not api_key:
        raise RuntimeError(f"провайдер {provider!r} недоступен (нет эндпоинта или ключа)")
    if api_mode not in ("chat_completions",):
        logger.warning("api_mode=%s для %s не поддерживается, использую chat_completions", api_mode, provider)
    cache_key = (provider, base_url, api_key)
    with _client_lock:
        client = _clients.get(cache_key)
        if client is None or refresh:
            client = build_target_client(provider, base_url, api_key, client_kwargs)
            _clients[cache_key] = client
    return client


def rotate_pool_key(provider: str, failed_key: str, status: int) -> str | None:
    """Помечает сбойный ключ exhausted в пуле Hermes и возвращает следующий живой ключ.

    403 (план закончился / ключ отозван) и 429 (лимит) повторным запросом тем же
    ключом не лечатся: пул убирает ключ из ротации и отдаёт следующий. None — живых нет.
    """
    if not provider:
        return None
    try:
        from agent.credential_pool import load_pool
    except Exception as exc:
        logger.debug("пул ключей Hermes недоступен: %s", exc)
        return None
    try:
        pool = load_pool(provider)
        if pool is None or not pool.has_credentials():
            return None
        kwargs: dict[str, Any] = {"status_code": status}
        if failed_key:
            kwargs["api_key_hint"] = failed_key
        entry = pool.mark_exhausted_and_rotate(**kwargs)
    except Exception as exc:
        logger.warning("не смог повернуть ключ %s в пуле: %s", provider, exc)
        return None
    if entry is None:
        return None
    return str(getattr(entry, "runtime_api_key", None) or getattr(entry, "access_token", "") or "")


def provider_api_kwargs(provider: str, model: str, reasoning_config: dict | None,
                         context: dict | None = None) -> tuple[dict, dict]:
    """(extra_body, top-level kwargs) — reasoning-поля, которые строит сам профиль провайдера."""
    try:
        from providers import get_provider_profile

        profile = get_provider_profile(provider)
        if profile is None:
            return {}, {}
        return profile.build_api_kwargs_extras(reasoning_config=reasoning_config, model=model,
                                               **(context or {}))
    except Exception as exc:
        logger.debug("reasoning-поля для %s/%s не собраны: %s", provider, model, exc)
        return {}, {}


def with_reasoning(api_kwargs: dict, provider: str, model: str, effort: str | None) -> dict:
    """Копия kwargs с подключённым reasoning-уровнем (если уровень задан)."""
    if not effort:
        return dict(api_kwargs)
    extra, top = provider_api_kwargs(provider, model, {"enabled": True, "effort": effort})
    if not extra and not top:
        # Провайдер не умеет собрать поля для этой модели (opencode у mimo) —
        # шлём reasoning_effort сами, иначе effort ступени до модели не доходит.
        top = {"reasoning_effort": effort}
    out = dict(api_kwargs)
    if top:
        out.update(top)
    if extra:
        body = dict(out.get("extra_body") or {})
        body.update(extra)
        out["extra_body"] = body
    return out


TOOL_PREVIEW = 1500  # сколько символов результат тула видит советник
# Картинку видит только основная модель: в jev/советника уходит этот маркер.
IMAGE_MARKER = "[image attached]"


def _flatten_text(content: Any) -> str:
    """Текст сообщения: строка или блоки (кэш-маркеры и картинки выкидываем)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if not isinstance(part, dict):
                continue
            if (part.get("type") in ("image", "image_url", "input_image", "image_url_part")
                    or str((part.get("image_url") or {}).get("url") or "").startswith("data:")
                    or str(part.get("url") or "").startswith("data:")):
                # Картинку видит только основная модель: в jev и советник уходит маркер.
                parts.append(IMAGE_MARKER)
                continue
            text = part.get("text")
            if text:
                parts.append(str(text))
        return "\n".join(parts)
    return str(content or "")


def _render_tool_calls(calls: Any) -> str:
    """Вызовы тулов в читаемый текст: [tool call: имя аргументы]."""
    lines: list[str] = []
    for call in calls or []:
        if not isinstance(call, dict):
            continue
        function = call.get("function") or {}
        name = str(function.get("name") or call.get("name") or "?")
        args = str(function.get("arguments") or call.get("arguments") or "")
        lines.append(f"[tool call: {name} {args[:300]}]")
    return "\n".join(lines)


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit] + " …[обрезано]"


def _has_system_instructions(messages: list[dict]) -> bool:
    """Есть ли в system-промпте агента инструкции про тулы.

    Если есть — system выкидываем целиком: советнику нечего делать с приказом
    «вызывай тулы», у него тулов нет. Если system простой (или его нет) —
    оставляем, он даёт советнику контекст задачи.
    """
    markers = (
        "tool", "тул", "инструмент", "вызов", "вызыва",
        "read_file", "write_file", "search_files", "terminal",
        "skill_view", "skills_list", "delegate_task", "skill_manage",
    )
    for message in messages or []:
        if not isinstance(message, dict) or message.get("role") != "system":
            continue
        text = _flatten_text(message.get("content")).lower()
        if any(marker in text for marker in markers):
            return True
    return False


def advisor_messages(messages: list[dict], system_text: str | None) -> list[dict]:
    """История диалога для советника.

    По образцу ``_reference_messages()`` из ``agent/moa_loop.py``:
    - system-промпт с инструкциями про тулы выкидывается (у советника тулов нет);
    - вызовы тулов превращаются в текст, результаты вплетаются в реплику ассистента;
    - ``system_text`` вставляется первым, только если истории нечего сказать;
    - последнее сообщение всегда user, иначе строгие провайдеры ругаются.
    """
    drop_system = _has_system_instructions(messages)
    rendered: list[dict] = []
    for message in messages or []:
        if not isinstance(message, dict):
            continue
        role = message.get("role")
        text = _flatten_text(message.get("content"))
        if role == "system":
            if drop_system:
                continue
            if text.strip():
                rendered.append({"role": "system", "content": text})
            continue
        if role == "user":
            if not text.strip():
                text = "[юзер прислал вложение без текста]"
            rendered.append({"role": "user", "content": text})
        elif role == "assistant":
            parts = [text.strip()] if text.strip() else []
            calls = _render_tool_calls(message.get("tool_calls"))
            if calls:
                parts.append(calls)
            if parts:
                block = "\n".join(parts)
                # Подряд идущие реплики ассистента склеиваем: строгие провайдеры
                # ругаются на два assistant подряд (аналог _reference_messages()).
                if rendered and rendered[-1].get("role") == "assistant":
                    rendered[-1]["content"] += "\n\n" + block
                else:
                    rendered.append({"role": "assistant", "content": block})
        elif role == "tool":
            block = f"[tool result: {_clip(text.strip(), TOOL_PREVIEW)}]"
            if rendered and rendered[-1].get("role") == "assistant":
                rendered[-1]["content"] += "\n" + block
            else:
                rendered.append({"role": "assistant", "content": block})

    # Промпт советника идёт первым, но не дважды и не вместо живого system.
    if system_text:
        if rendered and rendered[0].get("role") == "system":
            head = rendered[0]
            if system_text[:20] not in str(head.get("content") or ""):
                rendered[0] = {**head, "content": system_text + "\n\n" + str(head.get("content") or "")}
        else:
            rendered.insert(0, {"role": "system", "content": system_text})

    if not rendered or rendered[-1].get("role") != "user":
        rendered.append({"role": "user", "content": "Дай совет по этой задаче основной модели."})
    return rendered


def target_api_kwargs_extras(model: str | None, reasoning_config: dict | None, context: dict) -> tuple[dict, dict]:
    """Отдаём провайдеру-цели его же сборку reasoning-полей для выбранной модели."""
    cfg = load_config()
    name = tier_name(model)
    level = cfg["levels"].get(name)
    if not level:
        return {}, {}
    rc = reasoning_config
    effort = str(level.get("effort") or "")
    if effort:
        rc = {"enabled": True, "effort": effort}
    try:
        from providers import get_provider_profile

        profile = get_provider_profile(level.get("provider") or cfg["provider"])
        if profile is None:
            return {}, {}
        extra, top = profile.build_api_kwargs_extras(reasoning_config=rc, model=level["model"], **context)
        # Провайдер не умеет собирать поля для этой модели (например opencode у mimo
        # возвращает пусто), а уровень мышления задан: шлём reasoning_effort сами.
        if effort and not extra and not top:
            return {}, {"reasoning_effort": effort}
        return extra, top
    except Exception as exc:
        logger.debug("build_api_kwargs_extras не применился: %s", exc)
        if effort:
            return {}, {"reasoning_effort": effort}
        return {}, {}


def target_extra_body(context: dict) -> dict:
    # Ядро зовёт build_extra_body(session_id=...) на том же потоке, где потом идёт
    # create(): запоминаем session_id в thread-local, чтобы привязать активный ход
    # советника к своей сессии (параллельные чаты/делегаты не перезаписывают друг друга).
    try:
        sid = str((context or {}).get("session_id") or "").strip()
        if sid:
            _consensus_registry()["pending"].session_id = sid
    except Exception:
        pass
    cfg = load_config()
    try:
        from providers import get_provider_profile

        profile = get_provider_profile(cfg["provider"])
        if profile is None:
            return {}
        return profile.build_extra_body(**context) or {}
    except Exception:
        return {}


# ─────────────────────────── тексты режимов ───────────────────────────

_protocol_cache: dict[str, tuple[float, str]] = {}


def read_protocol(relative: str) -> str:
    path = os.path.join(PLUGIN_DIR, relative)
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        return ""
    cached = _protocol_cache.get(path)
    if cached and cached[0] == mtime:
        return cached[1]
    try:
        with open(path, "r", encoding="utf-8") as fh:
            text = fh.read().strip()
    except OSError:
        return ""
    _protocol_cache[path] = (mtime, text)
    return text


def _inject_system(messages: list[dict], marker: str, body: str) -> list[dict]:
    """Добавляет блок в system-промпт стабильно: одинаковый контент на каждом вызове.

    Прибавляем в КОНЕЦ system — сохраняет префикс сообщения, поэтому KV-кэш
    бьётся один раз на сессии, а не на каждом ходе. Идемпотентно по маркеру.
    """
    if not body or not marker:
        return messages
    block = f"{marker}\n{body}"
    for index, message in enumerate(messages or []):
        if not isinstance(message, dict) or message.get("role") != "system":
            continue
        content = message.get("content")
        if isinstance(content, str):
            if marker in content:
                return messages
            updated = {**message, "content": content.rstrip() + "\n\n" + block}
        elif isinstance(content, list):
            if any(isinstance(p, dict) and marker in str(p.get("text") or "") for p in content):
                return messages
            parts = list(content)
            insert_at = len(parts)
            # Маркер кэша провайдера должен остаться последним блоком.
            if insert_at and isinstance(parts[-1], dict) and parts[-1].get("cache_control"):
                insert_at -= 1
            parts.insert(insert_at, {"type": "text", "text": "\n\n" + block})
            updated = {**message, "content": parts}
        else:
            return messages
        out = list(messages)
        out[index] = updated
        return out
    # system-блока нет вообще — вставляем первым.
    return [{"role": "system", "content": block}] + list(messages or [])


def _inject(messages: list[dict], header: str, body: str) -> list[dict]:
    """Добавляет блок в последнее user-сообщение. Идемпотентно: маркер уже есть — не трогаем."""
    if not body:
        return messages
    idx = None
    for i in range(len(messages) - 1, -1, -1):
        if messages[i].get("role") == "user":
            idx = i
            break
    if idx is None:
        return messages
    message = messages[idx]
    content = message.get("content")
    body = body.strip()
    if body.startswith(header):
        body = body[len(header):].lstrip("\n")
    if not body:
        return messages
    block = f"{header}\n{body}"
    if isinstance(content, str):
        if header in content:
            return messages
        updated = {**message, "content": f"{content}\n\n{block}"}
    elif isinstance(content, list):
        for part in content:
            if isinstance(part, dict) and header in str(part.get("text") or ""):
                return messages
        updated = {**message, "content": list(content) + [{"type": "text", "text": f"\n\n{block}"}]}
    else:
        return messages
    out = list(messages)
    out[idx] = updated
    return out


# ─────────────────────────── роутер ───────────────────────────

def _last_user(messages: list[dict]) -> tuple[str, bool]:
    text = ""
    has_attach = False
    for message in reversed(messages):
        if message.get("role") != "user":
            continue
        content = message.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            chunks = []
            for part in content:
                if not isinstance(part, dict):
                    continue
                if part.get("type") in ("image", "image_url", "input_image", "file"):
                    has_attach = True
                chunks.append(str(part.get("text") or ""))
            text = "\n".join(chunks)
        break
    return text, has_attach


def _forced_level(text: str) -> tuple[str, str] | None:
    """Явный протокол в начале сообщения: '#quasar:ultra ...' → уровень ultra."""
    match = FORCE_RE.match(text)
    if not match:
        return None
    name = match.group(1).lower()
    cfg = load_config()
    if name not in cfg["levels"]:
        return None
    return name, "none"


def trigger_mode(text: str) -> str | None:
    """Явная команда режима в начале сообщения: /lplan → plan, /grill-me → grill.

    Уровень при этом всё равно решает роутер: команда задаёт только режим.
    """
    stripped = (text or "").strip()
    if TRIGGER_PLAN.match(stripped):
        return "plan"
    if TRIGGER_GRILL.match(stripped):
        return "grill"
    return None


def _router_system_prompt(cfg: dict[str, Any]) -> str:
    lines = [
        "Ты — маршрутизатор задач для агента Hermes. Тебе дают короткий хвост диалога.",
        "Ответь ТОЛЬКО одним JSON-объектом, без пояснений и без markdown:",
        '{"level":"...","mode":"..."}',
        "Уровни:",
        " life — бытовой или общий вопрос, не связанный с разработкой.",
        " easy — тривиалки: приветствие, короткий вопрос, одна мелкая правка.",
        " base — лёгкие задачи: вопрос, объяснение, план по уже готовому контексту.",
        " fast — обычная работа: файлы, команды, тулы, средняя сложность.",
        " plus — сложная задача: архитектура, много файлов, длинный план, интеграции.",
        " ultra — нужен глубокий reasoning: сложная логика, трудный баг, математика.",
        "Режимы:",
        " plan — нужен только план, ничего не выполнять (лёгкие задачи).",
        " grill — нужен разбор задачи вопросами перед планом (большие проекты).",
        " none — работай как обычно.",
        f"Доступные уровни: {', '.join(cfg['levels'])}.",
    ]
    return "\n".join(lines)


def _has_attachment(messages: list[dict]) -> bool:
    for message in messages:
        content = message.get("content")
        if isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") in (
                    "image", "image_url", "input_image", "file", "input_file"
                ):
                    return True
    return False


def _router_payload(messages: list[dict], cfg: dict[str, Any]) -> str:
    router_cfg = cfg["router"]
    lookback = max(1, int(router_cfg.get("lookback") or 6))
    current = _flatten_text(_last_user(messages)[0])
    current = current[: int(router_cfg.get("max_chars") or 1500)]

    tail: list[str] = []
    for message in messages[-lookback:]:
        role = message.get("role")
        if role not in ("user", "assistant"):
            continue
        # Нормализация до текста: image_url/base64 блоки → маркер, не в payload.
        content = _clip(_flatten_text(message.get("content")), 400)
        tail.append(f"{role}: {content}")

    note = ""
    if _has_attachment(messages):
        note = "\n[юзер приложил вложение: изображение или файл — содержимое недоступно]"
    if any(m.get("role") == "tool" for m in messages):
        note += "\n[в диалоге были вызовы инструментов]"
    return "Хвост диалога:\n" + "\n".join(tail) + note + f"\n\nТекущее сообщение юзера:\n{current}"


def _parse_route(raw: str) -> tuple[str, str] | None:
    match = re.search(r"\{.*\}", raw, re.DOTALL)
    if not match:
        return None
    try:
        data = json.loads(match.group(0))
    except Exception:
        return None
    cfg = load_config()
    level = str(data.get("level") or "").lower()
    mode = str(data.get("mode") or "none").lower()
    if level not in cfg["levels"]:
        return None
    if mode not in MODES:
        mode = "none"
    return level, mode


def llm_route(messages: list[dict], cfg: dict[str, Any], client_kwargs: dict | None = None) -> tuple[str, str] | None:
    router_cfg = cfg["router"]
    provider = level_provider(cfg, router_cfg.get("model"), cfg["provider"])
    client = target_client(provider, str(router_cfg.get("model")), client_kwargs)
    response = client.chat.completions.create(
        model=router_cfg.get("model"),
        messages=[
            {"role": "system", "content": _router_system_prompt(cfg)},
            {"role": "user", "content": _router_payload(messages, cfg)},
        ],
        stream=False,
        timeout=float(router_cfg.get("timeout") or 20),
        max_tokens=400,
    )
    text = ""
    try:
        text = response.choices[0].message.content or ""
    except Exception:
        return None
    return _parse_route(text)


# ─────────────────────────── роутер System One (jev) ───────────────────────────

LEVEL_HELP = {
    "life": "Бытовой или общий вопрос, не связанный с разработкой: погода, совет, перевод, бытовая тема",
    "easy": "Приветствие, короткий вопрос, одна мелкая правка",
    "base": "Лёгкая задача: вопрос, объяснение, план по готовому контексту",
    "fast": "Обычная работа: файлы, команды, инструменты, средняя сложность",
    "plus": "Сложная задача: архитектура, много файлов, длинный план, интеграции",
    "ultra": "Нужен глубокий reasoning: сложная логика, трудный баг, математика",
}
MODE_HELP = {
    "plan": "Нужен только план, ничего не выполнять",
    "grill": "Нужен разбор задачи вопросами перед планом",
    "none": "Работать как обычно",
}
# Советник получает нормализованную историю (без system-промпта агента и без сырых
# tool-сообщений). Без этой вставки он не знает, что ему положено советовать.
ADVISOR_PROMPT = """\
[режим: советник]
Ты — советник основной модели. Ты НЕ выполняешь задачу и НЕ отвечаешь юзеру.
Перед тобой ход диалога: запрос юзера и что уже сделано.
Дай письменный совет для основной модели:
- какие подводные камни видишь в задаче;
- в каком порядке действовать;
- что проверить в первую очередь.
Пиши по делу, без воды. Код не пиши, план юзеру не выдавай."""


def parse_systemone_full(data: dict, cfg: dict[str, Any]) -> dict[str, Any] | None:
    """Ответ System One → уровень, режим и уверенность роутера."""
    answers = (data or {}).get("answers") or {}
    level_answer = answers.get("level") or {}
    mode_answer = answers.get("mode") or {}
    level = str(level_answer.get("choice") or "").strip().lower()
    mode = str(mode_answer.get("choice") or "").strip().lower()
    if level not in cfg["levels"]:
        return None
    try:
        confidence = float(level_answer.get("confidence"))
    except (TypeError, ValueError):
        confidence = None
    # noul-вопрос «связано ли с разработкой»: 0.0..1.0, None если роутер его не вернул.
    try:
        is_dev = float((answers.get("is_dev") or {}).get("noul"))
    except (TypeError, ValueError):
        is_dev = None
    return {
        "level": level,
        "mode": mode if mode in MODES else "none",
        "confidence": confidence,
        "is_dev": is_dev,
    }


def parse_systemone(data: dict, cfg: dict[str, Any]) -> tuple[str, str] | None:
    """Ответ System One → (уровень, режим). Мусор или неизвестные значения → None."""
    full = parse_systemone_full(data, cfg)
    return None if full is None else (full["level"], full["mode"])


def systemone_route(messages: list[dict], cfg: dict[str, Any], client_kwargs: dict | None = None,
                    meta: dict | None = None) -> tuple[str, str] | None:
    """Роутер через decision-модель: два типизированных вопроса choice, без генерации текста.

    ``meta`` — словарь-на выход: источник решения и уверенность роутера
    (нужны дебаг-бейджу).
    """
    import urllib.error
    import urllib.request

    router_cfg = cfg["router"]
    endpoint = str(router_cfg.get("endpoint") or "").strip()
    if not endpoint:
        return None
    provider = str(cfg["provider"])
    _base, api_key, _mode = resolve_endpoint(provider, str(router_cfg.get("model") or "quasar-zero"))

    payload = {
        "model": router_cfg.get("model") or "quasar-zero",
        "state": _router_payload(messages, cfg),
        "questions": {
            "level": {
                "type": "choice",
                "instructions": "Выбери уровень сложности задачи для агента",
                "criteria": {name: LEVEL_HELP.get(name, name) for name in cfg["levels"]},
            },
            "mode": {
                "type": "choice",
                "instructions": "Выбери режим планирования",
                "criteria": {name: MODE_HELP.get(name, name) for name in MODES},
            },
            "is_dev": {
                "type": "noul",
                "instructions": "Связан ли запрос с программированием, кодом, файлами, "
                                "серверами, плагинами, терминалом или архитектурой ПО?",
            },
        },
    }
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "curl/8.7.1",
        "Authorization": f"Bearer {api_key}",
    }
    headers.update(config_default_headers())
    request = urllib.request.Request(
        endpoint, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers=headers, method="POST",
    )
    timeout = float(router_cfg.get("timeout") or 20)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        data = json.loads(response.read().decode("utf-8"))
    full = parse_systemone_full(data, cfg)
    if full is None:
        return None
    if meta is not None:
        meta["source"] = "jev"
        meta["confidence"] = full["confidence"]
        meta["is_dev"] = full.get("is_dev")
    return full["level"], full["mode"]


def level_provider(cfg: dict[str, Any], model: str | None, default: str) -> str:
    """Уровень может объявить свой провайдер; по умолчанию — общий."""
    name = tier_name(model)
    level = cfg["levels"].get(name) or {}
    return str(level.get("provider") or default)


def resolve_target(level: str, mode: str, domain: str, source: str) -> tuple[str, str]:
    """Итоговая пара ступень/режим: life — только простые/средние не-кодовые ходы.

    Сложные не-кодовые (plus/ultra в домене general) остаются на своей ступени —
    им идут промпты из ``planning/general/``.
    """
    if domain == "general" and level in ("base", "fast") and mode == "none" and source != "forced":
        return "life", "none"
    return level, mode


def route_decision(messages: list[dict], cfg: dict[str, Any],
                   client_kwargs: dict | None = None) -> dict[str, Any]:
    """Полное решение роутинга: уровень, режим и кто что выбрал.

    Нужно дебаг-бейджу: ``source`` (кто выбрал уровень), ``mode_source``
    (кто выбрал режим) и ``confidence`` уверенность jev.
    """
    text, _attach = _last_user(messages)
    forced = _forced_level(text)
    if forced:
        return {
            "level": forced[0], "mode": forced[1],
            "source": "forced", "mode_source": "forced", "confidence": None, "is_dev": None,
            "domain": planning_branch(None, cfg),
        }
    mode_override = trigger_mode(text)

    router_cfg = cfg["router"]
    verdict: tuple[str, str] | None = None
    meta: dict[str, Any] = {"source": "jev", "confidence": None}
    try:
        if str(router_cfg.get("protocol") or "").strip().lower() == "systemone" or router_cfg.get("endpoint"):
            verdict = systemone_route(messages, cfg, client_kwargs, meta)
        else:
            verdict = llm_route(messages, cfg, client_kwargs)
            if verdict:
                meta["source"] = "llm"
    except Exception as exc:
        logger.warning("роутер-модель не ответила (%s), беру уровень по умолчанию", exc)

    if verdict is None:
        level = str(router_cfg.get("fallback_level") or cfg["default_level"])
        if level not in cfg["levels"]:
            level = cfg["default_level"]
        mode = str(router_cfg.get("fallback_mode") or "none")
        verdict = (level, mode if mode in MODES else "none")
        meta = {"source": "fallback", "confidence": None}

    level, mode = verdict
    mode_source = str(meta.get("source") or "jev")
    is_dev = meta.get("is_dev")
    # Явная команда (/lplan, /grill-me) сильнее режима роутера и ДО life-правила:
    # life применим только к mode=none, а команде нужна настоящая ступень.
    if mode_override:
        mode = mode_override
        mode_source = "rule"

    # Домен (ветка промптов) считается один раз здесь и дальше не меняется:
    # ни скейлер effort, ни смена ступени внутри хода его не переключают.
    domain = planning_branch(is_dev, cfg)
    level, mode = resolve_target(level, mode, domain, str(meta.get("source") or "jev"))
    return {
        "level": level,
        "mode": mode,
        "source": str(meta.get("source") or "jev"),
        "mode_source": mode_source,
        "confidence": meta.get("confidence"),
        "is_dev": is_dev,
        "domain": domain,
    }


def route(messages: list[dict], cfg: dict[str, Any], client_kwargs: dict | None = None) -> tuple[str, str]:
    """Обёртка над ``route_decision``: только (уровень, режим)."""
    decision = route_decision(messages, cfg, client_kwargs)
    return decision["level"], decision["mode"]


# ─────────────────────────── ключ хода ───────────────────────────

def _short(value: Any) -> str:
    if isinstance(value, str):
        return value[:300]
    if isinstance(value, list):
        return ",".join(sorted({str(p.get("type") or "part") for p in value if isinstance(p, dict)}))
    return str(value)[:120]


def turn_key(messages: list[dict]) -> str:
    """Ключ хода: всё до последнего user-сообщения. Tool-раунды хода дают тот же ключ."""
    last_user = 0
    for i in range(len(messages) - 1, -1, -1):
        if messages[i].get("role") == "user":
            last_user = i
            break
    prefix = messages[: last_user + 1]
    tail = [
        {"r": m.get("role"), "c": _short(m.get("content"))}
        for m in prefix[-3:]
    ]
    payload = json.dumps(tail, ensure_ascii=False, default=str)
    return hashlib.sha1(f"{len(prefix)}|{payload}".encode()).hexdigest()  # noqa: S324 - non-security turn key


# ───────────── домен промптов, оригинальные скиллы и effort-scaling ─────────────

# Шкалы effort по семействам моделей (ТЗ). None = ключ reasoning_effort не шлём вовсе.
EFFORT_SCALES: dict[str, list] = {
    # Только реальные capabilities deepseek-v4.1-flash ([low, high, max]);
    # "medium" убран: его нет в списке провайдера, ходило лишь по недосмотру.
    "deepseek": [None, "low", "high"],
    "mimo": [None, "low", "medium", "high", "max"],
}
_scale_warned: set[tuple[str, str]] = set()


def planning_branch(is_dev: Any, cfg: dict[str, Any] | None = None) -> str:
    """Домен промптов: is_dev >= 0.5 → dev, иначе general; неизвестно → default (dev)."""
    planning = (cfg or {}).get("planning") or {}
    default = str(planning.get("default_branch") or "dev")
    try:
        value = float(is_dev)
    except (TypeError, ValueError):
        return default
    return "dev" if value >= 0.5 else "general"


def branch_dir(cfg: dict[str, Any], branch: str) -> str:
    """Каталог домена (относительно PLUGIN_DIR): planning/dev | planning/general."""
    dirs = ((cfg.get("planning") or {}).get("branches")) or {}
    return str(dirs.get(branch) or dirs.get("dev") or "")


def advisor_prompt_path(cfg: dict[str, Any], level: dict[str, Any], branch: str) -> str:
    """Текст советника: файл ступени внутри каталога домена; нет файла — корень."""
    rel = str((level or {}).get("advisor_prompt") or "").strip()
    if not rel or "/" in rel:
        return rel
    directory = branch_dir(cfg, branch)
    candidate = f"{directory}/{rel}" if directory else rel
    try:
        if os.path.isfile(os.path.join(PLUGIN_DIR, candidate.replace("/", os.sep))):
            return candidate
    except OSError:
        pass
    return rel


def mode_marker(mode: str) -> str:
    """Маркер директивы режима: [quasar:mode=plan] | [quasar:mode=grill]."""
    return MARK_PLAN if mode == "plan" else MARK_GRILL


def skill_name(cfg: dict[str, Any], mode: str) -> str:
    """Имя ОРИГИНАЛЬНОГО скилла из yaml (корневой mode_skills); пусто → нет директивы."""
    skills = cfg.get("mode_skills") or {}
    return str(skills.get(mode) or "").strip()


def _hermes_home() -> str:
    """Домашний каталог Hermes (профиль): для раскладки скиллов и проверки наличия."""
    try:
        from hermes_constants import get_hermes_home

        return str(get_hermes_home())
    except Exception:
        return os.path.expanduser("~/.hermes")


def _skill_in_root(root: str, name: str) -> bool:
    """Есть ли скилл ``name`` (каталог с SKILL.md) где-нибудь под ``root``."""
    if not root or not os.path.isdir(root):
        return False
    for dirpath, _dirs, files in os.walk(root):
        if "SKILL.md" in files and os.path.basename(dirpath) == name:
            return True
    return False


def _skill_available(name: str) -> bool:
    """Есть ли скилл с таким именем в активных каталогах (профиль + ядро)."""
    if not name:
        return False
    home = _hermes_home()
    roots = [os.path.join(home, "skills"), os.path.join(home, "hermes-agent", "skills")]
    return any(_skill_in_root(root, name) for root in roots)


def ensure_bundled_skills(target_root: str | None = None) -> list[str]:
    """Разложить встроенные скиллы плагина в ``~/.hermes/skills`` (идемпотентно).

    Копирует ``bundled_skills/<name>/`` как ``<skills>/<name>/``, только если скилла
    ``<name>`` ещё нет нигде в каталоге скиллов: пользовательские копии/правки не
    затираются. Возвращает список имён, которые реально скопированы в этот вызов.
    """
    skills_root = target_root or os.path.join(_hermes_home(), "skills")
    if not os.path.isdir(BUNDLED_SKILLS_DIR):
        return []
    copied: list[str] = []
    try:
        names = sorted(os.listdir(BUNDLED_SKILLS_DIR))
    except OSError as exc:
        logger.warning("savant: bundled_skills не читается: %s", exc)
        return []
    for name in names:
        source = os.path.join(BUNDLED_SKILLS_DIR, name)
        if not os.path.isfile(os.path.join(source, "SKILL.md")):
            continue
        if _skill_in_root(skills_root, name):
            continue  # скилл уже есть (возможно, с правками юзера) — не трогаем
        destination = os.path.join(skills_root, name)
        try:
            os.makedirs(skills_root, exist_ok=True)
            shutil.copytree(source, destination)
        except FileExistsError:
            continue
        except OSError as exc:
            logger.warning("savant: встроенный скилл %s не разложен: %s", name, exc)
            continue
        copied.append(name)
        logger.info("savant: встроенный скилл %s разложен в %s", name, destination)
    return copied


_skill_warned: set[str] = set()


def _skill_view_target(call: dict) -> str:
    """Имя скилла из аргументов tool_call skill_view: dict, JSON-строка или плоский текст."""
    function = call.get("function") or {}
    args = function.get("arguments")
    if isinstance(args, dict):
        return str(args.get("name") or "").strip()
    text = str(args or "")
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return str(parsed.get("name") or "").strip()
    except Exception:
        pass
    match = re.search(r'"name"\s*:\s*"([^"]+)"', text)
    return match.group(1).strip() if match else ""


def _skill_loaded(messages: list[dict], name: str) -> bool:
    """Вызывался ли уже skill_view(name=name) в истории (директива не дублируется)."""
    if not name:
        return False
    wanted = name.lower()
    pending: set[str] = set()
    for message in messages or []:
        if not isinstance(message, dict):
            continue
        if message.get("role") == "assistant":
            for call in message.get("tool_calls") or []:
                if not isinstance(call, dict):
                    continue
                function = call.get("function") or {}
                if str(function.get("name") or "").lower() != "skill_view":
                    continue
                if _skill_view_target(call).lower() == wanted:
                    pending.add(str(call.get("id") or call.get("call_id") or ""))
        elif message.get("role") == "tool" and str(message.get("tool_call_id") or "") in pending:
            return True
    return bool(pending)


def _tools_has_skill_view(tools: Any) -> bool:
    """Выдана ли этой модели тул skill_view (без него директива бессмысленна)."""
    for tool in tools or []:
        if not isinstance(tool, dict):
            continue
        function = tool.get("function") or {}
        if str(function.get("name") or tool.get("name") or "").lower() == "skill_view":
            return True
    return False


def mode_directive(cfg: dict[str, Any], mode: str, messages: list[dict],
                   tools: Any = None) -> str:
    """Директива режима: ссылка на ОРИГИНАЛЬНЫЙ скилл, копии протокола в плагине нет.

    Пустая строка, если имя не настроено/скилл не установлен, тул skill_view не
    выдан этой модели или скилл уже загружен в истории.
    """
    name = skill_name(cfg, mode)
    if not name:
        return ""
    if not _skill_available(name):
        # Скилл из mode_skills не найден (не разложился bundle, юзер удалил и т.п.) —
        # это не норма, пишем явный WARNING, а не глотаем молча (один раз на имя).
        if name not in _skill_warned:
            _skill_warned.add(name)
            logger.warning(
                "savant: скилл режима %s (mode_skills.%s) не найден — директива режима не добавлена",
                name, mode)
        return ""
    if not _tools_has_skill_view(tools):
        return ""
    # Идемпотентность по маркеру в последнем user-сообщении и по уже вызванному
    # skill_view(name=...) в истории.
    if mode_marker(mode) in str(_last_user(messages)[0] or ""):
        return ""
    if _skill_loaded(messages, name):
        return ""
    return (f'{mode_marker(mode)} First call skill_view(name="{name}") and strictly '
            f"follow the full skill (including any needed reference files). "
            f"Do not write code or answer before loading it.")


def effort_family(model: str) -> str | None:
    """Семейство модели для шкалы effort (ТЗ): deepseek | mimo | None (не масштабируем)."""
    low = str(model or "").lower()
    if "deepseek" in low or "quasar-subagent" in low:
        return "deepseek"
    if "mimo" in low or "pulsar" in low or "quasar-main" in low:
        return "mimo"
    return None


def effort_index(scale: list, effort: Any) -> int:
    """Стартовый индекс шкалы: значение ступени, иначе ближайший индекс (None → 0)."""
    if effort is None:
        return 0
    if effort in scale:
        return scale.index(effort)
    for index, value in enumerate(scale):
        if value is not None and str(value) == str(effort):
            return index
    return 0


def warn_scale_mismatch(provider: str, model: str, scale: list) -> None:
    """Один раз логируем расхождение шкалы с capabilities провайдера (не вторая лестница)."""
    key = (provider, model)
    if key in _scale_warned:
        return
    _scale_warned.add(key)
    try:
        base_url, api_key, _mode = resolve_endpoint(provider, model)
        headers = {"Authorization": f"Bearer {api_key}", "User-Agent": "curl/8.7.1"}
        headers.update(config_default_headers())
        request = urllib.request.Request(base_url.rstrip("/") + "/models", headers=headers)
        # Жёсткий потолок: probe не должен задерживать старт хода дольше 5 с.
        with urllib.request.urlopen(request, timeout=5) as response:
            data = json.loads(response.read().decode("utf-8"))
        for item in (data.get("data") or data.get("models") or []):
            if str(item.get("id") or "") != model:
                continue
            allowed = (((item.get("capabilities") or {}).get("reasoning")) or {}).get("effort")
            if isinstance(allowed, list) and allowed:
                missing = [v for v in scale if v and v not in {str(a) for a in allowed}]
                if missing:
                    logger.warning("%s: шкала effort %s не входит в capabilities %s "
                                   "(провайдер может ответить 400)", model, missing, allowed)
            break
    except Exception as exc:
        logger.debug("сверка шкалы effort с capabilities не удалась: %s", exc)


def systemone_shift(question: str, instructions: str, messages: list[dict],
                    cfg: dict[str, Any], client_kwargs: dict | None = None) -> float | None:
    """Один noul-вопрос к jev-1.14 (need_deeper / is_routine): 0.0..1.0 или None.

    Ошибка или таймаут → None: сдвига нет, ход не блокируется.
    """
    router_cfg = cfg["router"]
    endpoint = str(router_cfg.get("endpoint") or "").strip()
    if not endpoint:
        return None
    provider = str(cfg["provider"])
    _base, api_key, _mode = resolve_endpoint(provider, str(router_cfg.get("model") or "quasar-zero"))
    user_request, _ = _last_user(messages)
    recent = [_clip(_flatten_text(m.get("content") or ""), TOOL_PREVIEW)
              for m in [x for x in _turn_messages(messages)
                        if isinstance(x, dict) and x.get("role") == "tool"][-3:]]
    payload = {
        "model": router_cfg.get("model") or "quasar-zero",
        "state": {"user_request": str(user_request or ""), "recent_tools": recent},
        "questions": {question: {"type": "noul", "instructions": instructions}},
    }
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "curl/8.7.1",
        "Authorization": f"Bearer {api_key}",
    }
    headers.update(config_default_headers())
    try:
        request = urllib.request.Request(
            endpoint, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers=headers, method="POST",
        )
        timeout = float(router_cfg.get("timeout") or 20)
        with urllib.request.urlopen(request, timeout=timeout) as response:
            data = json.loads(response.read().decode("utf-8"))
        return float(((data or {}).get("answers") or {}).get(question, {}).get("noul"))
    except Exception as exc:
        logger.debug("сдвиг effort не подтверждён (%s)", exc)
        return None


def _turn_messages(messages: list[dict]) -> list[dict]:
    """Сообщения текущего хода: всё после последнего user-сообщения."""
    for index in range(len(messages) - 1, -1, -1):
        message = messages[index]
        if isinstance(message, dict) and message.get("role") == "user":
            return list(messages[index + 1:])
    return []


def _tool_failed(message: dict) -> bool:
    """Похож ли результат тула на сбой: ненулевой exit_code, Traceback, FAILED, error."""
    text = _flatten_text(message.get("content") or "")
    if not text:
        return False
    low = text.lower()
    if "traceback (most recent call last)" in low:
        return True
    exit_code = re.search(r'"exit_code"\s*:\s*(-?\d+)', text)
    if exit_code:
        return int(exit_code.group(1)) != 0
    if re.search(r'"success"\s*:\s*false', low):
        return True
    if re.search(r'"error"\s*:\s*(?!null\b|"")', low):
        return True
    return bool(re.search(r"\bFAILED\b", text))


# ─────────────────────────── дебаг-бейдж ───────────────────────────

BADGE_PREFIX = "[quasar]"


# Начало бейджа нового формата "[quasar: tier | ...]" и старых меток "[quasar]"/"[ladder]".
_BADGE_START_RE = re.compile(r"\[(?:quasar|ladder)(?::|\])")


def _strip_last_badge(text: str) -> str | None:
    """Убирает дебаг-строку вместе с ровно тем разделителем, который добавил плагин.

    Плагин дописывает ровно два переноса (см. ``_append_badge``), поэтому
    ``"ответ\n\n[quasar: base | jev(0.94) | none] ..."`` возвращается в ``"ответ"``
    побайтово — KV-кэш не сбивается. Для меток прошлых сессий (один перенос) снимается один.
    """
    if not text:
        return None
    last = None
    for match in _BADGE_START_RE.finditer(text):
        last = match
    if last is None:
        return None
    pos = last.start()
    start = pos
    if pos >= 2 and text[pos - 2:pos] == "\n\n":
        start = pos - 2
    elif pos >= 1 and text[pos - 1] == "\n":
        start = pos - 1
    return text[:start]


def strip_badges(messages: list[dict]) -> list[dict]:
    """Вырезает дебаг-строку из прошлых assistant-сообщений.

    Без вырезки модели начнут копировать бейдж в свои ответы. Старые метки
    прошлых сессий (LEGACY_BADGE_PREFIXES) вырезаются тоже.
    """
    changed = False
    out: list[dict] = []
    for message in messages or []:
        if isinstance(message, dict) and message.get("role") == "assistant":
            content = message.get("content")
            if isinstance(content, str):
                cleaned = _strip_last_badge(content)
                if cleaned is not None and cleaned != content:
                    message = {**message, "content": cleaned}
                    changed = True
            # Дегенеративный или опустевший после снятия бейджа ассистент-ход
            # в историю не возвращаем: 25.12 мусорный reasoning (пунктуационная
            # каша, спам thinking, сырые </parameter>) оставался в контексте и
            # тянул следующие ходы в ту же яму. Ход с tool_calls не трогаем —
            # это валидный шаг работы.
            if not message.get("tool_calls"):
                stripped = message.get("content")
                text = stripped if isinstance(stripped, str) else ""
                reasoning = message.get("reasoning_content") or message.get("reasoning") or ""
                if isinstance(reasoning, str) and text:
                    if degenerate_reason(text, reasoning) is not None:
                        changed = True
                        continue
                if isinstance(stripped, str) and not text.strip() and message.get("reasoning_content"):
                    changed = True
                    continue
            elif isinstance(content, list):
                parts: list[Any] = []
                touched = False
                for part in content:
                    text = part.get("text") if isinstance(part, dict) else None
                    if isinstance(text, str):
                        cleaned = _strip_last_badge(text)
                        if cleaned is not None and cleaned != text:
                            parts.append({**part, "text": cleaned})
                            touched = True
                            continue
                    parts.append(part)
                if touched:
                    message = {**message, "content": parts}
                    changed = True
        out.append(message)
    return out if changed else (messages or [])


def _short_effort(value: str) -> str:
    return _EFFORT_SHORT.get(value, value)


def build_badge(decision: dict, level_spec: dict, advisor_state: dict | None,
                advisor_fresh: bool | None = None, think_tokens: int | None = None,
                consensus: dict | None = None) -> str:
    """Бейдж: ступень | кто выбрал | режим, затем модели и реальный reasoning.

    Одна модель:  ``[quasar: base | jev(0.94) | none] m (effort: low↑, think: 12t)``
    С советником: ``[quasar: plus | jev(0.97) | grill] adv: a(medium, 1.4s, ok) → main: m(high↓, think: 120t)``
    ``think`` — reasoning_tokens ответа (``?``, если провайдер их не сообщил);
    стрелка — направление effort-scaling этого хода.
    """
    tier = str(decision.get("level") or "?")
    source = str(decision.get("source") or "?")
    confidence = decision.get("confidence")
    src_part = f"{source}({float(confidence):.2f})" if isinstance(confidence, (int, float)) else source

    mode = str(decision.get("mode") or "none")
    mode_source = str(decision.get("mode_source") or "")
    mode_part = f"{mode}({mode_source})" if mode_source and mode_source != decision.get("source") else mode

    think = f"{int(think_tokens)}t" if isinstance(think_tokens, int) else "?"
    main_model = str(level_spec.get("model") or "?")
    # Фактический effort ЭТОГО вызова (из effective_effort, а не из ступени).
    actual_effort = decision.get("effective_effort", level_spec.get("effort"))
    main_effort = str(actual_effort) if actual_effort else "auto"
    domain = str(decision.get("domain") or "dev")
    head = f"[quasar: {domain}/{tier} | {src_part} | {mode_part}]"
    shift = decision.get("effort_scaling")
    if isinstance(shift, dict) and shift:
        head = (f"[quasar: {domain}/{tier} | {src_part} | {mode_part} | "
                f"effort: {shift.get('from') or 'auto'}→{shift.get('to') or 'auto'} | "
                f"shift=jev({float(shift.get('shift_conf') or 0):.2f})]")
    if level_spec.get("reference"):
        state = advisor_state or {}
        adv_model = str(state.get("model") or level_spec.get("reference") or "?")
        adv_effort = str(level_spec.get("reference_effort") or "auto")
        # Исходный статус советника не маскируем под "cached": таймаут и обрезка
        # должны быть видны. Кэш — отдельная пометка рядом.
        status = str(state.get("status") or "fallback")
        if advisor_fresh is False:
            status = f"{status}, cached"
        seconds = f"{int(state.get('ms') or 0) / 1000:.1f}"
        consensus_part = ""
        if isinstance(consensus, dict) and consensus.get("rounds"):
            consensus_part = f" | consensus: {int(consensus['rounds'])}r({consensus.get('verdict') or '?'})"
        return (f"{head} adv: {adv_model}({adv_effort}, {seconds}s, {status}) → "
                f"main: {main_model}({main_effort}, think: {think}){consensus_part}")
    return f"{head} {main_model} (effort: {main_effort}, think: {think})"


def _has_tool_calls(response: Any) -> bool:
    """Есть ли в ответе вызовы тулов: такой ответ — промежуточный, бейдж ему не нужен."""
    try:
        return bool(response.choices[0].message.tool_calls)
    except Exception:
        return False


def _append_badge(response: Any, badge: str) -> Any:
    """Дописывает бейдж в ответ без стрима, но не в промежуточные ответы с туулами."""
    if _has_tool_calls(response):
        logger.debug("append_badge пропущен (ответ с tool_calls)")
        return response
    logger.debug("append_badge в ответ (без тулов)")
    try:
        message = response.choices[0].message
        content = getattr(message, "content", None) or ""
        # Ровно два переноса: их же снимает _strip_last_badge (побайтовый KV-кэш).
        message.content = f"{content}\n\n{badge}" if content else badge
    except Exception:
        logger.debug("бейдж не дописан (не-стандартный ответ)", exc_info=True)
    return response


# ─────────────── защита от петли reasoning (инцидент 19.12.2026) ───────────────

def _reasoning_of(chunk: Any) -> str:
    """Текст reasoning из чанка ("" — чанк без reasoning)."""
    try:
        if not getattr(chunk, "choices", None):
            return ""
        delta = chunk.choices[0].delta
        text = getattr(delta, "reasoning_content", None) or getattr(delta, "reasoning", None)
        if text is None and isinstance(getattr(delta, "model_extra", None), dict):
            text = delta.model_extra.get("reasoning_content") or delta.model_extra.get("reasoning")
        return text or ""
    except Exception:
        return ""


def _set_reasoning(chunk: Any, text: str) -> None:
    try:
        delta = chunk.choices[0].delta
        if hasattr(delta, "reasoning_content"):
            delta.reasoning_content = text
        else:
            delta.reasoning = text
    except Exception:
        pass


def _reasoning_only_chunk(chunk: Any, text: str) -> Any | None:
    """Копия чанка только с reasoning-текстом: хвост отдаём отдельным чанком."""
    try:
        clone = copy.deepcopy(chunk)
        delta = clone.choices[0].delta
        if hasattr(delta, "content"):
            delta.content = None
        if hasattr(delta, "tool_calls"):
            delta.tool_calls = None
        _set_reasoning(clone, text)
        return clone
    except Exception:
        return None


def _chunk_has_output(chunk: Any) -> bool:
    """Чанк уже несёт content или tool_calls — downstream его получил."""
    try:
        if not getattr(chunk, "choices", None):
            return False
        delta = chunk.choices[0].delta
        if getattr(delta, "content", None):
            return True
        if getattr(delta, "tool_calls", None):
            return True
    except Exception:
        return False
    return False


def runaway_guard_stream(stream: Any, retry_factory: Any = None, *, hold_chars: int = 3000,
                         max_retries: int = 1, trace: dict | None = None,
                         retry_note: dict | None = None) -> Any:
    """Держит хвост reasoning и режет петлю ДО того, как её увидит ядро.

    Подтверждённый инцидент 19.12 (03:58 и 17:26): mimo на входе ~556k уходила в петлю
    внутри reasoning; ядро рвало ход и отдавало пользователю ошибку. Здесь петля ловится
    на хвосте, который ещё не ушёл наружу (история остаётся без повторов, #112764), и
    дальше два правила:
    * тихий ретрай — только пока downstream не получил НИ ОДНОГО content/tool_calls
      чанка (иначе два ответа склеились бы в один) и только на той же main-модели,
      чтобы не терять KV-кэш тяжёлой сессии;
    * штрафы presence/frequency_penalty добавляет сам ``retry_factory`` — ровно на
      один запрос ретрая, без sticky-состояния на следующие ходы.
    Недоступность guard-яда, отданый контент или петля после ретраев = обрыв стрима,
    как до фикса.
    """
    try:
        from agent.repetition_guard import is_repetition_dominated
    except Exception:
        is_repetition_dominated = None
    if is_repetition_dominated is None or hold_chars <= 0:
        yield from stream
        return

    src = stream
    held = ""
    retries = 0
    saw_output = False
    last_chunk: Any = None
    while True:
        cut = False
        for chunk in src:
            last_chunk = chunk
            reasoning = _reasoning_of(chunk)
            if reasoning:
                held += reasoning
                if is_repetition_dominated(held):
                    cut = True
                    break
                if len(held) > hold_chars:
                    safe, held = held[:-hold_chars], held[-hold_chars:]
                    _set_reasoning(chunk, safe)
                    saw_output = saw_output or _chunk_has_output(chunk)
                    yield chunk
                continue  # хвост копим: наружу он уйдёт только чистым
            if held:
                head = _reasoning_only_chunk(chunk, held)
                held = ""
                if head is not None:
                    yield head
            saw_output = saw_output or _chunk_has_output(chunk)
            yield chunk
        if not cut:
            if held and last_chunk is not None:
                tail = _reasoning_only_chunk(last_chunk, held)
                if tail is not None:
                    yield tail
            return
        try:
            close = getattr(src, "close", None)
            if callable(close):
                close()
        except Exception:
            pass
        if saw_output:
            # Текст или тулы уже ушли наружу: склеивать два ответа нельзя — обрыв.
            logger.warning("петля reasoning после отданного контента — стрим обрывается без ретрая")
            return
        retries += 1
        if retries > max_retries or retry_factory is None:
            logger.warning("петля reasoning повторилась — стрим обрывается (ретраев: %s)",
                           retries - 1)
            return
        logger.warning("петля reasoning отсечена на хвосте (%s симв.) — тихий ретрай на той же модели",
                       len(held))
        if isinstance(trace, dict):
            trace.setdefault("main", {})["runaway_retry"] = {
                "attempt": retries, "cut_chars": len(held), **dict(retry_note or {})}
        held = ""
        try:
            src = retry_factory()
        except Exception:
            logger.warning("тихий ретрай не удался", exc_info=True)
            return
        if src is None:
            return


# ────────────────────────── детектор дегенерации ответа ──────────────────────────
# 25.12: шесть срывов quasar-v0.2 — main уходил в «мусорные токены»: reasoning
# заполнялся пунктуационной кашей, спамом «thinking», сырыми хвостами
# tool-разметки («</parameter></invoke>»), а финальный content оставался пустым.
# Такой ответ нельзя отдавать в чат и сохранять в историю: он тянет следующие
# ходы в ту же яму. Детектор ниже — лёгкий, по явным сигналам распада.

DEGENERATE_TAGS = (
    "</parameter>", "</invoke>", "</tool_call>", "<parameter=", "<invoke name=",
    "<thinking>", "</thinking>", "<think>", "</think>",
)
# «thinking» вмурованное в слово без пробела: thinking0, 415thinking, thinking1.
# Обычное слово rethinking/thinking_tokens не цепляем — требует цифры/заглавной.
_GLUED_THINK = re.compile(r"(?:[0-9]thinking|thinking[0-9])", re.IGNORECASE)
_DEGENERATE_THINK = re.compile(r"(?:<think|</think|thinking)", re.IGNORECASE)
_ALNUM_WORD = re.compile(r"[A-Za-zА-Яа-яЁё0-9]")
_REAL_WORD = re.compile(r"[A-Za-zА-Яа-яЁё]{2,}")

# Границы счётной/шаблонной петли (повтор одного и того же фрагмента подряд).
_REPETITION_MIN_UNIT = 48
_REPETITION_MIN_COUNT = 4
_REPETITION_WINDOW = 2400
# Окно скользящего хвоста для контроля середины стрима.
_MID_TAIL_WINDOW = 2400


def _smallest_period(block: str) -> int:
    """Минимальный период строки (длина блока / её фундаментальный шаг)."""
    size = len(block)
    for step in range(1, size // 2 + 1):
        if size % step == 0 and block == block[:step] * (size // step):
            return step
    return size


def repetition_loop(text: str) -> bool:
    r"""Петля повторения: один и тот же фрагмент подряд 4+ раза.

    Числа нормализуются (\d+ → #), поэтому «...$66.java ...$67.java ...$77.java»
    после нормализации — один и тот же фрагмент. Повторяющиеся короткие строки
    («ok
» × 40, «| a | b |
» × 10) не считаются петлёй: anchor обязан быть
    непериодичным блоком не короче _REPETITION_MIN_UNIT.
    """
    if not text:
        return False
    norm = re.sub(r"\d+", "#", text)
    window = norm[-_REPETITION_WINDOW:]
    n = len(window)
    if n < _REPETITION_MIN_UNIT * _REPETITION_MIN_COUNT:
        return False
    anchor = window[-_REPETITION_MIN_UNIT:]
    if not any(ch.isalpha() for ch in anchor):
        return False
    if _smallest_period(anchor) < _REPETITION_MIN_UNIT:
        return False  # «ok\n» × N / таблица — не петля
    positions: list[int] = []
    pos = window.find(anchor)
    while pos != -1:
        if not positions or pos - positions[-1] >= _REPETITION_MIN_UNIT:
            positions.append(pos)
        pos = window.find(anchor, pos + 1)
    if len(positions) < _REPETITION_MIN_COUNT:
        return False
    tail = positions[-_REPETITION_MIN_COUNT:]
    diffs = {later - earlier for earlier, later in itertools.pairwise(tail)}
    if len(diffs) != 1:
        return False
    period = diffs.pop()
    return period >= _REPETITION_MIN_UNIT


def _stream_tail_reason(text: str) -> str | None:
    """Быстрые сигналы распада (tags/think/repetition_loop) по любому окну."""
    if not text:
        return None
    low = text.lower()
    if any(tag in low for tag in DEGENERATE_TAGS):
        return "tags"
    if len(_DEGENERATE_THINK.findall(text)) >= 3:
        return "think"
    if _GLUED_THINK.search(text):
        return "think"
    if repetition_loop(text):
        return "repetition_loop"
    return None


def degenerate_reason(content: str, reasoning: str = "", *, final: bool = False) -> str | None:
    """Причина считать ответ деградировавшим, или None.

    Сигналы (любой — сработал):
      * ``tags``   — сырые </parameter>/</invoke>/</tool_call>/<thinking> в тексте;
      * ``think``  — 3+ «thinking»/<think подряд;
      * ``think``  — «thinking», вмурованное в слово без пробела (thinking0, 415thinking);
      * ``punct``  — доля пунктуации/спецсимволов очень высокая при
                     почти полном отсутствии осмысленных слов (каша);
      * ``empty``  — финальный content пуст, а reasoning непустой (final=True).
    """
    text = (content or "").strip()
    reasoning_text = (reasoning or "").strip()
    combined = f"{text}\n{reasoning_text}".strip()
    if not combined:
        return None
    fast = _stream_tail_reason(combined)
    if fast:
        return fast
    non_space = [ch for ch in combined if not ch.isspace()]
    if len(non_space) >= 6:
        alnum_ratio = sum(1 for ch in non_space if _ALNUM_WORD.match(ch)) / len(non_space)
        words = _REAL_WORD.findall(combined)
        # Пунктуационная каша: букв меньше трети — осмысленного текста нет.
        if alnum_ratio <= 0.30:
            return "punct"
        # Средняя «каша»: осмысленных слов единицы при обилии пунктуации.
        if len(non_space) >= 10 and alnum_ratio <= 0.55 and len(words) <= 1:
            return "punct"
    # «Пустой финальный ответ» ловим только в конце стрима (final=True):
    # промежуточный tool-ход приходит с пустым content и нормальным reasoning.
    if final and reasoning_text and not text:
        return "empty"
    return None


def _response_degenerate(response: Any) -> str | None:
    """Проверка не-стримового ответа: content-строка + reasoning в одном флаконе."""
    try:
        message = response.choices[0].message
    except Exception:
        return None
    content = getattr(message, "content", None)
    if not isinstance(content, str):
        content = ""
    reasoning = getattr(message, "reasoning_content", None) or getattr(message, "reasoning", None) or ""
    if not isinstance(reasoning, str):
        reasoning = ""
    has_tools = bool(getattr(message, "tool_calls", None))
    if has_tools:
        return None
    return degenerate_reason(content, reasoning, final=True)


def _chunk_content(chunk: Any) -> str:
    try:
        if not getattr(chunk, "choices", None):
            return ""
        delta = chunk.choices[0].delta
        value = getattr(delta, "content", None)
        return value if isinstance(value, str) else ""
    except Exception:
        return ""


def degenerate_guard_stream(stream: Any, retry_factory: Any = None, *,
                            trace: dict | None = None, retry_note: dict | None = None,
                            max_retries: int = 1) -> Any:
    """Держит голову ответа, а после отпускания следит за серединой стрима.

    Пока content пуст/подозрителен, чанки копятся. Как только пошёл осмысленный
    content (2+ слова) — буфер отпускается и стрим идёт без задержки, НО скользящий
    хвост продолжает проверяться на tags / think / repetition_loop: срыв может
    начаться посреди ответа (валидный Python-блок, затем «</parameter> thinking
    thinking» или счётная петля «$66…$77»).

    Два исхода распада:
      * до отдачи данных наружу — буфер отбрасывается, один чистый ретрай через
        ``retry_factory`` (резервная модель);
      * после отдачи — стрим немедленно обрывается (max_tokens не сжигается),
        в трейс пишется ``main.degenerate`` с ``mid_stream: true``; ретрай невозможен,
        склеились бы два ответа.
    """
    src = stream
    retries = 0
    while True:
        held: list[Any] = []
        content = ""
        reasoning = ""
        released = False
        saw_tool = False
        bad: str | None = None
        mid_stream = False
        for chunk in src:
            piece = _chunk_content(chunk)
            thought = _reasoning_of(chunk)
            try:
                if getattr(chunk.choices[0].delta, "tool_calls", None):
                    saw_tool = True
            except Exception:
                pass
            if released:
                content += piece
                reasoning += thought
                if not saw_tool:
                    tail = content[-_MID_TAIL_WINDOW:]
                    if reasoning:
                        tail += "\n" + reasoning[-_MID_TAIL_WINDOW:]
                    bad = _stream_tail_reason(tail)
                    if bad:
                        mid_stream = True
                        break
                yield chunk
                continue
            held.append(chunk)
            content += piece
            reasoning += thought
            bad = degenerate_reason(content, reasoning)
            if bad and not saw_tool:
                break
            if len(_REAL_WORD.findall(content)) >= 2 or saw_tool:
                released = True
                for pending in held:
                    yield pending
                held = []

        if mid_stream:
            try:
                close = getattr(src, "close", None)
                if callable(close):
                    close()
            except Exception:
                pass
            logger.warning("дегенерация посреди стрима (%s) — стрим прерван", bad)
            if isinstance(trace, dict):
                trace.setdefault("main", {})["degenerate"] = {
                    "reason": bad, "mid_stream": True, **dict(retry_note or {})}
            return

        if not released and held:
            if bad is None:
                bad = degenerate_reason(content, reasoning, final=True)
            if bad and not saw_tool:
                try:
                    close = getattr(src, "close", None)
                    if callable(close):
                        close()
                except Exception:
                    pass
                if retries >= max_retries or retry_factory is None:
                    logger.warning("ответ деградировал (%s) — ретрай недоступен, отбрасываю", bad)
                    if isinstance(trace, dict):
                        trace.setdefault("main", {})["degenerate"] = {"reason": bad, "retries": retries}
                    return
                retries += 1
                logger.warning("ответ деградировал (%s) — ретрай на резервной модели", bad)
                if isinstance(trace, dict):
                    trace.setdefault("main", {})["degenerate"] = {
                        "reason": bad, "retries": retries, **dict(retry_note or {})}
                try:
                    src = retry_factory()
                except Exception:
                    logger.warning("ретрай после дегенерации не удался", exc_info=True)
                    return
                if src is None:
                    return
                continue
            for pending in held:
                yield pending
        return


def _append_badge_stream(stream: Any, badge: Any) -> Any:
    """Дописывает бейдж в последний content-чанк стрима, не задерживая остальной вывод.

    Учёт особенностей: у OpenAI-стрима последним часто идёт usage-чанк без
    ``choices`` — патчить его нельзя, поэтому content-чанк отдаём только когда
    видим, что контента больше не будет. Если ход завершился вызовом тула —
    бейдж не добавляется. ``badge`` — строка или callable(usage) -> str:
    в usage-чанке приходят reasoning-токены, и бейдж считается уже с ними.
    """
    pending = None
    saw_tool_calls = False
    usage: dict[str, Any] = {}

    def _text() -> str:
        if callable(badge):
            try:
                return str(badge(usage) or "")
            except Exception:
                logger.debug("бейдж-билдер не сработал", exc_info=True)
                return ""
        return str(badge or "")

    def _finish(chunk: Any, saw_tool: bool) -> Any:
        if saw_tool:
            logger.debug("append_stream пропущен — стрим с tool_calls")
            return chunk
        text = _text()
        if not text:
            return chunk
        logger.debug("append_stream бейдж добавлен")
        return _patch(chunk, text)

    def _patch(chunk: Any, badge_text: str) -> Any:
        try:
            delta = chunk.choices[0].delta
            current = getattr(delta, "content", None) or ""
            # Последний чанк часто пустой: текст уже ушёл в предыдущие чанки,
            # поэтому разделитель нужен и тогда. Всегда ровно два переноса —
            # их же снимает _strip_last_badge.
            if not current:
                delta.content = "\n\n" + badge_text
            elif current.endswith("\n\n"):
                delta.content = current + badge_text
            elif current.endswith("\n"):
                delta.content = current + "\n" + badge_text
            else:
                delta.content = current + "\n\n" + badge_text
        except Exception:
            logger.debug("бейдж не дописан в стрим", exc_info=True)
        return chunk

    for chunk in stream:
        try:
            chunk_usage = getattr(chunk, "usage", None)
            if chunk_usage:
                usage.update(_usage_dict(chunk_usage))
        except Exception:
            pass
        has_choices = bool(getattr(chunk, "choices", None))
        if has_choices:
            if pending is not None:
                yield pending  # пришёл новый content-чанк: прошлый был не последним
            pending = chunk
            try:
                if chunk.choices[0].delta.tool_calls:
                    saw_tool_calls = True
            except Exception:
                pass
            continue
        # Чанк без choices (usage): контента больше не будет.
        if pending is not None:
            pending = _finish(pending, saw_tool_calls)
            yield pending
            pending = None
        yield chunk

    if pending is not None:
        yield _finish(pending, saw_tool_calls)


# ─────────────────────────── трейс-лог бенчмарка ───────────────────────────

def _usage_dict(usage: Any) -> dict[str, Any]:
    """Usage ответа → плоский словарь: токены, кэш, reasoning, стоимость.

    Понимает и объекты openai, и словари от релеев (у opencode метрики лежат
    в ``usage.opencode.tokens``: cache_read / reasoning).
    """
    if not usage:
        return {}

    def get(obj: Any, key: str, default: Any = None) -> Any:
        if obj is None:
            return default
        if isinstance(obj, dict):
            return obj.get(key, default)
        return getattr(obj, key, default)

    out: dict[str, Any] = {}
    for key in ("prompt_tokens", "completion_tokens", "total_tokens", "cost"):
        value = get(usage, key)
        if isinstance(value, (int, float)):
            out[key] = value

    cached = get(get(usage, "prompt_tokens_details"), "cached_tokens")
    reasoning = get(get(usage, "completion_tokens_details"), "reasoning_tokens")
    relay = get(usage, "opencode")
    if isinstance(relay, dict):
        tokens = relay.get("tokens") or {}
        if cached is None:
            cached = tokens.get("cache_read")
        if reasoning is None:
            reasoning = tokens.get("reasoning")
        if "cost" not in out and isinstance(relay.get("list_cost"), (int, float)):
            out["cost"] = relay.get("list_cost")
    if isinstance(cached, (int, float)):
        out["cached_tokens"] = cached
    if isinstance(reasoning, (int, float)):
        out["reasoning_tokens"] = reasoning
    return out


def _merge_usage(base: dict[str, Any], extra: dict[str, Any]) -> dict[str, Any]:
    """Складывает usage по ходу: промежуточные вызовы с туулами + финальный."""
    out = dict(base)
    for key, value in (extra or {}).items():
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            out[key] = out.get(key, 0) + value if isinstance(out.get(key), (int, float)) else value
        elif key not in out:
            out[key] = value
    return out


def trace_path(cfg: dict[str, Any]) -> str:
    """Путь к трейс-файлу: относительный считается от $HERMES_HOME."""
    raw = str(cfg.get("trace_path") or "logs/savant_trace.jsonl").strip()
    if os.path.isabs(raw):
        return raw
    home = None
    try:
        from hermes_constants import get_hermes_home

        home = str(get_hermes_home())
    except Exception:
        home = os.path.expanduser("~/.hermes")
    return os.path.join(home, raw.replace("/", os.sep))


def _write_trace(cfg: dict[str, Any], record: dict[str, Any]) -> None:
    """Одна JSON-строка на ход. Ошибка записи не должна ронять ход."""
    if not cfg.get("trace_log"):
        return
    try:
        path = trace_path(cfg)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False, default=str) + "\n")
    except Exception as exc:
        logger.debug("трейс не записан: %s", exc)


def _fill_main_trace(record: dict[str, Any], response: Any) -> None:
    """Достраивает поля основной модели из не-стримового ответа."""
    try:
        record["main"]["usage"] = _usage_dict(getattr(response, "usage", None))
    except Exception:
        pass
    try:
        record["main"]["tool_calls"] = bool(response.choices[0].message.tool_calls)
    except Exception:
        pass


def _trace_stream(stream: Any, record: dict[str, Any], cfg: dict[str, Any],
                  started_at: float, on_finish: Any = None) -> Any:
    """Пропускает стрим, собирает usage и наличие тулов, отдаёт запись в финализатор.

    ``on_finish(record, tool_calls)`` сам решает, писать строку трейса сейчас
    (финальный ответ хода) или накопить usage (промежуточный вызов с туулами).
    """
    usage: dict[str, Any] = {}
    saw_tool_calls = False
    for chunk in stream:
        try:
            chunk_usage = getattr(chunk, "usage", None)
            if chunk_usage:
                usage = _usage_dict(chunk_usage) or usage
            if getattr(chunk, "choices", None) and chunk.choices[0].delta.tool_calls:
                saw_tool_calls = True
        except Exception:
            pass
        yield chunk
    if usage:
        record["main"]["usage"] = usage
    record["main"]["tool_calls"] = saw_tool_calls
    record["turn_ms"] = int((time.monotonic() - started_at) * 1000)
    if on_finish is not None:
        on_finish(record, saw_tool_calls)
    else:
        _write_trace(cfg, record)


def _new_trace(decision: dict[str, Any], level: dict[str, Any], messages: list[dict],
               advisor_state: dict[str, Any] | None, advisor_fresh: bool | None) -> dict[str, Any]:
    """Каркас записи трейса: решение роутера, советник и основная модель."""
    advisor = None
    if level.get("reference"):
        state = advisor_state or {}
        advisor = {
            "model": state.get("model") or level.get("reference"),
            "effort": level.get("reference_effort"),
            # Путь, реально прочитанный в этой ветке (planning/dev|general/...).
            "prompt": state.get("prompt") or level.get("advisor_prompt"),
            "fresh": bool(state.get("fresh")),
            "status": state.get("status") or "fallback",
            "ms": int(state.get("ms") or 0),
            "chars": int(state.get("chars") or 0),
            "error": state.get("error") or "",
            "request_preview": state.get("request_preview") or "",
            "response": state.get("response") or "",
            "usage": state.get("usage") or {},
        }
    return {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "router": {
            "tier": decision.get("level"),
            "mode": decision.get("mode"),
            "source": decision.get("source"),
            "mode_source": decision.get("mode_source"),
            "confidence": decision.get("confidence"),
            "is_dev": decision.get("is_dev"),
            # Храповик: откуда пришли и с какой уверенностью jev.
            "domain": decision.get("domain"),
        },
        # Двусторонний effort-scaling: from/to, направление, причина, вызов тула.
        "effort_scaling": decision.get("effort_scaling"),
        "advisor": advisor,
        "main": {
            "model": level.get("model"),
            "effort": level.get("effort"),
            "provider": level.get("provider"),
            "messages": len(messages),
            "max_tokens": None,
            "usage": {},
            "tool_calls": None,
        },
        "turn_ms": None,
    }


# ─────────────────── консенсус с советником (advisor_consensus) ───────────────────
# 2-раундовый диалог основной модели с советником. Активен только на plus/ultra:
# в create() тул режется из списка tools модели на base/fast/life и добавляется на plus/ultra.
# Плагин-провайдер (kind: model-provider) не входит в lifecycle PluginManager, поэтому
# тул регистрируется прямо в tools.registry (см. register_advisor_consensus_tool).

ADVISOR_CONSENSUS_TOOL = "advisor_consensus"
CONSENSUS_LEVELS = ("plus", "ultra")
CONSENSUS_PROMPT_FILE = "planning/advisor_consensus.md"
_VERDICT_RE = re.compile(r"\b(CONCEDE|COMPROMISE|NEED_DATA|HOLD)\b")


def _consensus_registry() -> dict[str, Any]:
    """Процесс-глобальный реестр консенсуса (переживает перезагрузку модуля ядром).

    Ядро Hermes может перечитать savant_core (runtime-снимок плагина) между вызовами
    тула в одном ходе, обнуляя модульные глобалы. Состояние ходов и активный контекст
    хода держим на sys, а не в globals модуля.

    Изоляция параллельных ходов: ``active`` — карта session_id → контекст хода;
    ``fallback`` — последний ход процесса (если session_id неизвестен); ``pending`` —
    thread-local мостик от ``target_extra_body(session_id=...)`` к ``create()``.
    """
    reg = getattr(sys, "_savant_consensus_registry", None)
    if not isinstance(reg, dict):
        reg = {"state": OrderedDict(), "active": {}, "fallback": {}, "lock": threading.Lock(),
               "pending": threading.local()}
        sys._savant_consensus_registry = reg
    reg.setdefault("state", OrderedDict())
    reg.setdefault("active", {})
    reg.setdefault("fallback", {})
    reg.setdefault("lock", threading.Lock())
    reg.setdefault("pending", threading.local())
    return reg


def _remember_active_turn(entry: dict[str, Any]) -> None:
    """Запомнить контекст активного хода для handler'а advisor_consensus (per-session).

    session_id приходит из ``target_extra_body`` (thread-local ``pending``) на том же
    потоке, где строится запрос и вызывается ``create()``. Иначе ход попадает только
    в ``fallback`` (последний ход процесса).
    """
    reg = _consensus_registry()
    sid = ""
    try:
        pending = reg["pending"]
        sid = str(getattr(pending, "session_id", "") or "").strip()
        pending.session_id = ""
    except Exception:
        sid = ""
    with reg["lock"]:
        reg["fallback"] = dict(entry)
        if sid:
            reg["active"][sid] = dict(entry)
            while len(reg["active"]) > 64:
                reg["active"].pop(next(iter(reg["active"])))

ADVISOR_CONSENSUS_SCHEMA: dict[str, Any] = {
    "name": ADVISOR_CONSENSUS_TOOL,
    "description": (
        "Ask the internal advisor (quasar-subagent) to re-check one specific claim from "
        "[quasar:ref] when you disagree or have new tool evidence. Two rounds max: the advisor "
        "replies with one status CONCEDE / COMPROMISE / NEED_DATA / HOLD. On NEED_DATA run your "
        "own tools for the requested data and call again for the final round. Available on plus "
        "and ultra levels only."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "claim": {"type": "string",
                      "description": "Advisor claim you disagree with (or a new conflict with the code)."},
            "evidence": {"type": "string",
                         "description": "Real facts from your tools: log excerpts, code lines, diff, traceback. ~6000 chars max."},
            "question": {"type": "string",
                         "description": "The concrete question to settle with the advisor."},
        },
        "required": ["claim", "question"],
    },
}


def consensus_cfg(cfg: dict[str, Any]) -> dict[str, Any]:
    raw = cfg.get("consensus") or {}
    return {
        "enabled": bool(raw.get("enabled", True)),
        "max_rounds": int(raw.get("max_rounds") or 2),
        "max_evidence_chars": int(raw.get("max_evidence_chars") or 6000),
        "max_tokens": int(raw.get("max_tokens") or 2000),
        "timeout": float(raw.get("timeout") or 40),
    }


def clip_evidence(text: Any, limit: int) -> str:
    """Жёсткий потолок evidence: лишнее режем с явной пометкой, чтобы не подвесить советника."""
    value = str(text or "")
    if limit <= 0 or len(value) <= limit:
        return value
    return value[:limit] + f"\n…[обрезано: evidence > {limit} символов]"


def parse_consensus_verdict(text: str) -> str:
    match = _VERDICT_RE.search(str(text or "").upper())
    return match.group(1) if match else "UNKNOWN"


def consensus_summary(key: str) -> dict[str, Any] | None:
    """Сводка консенсуса хода для трейса и бейджа: rounds, последний verdict, события."""
    reg = _consensus_registry()
    with reg["lock"]:
        state = reg["state"].get(key)
        events = [dict(e) for e in (state.get("events") or [])] if state else []
        rounds = int(state.get("rounds") or 0) if state else 0
    if not events:
        return None
    return {"rounds": rounds or len(events), "verdict": events[-1].get("verdict") or "UNKNOWN", "events": events}


def consensus_trace(key: str) -> list[dict[str, Any]] | None:
    """Поле consensus в savant_trace.jsonl: [{round, verdict, ms, status}] или None."""
    summary = consensus_summary(key)
    return list(summary["events"]) if summary else None


def _consensus_tool_available() -> bool:
    try:
        return consensus_cfg(load_config())["enabled"]
    except Exception:
        return False


def _gate_consensus_tools(tools: Any, cfg: dict[str, Any], level_name: str) -> Any:
    """advisor_consensus в списке tools модели: только plus/ultra и только при enabled."""
    if not isinstance(tools, list):
        return tools

    def _is_consensus(tool: Any) -> bool:
        return isinstance(tool, dict) and ((tool.get("function") or {}).get("name") == ADVISOR_CONSENSUS_TOOL)

    allowed = consensus_cfg(cfg)["enabled"] and level_name in CONSENSUS_LEVELS
    if not allowed:
        return [tool for tool in tools if not _is_consensus(tool)]
    if any(_is_consensus(tool) for tool in tools):
        return tools
    return list(tools) + [{"type": "function", "function": dict(ADVISOR_CONSENSUS_SCHEMA)}]


def _consensus_round_text(round_no: int, claim: str, evidence: str, question: str) -> str:
    blocks = [
        f"ROUND {round_no}: the working model disagrees with a claim from your [quasar:ref] advice.",
        f"CLAIM (disputed):\n{claim}",
    ]
    if evidence.strip():
        blocks.append(f"EVIDENCE (real tool output from the working model):\n{evidence.strip()}")
    blocks.append(f"QUESTION:\n{question}")
    blocks.append("Answer compactly (200-300 words). Start the first line with exactly one status: "
                  "CONCEDE, COMPROMISE, NEED_DATA or HOLD.")
    if round_no > 1:
        blocks.append("This is the FINAL round: NEED_DATA is forbidden — reply CONCEDE, COMPROMISE or HOLD only.")
    return "\n\n".join(blocks)


def handle_advisor_consensus(args: dict[str, Any], session_id: str | None = None, **kwargs: Any) -> str:
    """Агентский тул advisor_consensus: 2 раунда диалога с советником на plus/ultra."""
    args = args if isinstance(args, dict) else {}
    reg = _consensus_registry()
    sid = str(session_id or "").strip()
    with reg["lock"]:
        # Свой контекст хода по session_id (параллельные чаты/делегаты не мешают друг другу);
        # fallback — последний ход процесса, если ядро не передало session_id.
        turn = dict(reg["active"].get(sid) or reg["fallback"] or {})
    key = str(turn.get("key") or "")
    level_name = str(turn.get("level_name") or "")
    client = turn.get("client")
    cfg = turn.get("cfg") or {}
    level = turn.get("level") or {}
    consensus = consensus_cfg(cfg)
    if not consensus["enabled"] or not turn or client is None:
        return "advisor_consensus: консенсус выключен конфигом или нет активного хода."
    if level_name not in CONSENSUS_LEVELS:
        return f"advisor_consensus: доступен только на ступенях plus/ultra (сейчас {level_name or '?'})."
    claim = str(args.get("claim") or "").strip()
    question = str(args.get("question") or "").strip()
    if not claim or not question:
        return "advisor_consensus: нужны непустые поля claim и question."
    evidence = clip_evidence(args.get("evidence") or "", consensus["max_evidence_chars"])
    max_rounds = consensus["max_rounds"]
    with reg["lock"]:
        state = reg["state"].get(key)
        if state is None:
            state = {"rounds": 0, "events": [], "messages": []}
            reg["state"][key] = state
            while len(reg["state"]) > 64:
                reg["state"].popitem(last=False)
        if int(state["rounds"]) >= max_rounds:
            return (f"advisor_consensus: round limit {max_rounds}/{max_rounds} reached; resolve per tie-breaker: "
                    "reversible edits — decide yourself from tool facts; big irreversible forks — "
                    "stop and bring both arguments to the user.")
        round_no = int(state["rounds"]) + 1
        if not state["messages"]:
            prompt = read_protocol(CONSENSUS_PROMPT_FILE).strip()
            if not prompt:
                return "advisor_consensus: промпт planning/advisor_consensus.md не найден."
            state["messages"] = [{"role": "system", "content": prompt}]
        state["messages"].append({"role": "user",
                                  "content": _consensus_round_text(round_no, claim, evidence, question)})
        messages = [dict(m) for m in state["messages"]]

    reference_model = str(level.get("reference") or "quasar-subagent")
    provider = str(level.get("provider") or cfg.get("provider") or "custom")
    timeout = consensus["timeout"]
    ref_kwargs: dict[str, Any] = {
        "model": reference_model,
        "messages": messages,
        "stream": True,
        "stream_options": {"include_usage": True},
        "max_tokens": consensus["max_tokens"],
        "temperature": 0.2,
        "timeout": timeout,
    }
    ref_kwargs = with_reasoning(ref_kwargs, provider, reference_model,
                                str(level.get("reference_effort") or "") or None)
    started = time.monotonic()
    status = "ok"
    answer = ""
    try:
        stream = client._forward(ref_kwargs, cfg, reference_model, None)
        parts: list[str] = []
        for chunk in stream:  # wall-clock дедлайн, как у основного советника
            if (time.monotonic() - started) > timeout:
                status = "truncated"
                try:
                    closer = getattr(stream, "close", None)
                    if callable(closer):
                        closer()
                except Exception:
                    pass
                break
            try:
                if getattr(chunk, "choices", None):
                    piece = getattr(getattr(chunk.choices[0], "delta", None), "content", None) or ""
                    if piece:
                        parts.append(piece)
            except Exception:
                pass
        answer = "".join(parts).strip()
    except Exception as exc:
        status = "fallback"
        logger.warning("советник (consensus) не ответил: %s", exc)
    ms = int((time.monotonic() - started) * 1000)
    if not answer:
        with reg["lock"]:
            state["rounds"] = round_no
            state["events"].append({"round": round_no, "verdict": "ERROR", "ms": ms, "status": status})
        return f"advisor_consensus round {round_no}/{max_rounds}: советник не ответил ({status})."
    verdict = parse_consensus_verdict(answer)
    note = ""
    if round_no >= max_rounds and verdict == "NEED_DATA":
        verdict = "HOLD"  # NEED_DATA в финальном раунде запрещён — считаем как HOLD
        note = "\n[note: NEED_DATA запрещён в финальном раунде — считаю как HOLD]"
    with reg["lock"]:
        state["messages"].append({"role": "assistant", "content": answer})
        state["rounds"] = round_no
        state["events"].append({"round": round_no, "verdict": verdict, "ms": ms, "status": status})
    logger.info("advisor_consensus: раунд %s/%s → %s (%s мс)", round_no, max_rounds, verdict, ms)
    return f"advisor_consensus round {round_no}/{max_rounds}: VERDICT={verdict}{note}\n{answer}"


def register_advisor_consensus_tool() -> bool:
    """Зарегистрировать advisor_consensus в глобальном реестре тулов (идемпотентно).

    toolset=hermes-cli: включённый bundle hermes-cli подмешивает registry-тулы этого
    toolset в набор тулов модели, поэтому тул попадает в valid_tool_names и вызов
    принимается ядром. Телеграм/api_server и прочие hermes-* бандлы получают тул через
    алиасы toolset-ов (get_toolset мержит registry-тулы алиас-цели). Доступность по
    ступеням (plus/ultra) режет create(); провайдер-гейт прячет тул у не-savant моделей.
    """
    try:
        from tools.registry import registry
    except Exception as exc:
        logger.warning("savant: tools.registry недоступен — advisor_consensus не зарегистрирован: %s", exc)
        return False
    try:
        if registry.get_entry(ADVISOR_CONSENSUS_TOOL) is None:
            registry.register(
                name=ADVISOR_CONSENSUS_TOOL,
                toolset="hermes-cli",
                schema=dict(ADVISOR_CONSENSUS_SCHEMA),
                handler=handle_advisor_consensus,
                check_fn=_consensus_tool_available,
                description=ADVISOR_CONSENSUS_SCHEMA["description"],
            )
            logger.info("savant: агентский тул %s зарегистрирован", ADVISOR_CONSENSUS_TOOL)
    except Exception as exc:
        logger.warning("savant: advisor_consensus не зарегистрирован: %s", exc)
        return False
    # Гейт по провайдеру: у не-savant агентов (deepseek/mimo через opencode-go и т.п.)
    # tools.toolsets.agent_tool_drops() выкидывает тул из agent.tools до запроса.
    # Старое ядро без register_provider_gate (до релиза с гейтом) не роняет регистрацию:
    # тул остаётся, гейт включается после обновления ядра.
    try:
        from tools.registry import register_provider_gate
        register_provider_gate(ADVISOR_CONSENSUS_TOOL, PLUGIN_NAME)
    except Exception as exc:
        logger.warning(
            "savant: провайдер-гейт для %s не выставлен (ядро без register_provider_gate?): %s — "
            "тул будет видим всем провайдерам до обновления ядра", ADVISOR_CONSENSUS_TOOL, exc)
    # Алиасы бандлов: hermes-telegram/hermes-api-server/... не содержат registry-тулы
    # hermes-cli, а get_toolset(alias) мержит цель алиаса. Без этого Telegram-сессия
    # (default_toolset=hermes-telegram) не видела advisor_consensus в agent.tools.
    try:
        from tools.toolsets import TOOLSETS
        for bundle in sorted(TOOLSETS):
            if bundle.startswith("hermes-") and bundle != "hermes-cli":
                registry.register_toolset_alias(bundle, "hermes-cli")
    except Exception as exc:
        logger.warning("savant: алиасы hermes-* бандлов не выставлены: %s", exc)
    return True


# ─────────────────────────── клиент ───────────────────────────

class _Completions:
    def __init__(self, owner: SavantClient) -> None:
        self._owner = owner

    def create(self, **kwargs: Any) -> Any:
        return self._owner.create(kwargs)


class _Chat:
    def __init__(self, owner: SavantClient) -> None:
        self.completions = _Completions(owner)


class SavantClient:
    """Фасад вместо openai-клиента: роутит ход и отдаёт запрос реальному провайдеру."""

    def __init__(self, *, config: dict[str, Any] | None = None,
                 client_kwargs: dict | None = None) -> None:
        # config=None (боевой путь) — конфиг читается на каждом ходу через load_config().
        # Явный словарь передают только тесты, которым нужен фиксированный конфиг.
        self.config = config
        self.client_kwargs = dict(client_kwargs or {})
        self.chat = _Chat(self)
        self._decisions: OrderedDict[str, tuple[str, str]] = OrderedDict()
        self._advice: OrderedDict[str, str] = OrderedDict()
        self._advisor_state: OrderedDict[str, dict] = OrderedDict()
        # usage промежуточных вызовов хода: складываем до финального ответа.
        self._turn_usage: OrderedDict[str, dict] = OrderedDict()
        # Состояние храповика: сколько эскалаций уже было и какой effort поднят.
        self._turn_state: OrderedDict[str, dict] = OrderedDict()
        self._lock = threading.Lock()

    # ——— публичный интерфейс, который ждёт ядро ———

    def close(self) -> None:  # ядро закрывает клиент при ребилде
        return None

    def create(self, api_kwargs: dict[str, Any]) -> Any:
        started_at = time.monotonic()
        cfg = self.config or load_config()
        requested = str(api_kwargs.get("model") or "")
        name = tier_name(requested)

        # В /model светится одна модель "quasar-v0.2"; ступени (quasar-<уровень>) принимаем
        # только для отладки через #quasar:<уровень>. Скрытые id портала (quasar-main,
        # quasar-subagent, quasar-zero) — aux/subagent-вызовы — уходят в апстрим как есть.
        # Всё прочее (чужое имя модели: deepseek-v4.1-flash после переключения провайдера,
        # mimo-v2.6-flash и т.п.) провайдер savant НЕ обслуживает: громко пишем в лог и
        # идём обычной лестницей как quasar-v0.2. Раньше чужой id уезжал в апстрим мимо
        # лестницы — так deepseek-v4.1-flash «появлялся» под провайдером savant.
        if requested != MAIN_ID and name not in cfg["levels"]:
            if requested in SAVANT_OWN_IDS:
                return self._forward(api_kwargs, cfg, requested, None)
            logger.warning(
                "savant: модель %r не из провайдера savant — обслуживаю как %s",
                requested or "<пусто>", MAIN_ID)

        # Дебаг-бейдж прошлых ходов вырезаем: иначе модели начнут его копировать.
        messages = strip_badges(list(api_kwargs.get("messages") or []))
        # Правило чтения советника — в стабильный system-блок: добавляется в конец
        # и всегда одинаков, поэтому KV-кэш не сбивается на каждом ходе.
        read_rel = str((cfg.get("planning") or {}).get("advisor_read") or "")
        if read_rel:
            messages = _inject_system(messages, READ_MARKER, read_protocol(read_rel))
        key = turn_key(messages)
        with self._lock:
            decision = self._decisions.get(key)
        if decision is None:
            decision = route_decision(messages, cfg, self.client_kwargs)
            with self._lock:
                self._decisions[key] = decision
                while len(self._decisions) > 128:
                    self._decisions.popitem(last=False)
            logger.info("ход → уровень %s, режим %s (источник %s)",
                        decision["level"], decision["mode"], decision["source"])

        # Домен (dev|general) считается в route_decision и дальше не меняется:
        # ни сдвиг effort, ни смена ступени внутри хода его не переключают.
        domain = str(decision.get("domain") or planning_branch(decision.get("is_dev"), cfg))
        decision["domain"] = domain

        level_name, mode = decision["level"], decision["mode"]
        level = dict(cfg["levels"].get(level_name) or cfg["levels"][cfg["default_level"]])
        # Скейлер effort идёт ДО расчёта совета: при сбросе кэша советник зовётся
        # заново в этом же ходе уже поверх реальных ошибок из истории.
        self._maybe_shift_effort(key, decision, messages, cfg, level)
        # Effort — свойство запроса, а не ступени: None = ключ не шлём вовсе.
        level["effort"] = decision.get("effective_effort")
        provider = str(level.get("provider") or cfg["provider"])

        # Контекст хода для агентского тула advisor_consensus: ядро вызовет его handler
        # посреди этого же хода (тот же turn_key), из него берём советника/лимиты.
        # session_id (из target_extra_body) изолирует параллельные ходы друг от друга.
        _remember_active_turn({"key": key, "client": self, "cfg": cfg, "level": level,
                               "level_name": level_name, "branch": domain, "messages": messages})

        # 1) советник (уровни base/plus/ultra) — один раз на ход, на исходных сообщениях
        advisor_fresh: bool | None = None
        if level.get("reference"):
            advice, advisor_fresh = self._advice_for(key, api_kwargs, cfg, level,
                                                     branch=domain)
            if advice:
                messages = _inject(messages, MARK_REF, advice)

        # 2) директива режима: ссылка на ОРИГИНАЛЬНЫЙ скилл профиля. Плагин не
        # хранит копию протокола — только имя из yaml и маркер; повторно (после
        # skill_view) директива не вставляется.
        if mode in ("plan", "grill"):
            directive = mode_directive(cfg, mode, messages, api_kwargs.get("tools"))
            if directive:
                messages = _inject(messages, mode_marker(mode), directive)

        forwarded = dict(api_kwargs)
        forwarded["messages"] = messages
        # advisor_consensus предлагается модели только на plus/ultra (см. CONSENSUS_LEVELS).
        if isinstance(forwarded.get("tools"), list):
            forwarded["tools"] = _gate_consensus_tools(forwarded["tools"], cfg, level_name)
        # effort ступени (например max у ultra) — напрямую в запрос main-модели:
        # иначе quasar-v0.2 не резолвится в ступень и thinking до mimo не доходит.
        if str(level.get("effort") or ""):
            forwarded = with_reasoning(forwarded, provider, level["model"], str(level["effort"]))
        response = self._forward(forwarded, cfg, level["model"], level)

        # 3) трейс-лог бенчмарка и дебаг-строка в конце ответа
        trace = None
        if cfg.get("trace_log"):
            trace = _new_trace(decision, level, messages,
                               self._advisor_state.get(key), advisor_fresh)
            # Видно, какой потолок вывода реально ушёл провайдеру.
            trace["main"]["max_tokens"] = forwarded.get("max_tokens")
        out = response
        rr_cfg = cfg.get("runaway_retry") or {}
        if forwarded.get("stream") and rr_cfg.get("enabled", True):
            # Штрафы живут ровно один запрос: свежая копия kwargs на ретрай,
            # следующий вызов/ход уходит без них (sticky-состояния нет).
            penalties = {name: float(rr_cfg[name]) for name in
                         ("presence_penalty", "frequency_penalty")
                         if rr_cfg.get(name) is not None}

            def _retry_once() -> Any:
                retry_kwargs = dict(forwarded)
                retry_kwargs.update(penalties)
                # Та же main-модель: KV-кэш тяжёлой сессии не теряем.
                return self._forward(retry_kwargs, cfg, level["model"], level)

            out = runaway_guard_stream(
                out, _retry_once,
                hold_chars=int(rr_cfg.get("hold_chars") or 3000),
                max_retries=int(rr_cfg.get("max_retries") or 1),
                trace=trace,
                retry_note={"model": level["model"], **penalties})
        dg_cfg = cfg.get("degenerate_guard") or {}
        if dg_cfg.get("enabled", True):
            # Дегенерация main-ответа: не отдавать мусор и один раз повторить
            # на резервной модели (по умолчанию quasar-subagent —
            # deepseek-v4.1-flash). Штрафы runaway-ретрая тут не повторяем.
            fallback_model = str(dg_cfg.get("fallback_model") or "quasar-subagent")
            dg_retries = int(dg_cfg.get("max_retries") or 1)

            def _degen_retry() -> Any:
                fb_level = dict(level)
                fb_level["model"] = fallback_model
                fb_level.pop("effort", None)
                fb_kwargs = dict(forwarded)
                return self._forward(fb_kwargs, cfg, fallback_model, fb_level)

            if forwarded.get("stream"):
                out = degenerate_guard_stream(
                    out, _degen_retry,
                    trace=trace,
                    retry_note={"from": level["model"], "fallback": fallback_model},
                    max_retries=dg_retries)
            else:
                dg_reason = _response_degenerate(out)
                if dg_reason and dg_retries > 0:
                    logger.warning("ответ деградировал (%s) — ретрай на резервной модели %s",
                                   dg_reason, fallback_model)
                    if isinstance(trace, dict):
                        trace.setdefault("main", {})["degenerate"] = {
                            "reason": dg_reason, "from": level["model"],
                            "fallback": fallback_model, "retries": 1}
                    try:
                        out = _degen_retry()
                    except Exception:
                        logger.warning("ретрай после дегенерации не удался", exc_info=True)

        if cfg.get("debug_badge"):
            advisor_state = self._advisor_state.get(key)
            consensus_state = consensus_summary(key)
            if forwarded.get("stream"):
                # think-токены приходят в usage-чанке: бейдж считаем в конце стрима.
                def _badge_builder(_usage: dict | None = None) -> str:
                    return build_badge(decision, level, advisor_state, advisor_fresh,
                                       think_tokens=(_usage or {}).get("reasoning_tokens"),
                                       consensus=consensus_state)
                out = _append_badge_stream(out, _badge_builder)
            else:
                think = _usage_dict(getattr(response, "usage", None)).get("reasoning_tokens")
                badge = build_badge(decision, level, advisor_state, advisor_fresh,
                                    think_tokens=think, consensus=consensus_state)
                logger.debug("бейдж → %s", badge)
                out = _append_badge(out, badge)
        if trace is not None:
            if forwarded.get("stream"):
                # Трейс-обёртка снаружи: дописывает запись, когда стрим дочитан.
                return _trace_stream(out, trace, cfg, started_at,
                                     lambda rec, tc: self._finish_trace(cfg, rec, key, tc))
            _fill_main_trace(trace, out)
            trace["turn_ms"] = int((time.monotonic() - started_at) * 1000)
            self._finish_trace(cfg, trace, key, bool(trace["main"].get("tool_calls")))
        return out

    # ——— внутреннее ———

    def _finish_trace(self, cfg: dict[str, Any], record: dict[str, Any], key: str,
                      tool_calls: bool) -> None:
        """Одна строка трейса на ход: usage складывается, строка — на финальном вызове.

        Промежуточные вызовы (с ``tool_calls``) только копят usage и счётчик —
        иначе в логе появлялось бы несколько строк на один ход.
        """
        usage = record["main"].get("usage") or {}
        # Консенсус-раунды копятся в состоянии хода по мере вызовов тула advisor_consensus;
        # на запись трейса кладём актуальный список [{round, verdict, ms, status}].
        record["consensus"] = consensus_trace(key)
        with self._lock:
            turn = self._turn_usage.get(key)
            if turn is None:
                turn = {"usage": {}, "calls": 0, "tool_calls": False}
                self._turn_usage[key] = turn
            turn["calls"] = int(turn.get("calls") or 0) + 1
            turn["usage"] = _merge_usage(turn.get("usage") or {}, usage)
            turn["tool_calls"] = bool(turn.get("tool_calls")) or bool(tool_calls)
            merged = dict(turn["usage"])
            calls = turn["calls"]
            used_tools = bool(turn["tool_calls"])
            if not tool_calls:
                self._turn_usage.pop(key, None)  # ход закончен финальным текстом
        record["main"]["usage"] = merged
        record["main"]["calls"] = calls
        record["main"]["tool_calls"] = used_tools
        if tool_calls:
            logger.debug("трейс: промежуточный вызов, жду финальный ответ хода")
            return
        _write_trace(cfg, record)

    def _maybe_shift_effort(self, key: str, decision: dict[str, Any], messages: list[dict],
                            cfg: dict[str, Any], level: dict[str, Any]) -> None:
        """Двусторонний сдвиг effort на ТЕКУЩЕЙ основной модели (±1 по шкале семейства).

        Модель и ступень внутри хода не меняются — только reasoning_effort, поэтому
        KV-кэш хода не сбрасывается. Скан идёт только по НОВЫМ tool-результатам
        (курсор ``tools_seen``), иначе старые сбои из истории зовут jev на каждом вызове.
        Сдвиг подтверждает jev (noul): ``need_deeper`` для UP, ``is_routine`` для DOWN;
        ошибка или таймаут jev — сдвига нет, ход продолжается.
        """
        base_effort = level.get("effort")
        if not cfg.get("effort_scaling_enabled"):
            decision.setdefault("effective_effort", base_effort)
            return
        family = effort_family(str(level.get("model") or ""))
        scale = EFFORT_SCALES.get(family or "")
        if not scale:
            decision.setdefault("effective_effort", base_effort)
            return
        warn_scale_mismatch(str(level.get("provider") or cfg["provider"]),
                            str(level.get("model") or ""), scale)
        cooldown = int(cfg.get("shift_cooldown_tools") or 0)
        max_shifts = int(cfg.get("max_effort_shifts") or 0)
        threshold = float(cfg.get("shift_threshold") or 0.65)
        routine_need = int(cfg.get("routine_streak_tools") or 3)

        with self._lock:
            state = self._turn_state.get(key)
            if state is None:
                state = {"tier": decision.get("level"), "model": level.get("model"),
                         "idx": effort_index(scale, base_effort), "shifts": 0,
                         "tools_seen": 0, "last_shift_at": 0, "fail_streak": 0,
                         "ok_streak": 0, "advisor_refresh_used": False}
                self._turn_state[key] = state
                while len(self._turn_state) > 128:
                    self._turn_state.popitem(last=False)
            decision["effective_effort"] = scale[state["idx"]]

        turn_tools = [m for m in _turn_messages(messages)
                      if isinstance(m, dict) and m.get("role") == "tool"]
        new_tools = turn_tools[state["tools_seen"]:]
        if not new_tools:
            return
        state["tools_seen"] = len(turn_tools)
        for message in new_tools:
            if _tool_failed(message):
                state["fail_streak"] += 1
                state["ok_streak"] = 0
            else:
                state["ok_streak"] += 1
                state["fail_streak"] = 0

        question = instructions = None
        direction = 0
        if state["fail_streak"] >= 2:
            direction, question = 1, "need_deeper"
            instructions = ("Нужно ли поднять reasoning effort модели на ступень выше: "
                            "ход застревает, ответы поверхностные, решения требуют большей глубины?")
        elif state["ok_streak"] >= routine_need and state["idx"] > 0:
            direction, question = -1, "is_routine"
            instructions = ("Выглядит ли ход рутиной: простые успешные шаги без нетривиальных решений?")
        if not question:
            return
        if state["shifts"] >= max_shifts:
            return
        if state["tools_seen"] - state["last_shift_at"] < cooldown:
            return

        at_top = direction > 0 and state["idx"] >= len(scale) - 1
        if at_top:
            # Поднять некуда: если ступень с советником — один раз за ход
            # сбрасываем его кэш и перевызываем поверх реальных ошибок.
            if not level.get("reference") or state["advisor_refresh_used"]:
                return
        target_idx = state["idx"] + direction
        if not at_top and (target_idx < 0 or target_idx >= len(scale)):
            return

        score = systemone_shift(question, instructions, messages, cfg, self.client_kwargs)
        if score is None or score < threshold:
            return

        if at_top:
            state["advisor_refresh_used"] = True
            state["last_shift_at"] = state["tools_seen"]
            with self._lock:
                self._advice.pop(key, None)
                self._advisor_state.pop(key, None)
            logger.info("effort уже на максимуме: советник перевызывается (jev %.2f)", score)
            return

        from_effort = scale[state["idx"]]
        to_effort = scale[target_idx]
        state["idx"] = target_idx
        state["shifts"] += 1
        state["last_shift_at"] = state["tools_seen"]
        state["fail_streak"] = state["ok_streak"] = 0
        decision["effective_effort"] = to_effort
        decision["effort_scaling"] = {"from": from_effort, "to": to_effort,
                                      "dir": "up" if direction > 0 else "down",
                                      "shift_conf": round(float(score), 3),
                                      "question": question,
                                      "tools_at": state["tools_seen"]}
        logger.info("effort-scaling: %s→%s (%s, %s, jev %.2f, тулов %d)",
                    from_effort or "auto", to_effort or "auto",
                    decision["effort_scaling"]["dir"], question, score,
                    state["tools_seen"])

    def _advice_for(self, key: str, api_kwargs: dict, cfg: dict, level: dict,
                    branch: str = "dev") -> tuple[str, bool]:
        """Совет один раз на ход: дальше переиспользуем по ключу хода.

        Возвращает (текст совета, был ли это свежий вызов). Пустой совет тоже
        кэшируем — после ошибки ход не пытается звать советника на каждом
        tool-вызове.
        """
        with self._lock:
            if key in self._advice:
                return self._advice[key], False
        advice = self._reference(api_kwargs, cfg, level, key=key, branch=branch)
        with self._lock:
            self._advice[key] = advice
            while len(self._advice) > 64:
                self._advice.popitem(last=False)
        return advice, True

    def _reference(self, api_kwargs: dict, cfg: dict, level: dict, key: str = "",
                   branch: str = "dev") -> str:
        """Советник: нормализованная история, свой таймаут и свой потолок текста.

        Статус (ok / truncated / fallback) пишется в ``self._advisor_state[key]`` —
        его же подставляет debug-бейдж. Ошибка или таймаут не роняют ход:
        основная модель работает без блока ``[quasar:ref]``.
        """
        reference_model = str(level.get("reference") or "")
        if not reference_model:
            return ""
        provider = str(level.get("provider") or cfg["provider"])
        # Таймаут своей ступени важнее общего запасного: plus/ultra думают дольше base.
        timeout = float(level.get("reference_timeout") or cfg.get("reference_timeout") or 25)
        limit = int(level.get("advisor_max_chars") or 4000)
        started = time.monotonic()
        state: dict[str, Any] = {
            "status": "fallback", "ms": 0, "chars": 0, "model": reference_model, "error": "",
            # Советчик звался именно сейчас: для трейса хода важнее, чем флаг кэша.
            "fresh": True,
        }

        def _store() -> None:
            if not key:
                return
            with self._lock:
                self._advisor_state[key] = state
                while len(self._advisor_state) > 64:
                    self._advisor_state.popitem(last=False)

        # Текст советника: файл ступени ВНУТРИ каталога ветки (dev|general);
        # нет файла в ветке — фолбэк на корень, иначе — общий ADVISOR_PROMPT.
        prompt_path = advisor_prompt_path(cfg, level, branch)
        prompt = (read_protocol(prompt_path) if prompt_path else "").strip() or ADVISOR_PROMPT
        state["prompt"] = prompt_path
        request_text, _ = _last_user(list(api_kwargs.get("messages") or []))
        state["request_preview"] = str(request_text)[:800]

        ref_kwargs = {
            "model": reference_model,
            "messages": advisor_messages(list(api_kwargs.get("messages") or []), prompt),
            # Стрим: пока модель думает, чанки идут по сокету, поэтому HTTP
            # read-timeout не обрывает долгий reasoning тишиной.
            "stream": True,
            "stream_options": {"include_usage": True},
            # Жёсткий потолок токенов: reasoning входит в max_tokens, поэтому
            # совет не может накрутить 15k reasoning на один ответ.
            "max_tokens": int(level.get("advisor_max_tokens") or 4000),
            "temperature": api_kwargs.get("temperature", 0.3),
            "timeout": timeout,
        }
        ref_kwargs = with_reasoning(ref_kwargs, provider, reference_model,
                                    str(level.get("reference_effort") or "") or None)
        # Wall-clock дедлайн: HTTP read-timeout сбрасывается на каждом токене,
        # поэтому тишину/дриблинг контролируем сами внутри цикла чтения чанков.
        cut_by_deadline = False
        try:
            stream = self._forward(ref_kwargs, cfg, reference_model, None)
            parts: list[str] = []
            usage: dict[str, Any] = {}
            finish_reason: Any = None
            for chunk in stream:
                if (time.monotonic() - started) > timeout:
                    cut_by_deadline = True
                    break
                try:
                    chunk_usage = getattr(chunk, "usage", None)
                    if chunk_usage:
                        usage = _usage_dict(chunk_usage) or usage
                except Exception:
                    pass
                try:
                    if getattr(chunk, "choices", None):
                        choice = chunk.choices[0]
                        piece = getattr(getattr(choice, "delta", None), "content", None) or ""
                        if piece:
                            parts.append(piece)
                        finish_reason = getattr(choice, "finish_reason", None) or finish_reason
                except Exception:
                    pass
            content = "".join(parts).strip()
            if cut_by_deadline:
                try:
                    closer = getattr(stream, "close", None)
                    if callable(closer):
                        closer()
                except Exception:
                    pass
        except Exception as exc:
            state["ms"] = int((time.monotonic() - started) * 1000)
            state["error"] = f"{type(exc).__name__}: {exc}"[:200]
            logger.warning("советник не ответил (%s), ход идёт без совета", exc)
            _store()
            return ""

        state["ms"] = int((time.monotonic() - started) * 1000)
        # Для трейса: usage (из финального чанка) и полный ответ советника.
        state["usage"] = usage
        state["response"] = str(content)[:20000]
        if not content:
            # Всё ушло в reasoning и не пришло вовремя: совета нет, ход идёт дальше.
            state["error"] = ("wall-clock timeout: совет не пришёл" if cut_by_deadline
                              else "пустой ответ")
            _store()
            return ""
        if len(content) > limit:
            content = content[:limit] + "\n…[обрезано]"
            state["status"] = "truncated"
        elif cut_by_deadline:
            content += "\n…[truncated]"
            state["status"] = "truncated"
            state["error"] = "wall-clock timeout"
        elif finish_reason == "length":
            # Потолок advisor_max_tokens: текст обрезан самой моделью.
            content += "\n…[truncated]"
            state["status"] = "truncated"
        else:
            state["status"] = "ok"
        state["chars"] = len(content)
        _store()
        return "Советник по задаче:\n" + content

    def _forward(self, api_kwargs: dict, cfg: dict, model: str, level: dict | None) -> Any:
        provider = str((level or {}).get("provider") or cfg["provider"])
        kwargs = dict(api_kwargs)
        kwargs["model"] = model
        client = target_client(provider, model, self.client_kwargs)
        try:
            return client.chat.completions.create(**kwargs)
        except Exception as exc:
            status = getattr(exc, "status_code", None)
            if status not in (401, 403, 429):
                raise
            failed_key = str(getattr(client, "api_key", "") or "")
            # 403 (план закончился), 401 (ключ отозван) и 429 (лимит) тем же ключом не
            # лечатся. Помечаем ключ exhausted в пуле и берём следующий живой; тот же
            # мёртвый ключ повторно не отправляем.
            next_key = rotate_pool_key(provider, failed_key, status)
            if not next_key or next_key == failed_key:
                logger.warning("%s от %s: следующего живого ключа в пуле нет (ключ …%s)",
                               status, provider, failed_key[-4:])
                raise
            logger.warning("%s от %s — ключ …%s помечен exhausted, беру следующий …%s",
                           status, provider, failed_key[-4:], next_key[-4:])
            client = target_client(provider, model, self.client_kwargs, refresh=True)
            return client.chat.completions.create(**kwargs)
