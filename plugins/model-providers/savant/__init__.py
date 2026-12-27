"""Savant — плагин-провайдер Hermes.

В /model пользователь видит одну модель ``quasar-v0.2`` с уровнями ``quasar-<уровень>``.
Внутри каждый ход юзера роутер выбирает уровень, а запрос уходит в реальный провайдер
с подменённой моделью. Контекст, тулы и стрим проходят через ядро Hermes без изменений.

Перенос на другой Hermes: скопировать этот каталог в ``$HERMES_HOME/plugins/model-providers/``
и поправить ``savant.yaml`` под местные модели. Подробности — README.md.
"""

from __future__ import annotations

import logging
import os
import sys

_DIR = os.path.dirname(os.path.abspath(__file__))
if _DIR not in sys.path:
    sys.path.insert(0, _DIR)

import importlib as _importlib

# Плагин перезагружается командами hermes plugins disable/enable: ядро сбрасывает
# сам пакет, а savant_core импортируется как верхнеуровневый модуль и в противном
# случае остаётся в sys.modules со старым кодом. Перечитываем явно.
if "savant_core" in sys.modules:
    savant_core = _importlib.reload(sys.modules["savant_core"])
else:
    import savant_core  # каталог плагина добавлен в sys.path выше

from providers import register_provider
from providers.base import ProviderProfile

logger = logging.getLogger(savant_core.PLUGIN_NAME)

# Диагностика: какая версия ядра реально загружена в процессе.
logger.debug("__init__ загружен, ядро BUILD_ID=%s", "после.reload" if "savant_core" in sys.modules else "первый.импорт")


class SavantProfile(ProviderProfile):
    """Провайдер, который не ходит в сеть сам: его клиент — роутер Savant."""

    def create_client(self, **client_kwargs):  # открытый контракт ядра
        # config=None: клиент читает savant.yaml на каждом ходу (кэш по mtime).
        # Со снимком конфига, взятым при создании клиента, правки yaml не доезжали
        # до живого шлюза — бейдж и трейс оставались выключенными до рестарта.
        return savant_core.SavantClient(config=None, client_kwargs=client_kwargs)

    def fetch_models(self, *, api_key: str = "", base_url=None, timeout: float = 8.0):
        # В /model юзер видит одну модель; ступени скрыты внутри.
        return [savant_core.MAIN_ID]

    def discover_models(self, **kwargs):
        """Пикер моделей: только ``quasar-v0.2``, ступени внутри.

        Возвращаем список id (как ``fetch_models``), чтобы пикер не увидел
        ``quasar-<ступень>`` ни из этого метода, ни из ``fallback_models``.
        """
        return [savant_core.MAIN_ID]

    def resolve_api_key_secret(self):
        # Ключей у Savant нет: credentials берутся у целевого провайдера при каждом вызове.
        return (f"{savant_core.PLUGIN_NAME}-local", "plugin")

    def missing_credentials_hint(self):
        return None

    def validate_setup_api_key(self, api_key: str = "", *, base_url: str = "") -> bool:
        return True

    def setup_status(self, **kwargs):
        return {
            "available": True,
            "logged_in": True,
            "plan": savant_core.PLUGIN_NAME,
            "detail": "Внутренний провайдер: ключи и эндпоинты берутся у целевого провайдера",
            "login_command": "",
        }

    def supported_reasoning_efforts(self, model: str | None):
        # Словарь шире провайдерского: сюда входит max (рабочее ultra у opencode)
        # и ultra (внутреннее слово Hermes, в savant.yaml его заменяют на max).
        return ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")

    def build_api_kwargs_extras(self, *, reasoning_config=None, model=None, **context):
        return savant_core.target_api_kwargs_extras(model, reasoning_config, context)

    def build_extra_body(self, *, session_id=None, **context):
        return savant_core.target_extra_body({"session_id": session_id, **context})

    def get_model_context_length(self, model: str | None) -> int | None:
        return 1048576

    def get_max_tokens(self, model: str | None):
        # Без этого кап вывода не передавался и модель рвалась на длинных ответах.
        return savant_core.MAX_OUTPUT_TOKENS


def _capabilities() -> dict:
    return {
        savant_core.MAIN_ID: {
            "supports_reasoning": True,
            "supports_vision": True,
            "supports_tools": True,
            "context_window": 1048576,
            "max_output_tokens": savant_core.MAX_OUTPUT_TOKENS,
            "model_family": savant_core.MAIN_ID.split("-", 1)[0],
        }
    }


savant_profile = SavantProfile(
    name=savant_core.PLUGIN_NAME,
    aliases=("savant-levels",),
    display_name=savant_core.PLUGIN_DISPLAY,
    description="Одна модель, скрытая лестница уровней: роутер + режимы plan/grill",
    auth_type="api_key",
    # env_vars обязателен: без него ядро не создаёт строку провайдера и падает
    # с "Unknown provider". Ключ Savant'у не нужен — см. resolve_api_key_secret().
    env_vars=(f"{savant_core.PLUGIN_NAME.upper()}_API_KEY",),
    base_url=f"https://{savant_core.PLUGIN_NAME}.invalid/v1",
    api_mode="chat_completions",
    supports_streaming=True,
    default_aux_model="quasar-subagent",
    fallback_models=[savant_core.MAIN_ID],
    model_capabilities=_capabilities(),
)

register_provider(savant_profile)
logger.debug("профиль провайдера зарегистрирован (%s)", ", ".join(savant_core.level_ids(savant_core.DEFAULT_CONFIG)))

# Встроенные скиллы режимов (plan, grill-me) из плагина раскладываем в ~/.hermes/skills:
# на чистой машине/после апдейта payload их там нет, а mode_skills ссылается на них.
# Идемпотентно, существующие копии юзера не затираются; импорт плагина не падает.
try:
    savant_core.ensure_bundled_skills()
except Exception as _exc:  # pragma: no cover - защита импорта от любых сбоев ФС
    logger.warning("savant: ensure_bundled_skills при загрузке не отработал: %s", _exc)

# Агентский тул advisor_consensus: kind=model-provider не проходит lifecycle
# PluginManager, поэтому кладём тул в tools.registry напрямую (hermes-cli bundle).
try:
    savant_core.register_advisor_consensus_tool()
except Exception as _exc:  # pragma: no cover
    logger.warning("savant: register_advisor_consensus_tool при загрузке не отработал: %s", _exc)


def _re_register() -> None:
    """Повторная регистрация через 2 секунды.

    В долгих процессах (gateway, chat) первый проход может пройти раньше
    синхронизации реестра провайдеров, и провайдер остаётся невидимым.
    Повторный register_provider безвреден и сразу синхронизирует реестр.
    """
    try:
        register_provider(savant_profile)
    except Exception:
        pass


try:
    import threading as _threading

    _timer = _threading.Timer(2.0, _re_register)
    _timer.daemon = True
    _timer.start()
except Exception:
    pass
