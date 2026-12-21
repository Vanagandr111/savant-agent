"""Resolve the real auxiliary route for Atlas guide/translator tasks.

Savant's Smart mode pins helper auxiliary tasks to one cheap model.  Atlas
modules must follow that route when their own slot is empty / auto / smart,
and use the explicit task route when the user pinned one.
"""

from __future__ import annotations

import collections
import os
from typing import Any, Optional

_CHEAP_HINTS = ("flash", "mini", "haiku", "cheap", "fast", "small", "lite")
_SMART_SLOTS = (
    "title_generation",
    "compression",
    "skills_hub",
    "approval",
    "profile_describer",
    "goal_judge",
    "group_router",
    "curator",
    "atlas_librarian",
    "atlas_translator",
)
_SENTINELS = {"", "auto", "smart", "default"}


def _route_from_entry(entry: Any) -> Optional[dict[str, str]]:
    if not isinstance(entry, dict):
        return None
    provider = str(entry.get("provider") or "").strip()
    model = str(entry.get("model") or "").strip()
    if provider.lower() in _SENTINELS or model.lower() in _SENTINELS:
        return None
    base_url = str(entry.get("base_url") or "").strip()
    api_key = str(entry.get("api_key") or "").strip()
    key_env = str(entry.get("key_env") or entry.get("api_key_env") or "").strip()
    if not api_key and key_env:
        api_key = str(os.environ.get(key_env) or "").strip()
    api_mode = str(entry.get("api_mode") or "").strip()
    return {
        "provider": provider,
        "model": model,
        "base_url": base_url,
        "api_key": api_key,
        "api_mode": api_mode,
    }


def _as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _load_config() -> dict[str, Any]:
    try:
        from hermes_cli.config import load_config_readonly

        config = load_config_readonly()
        return config if isinstance(config, dict) else {}
    except Exception:
        return {}


def _is_cheap_model(model: str) -> bool:
    lowered = model.lower()
    return any(hint in lowered for hint in _CHEAP_HINTS)


def _smart_route(config: dict[str, Any], task: str) -> Optional[dict[str, str]]:
    raw_aux = config.get("auxiliary")
    aux: dict[str, Any] = raw_aux if isinstance(raw_aux, dict) else {}
    candidates: list[tuple[dict[str, str], str]] = []
    for name, entry in aux.items():
        if str(name) == task:
            continue
        route = _route_from_entry(entry)
        if route:
            candidates.append((route, str(name)))
    # Explicit Smart-slot pins win; then any pinned cheap helper route by popularity.
    def key(item: tuple[dict[str, str], str]) -> tuple[int, int, str]:
        route, name = item
        return (
            1 if name in _SMART_SLOTS else 0,
            1 if _is_cheap_model(route["model"]) else 0,
            f"{route['provider']}::{route['model']}",
        )

    if candidates:
        preferred = [item for item in candidates if key(item)[:2] == (1, 1)]
        pool = preferred or [item for item in candidates if key(item)[1] == 1] or candidates
        counts = collections.Counter(
            (item[0]["provider"], item[0]["model"], item[0]["base_url"], item[0]["api_key"], item[0]["api_mode"])
            for item in pool
        )
        best = max(counts.items(), key=lambda pair: (pair[1], _is_cheap_model(pair[0][1]), pair[0][0], pair[0][1]))[0]
        provider, model, base_url, api_key, api_mode = best
        return {"provider": provider, "model": model, "base_url": base_url, "api_key": api_key, "api_mode": api_mode}
    # Fast map from the existing Smart/delegation configuration.
    try:
        fast_map = config.get("delegation", {}).get("model_map", {}).get("backends", {}).get("model_map", {})
        options = fast_map.get("options") if isinstance(fast_map, dict) else None
        default_name = str(fast_map.get("default") or "fast") if isinstance(fast_map, dict) else "fast"
        chosen = None
        if isinstance(options, list):
            for option in options:
                if isinstance(option, dict) and str(option.get("name") or "") == default_name:
                    chosen = option
                    break
            if chosen is None and options and isinstance(options[0], dict):
                chosen = options[0]
        route = _route_from_entry(chosen)
        if route:
            return route
    except Exception:
        pass
    try:
        delegation = _as_dict(config.get("delegation"))
        model_map = _as_dict(delegation.get("model_map"))
        backends = _as_dict(model_map.get("backends"))
        fast_map = _as_dict(backends.get("model_map"))
        options = fast_map.get("options")
        default_name = str(fast_map.get("default") or "fast")
        chosen = None
        if isinstance(options, list):
            for option in options:
                if isinstance(option, dict) and str(option.get("name") or "") == default_name:
                    chosen = option
                    break
            if chosen is None and options and isinstance(options[0], dict):
                chosen = options[0]
        route = _route_from_entry(chosen)
        if route:
            return route
    except Exception:
        pass
    return None


def resolve_atlas_aux_route(task: str) -> dict[str, str]:
    """Return provider/model/endpoint route for an Atlas auxiliary task."""
    from agent.auxiliary_task_config import _get_auxiliary_task_config

    task = str(task or "").strip()
    try:
        own = _get_auxiliary_task_config(task) or {}
    except Exception:
        own = {}
    explicit = _route_from_entry(own)
    if explicit:
        return {**explicit, "task": task, "source": "explicit"}
    config = _load_config()
    smart = _smart_route(config, task)
    if smart:
        return {**smart, "task": task, "source": "smart"}
    return {
        "task": task,
        "source": "auto",
        "provider": "auto",
        "model": "",
        "base_url": "",
        "api_key": "",
        "api_mode": "",
    }


def describe_atlas_aux_route(task: str) -> str:
    route = resolve_atlas_aux_route(task)
    provider = route.get("provider") or "auto"
    model = route.get("model") or "main"
    return f"{provider}:{model}"
