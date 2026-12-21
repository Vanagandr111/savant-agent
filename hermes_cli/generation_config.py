"""Dynamic generation overrides (``generation`` block) for the main chat.

All values default to ``None`` ("Auto"): a ``None`` field is never placed in the API request.
The block is read fresh on every request by ``agent.fast_mode.effective_request_overrides`` and
is intentionally NOT part of the gateway's agent cache-busting config keys — moving a slider or
saving settings must not rebuild the cached AIAgent.
"""

from __future__ import annotations

import json
import math
from typing import Any

GENERATION_KEYS: tuple[str, ...] = (
    "temperature",
    "top_p",
    "frequency_penalty",
    "presence_penalty",
    "max_tokens",
)

GENERATION_DEFAULTS: dict[str, float | int | None] = {key: None for key in GENERATION_KEYS}

# inclusive (min, max) for every float-valued key
GENERATION_RANGES: dict[str, tuple[float, float]] = {
    "temperature": (0.0, 2.0),
    "top_p": (0.0, 1.0),
    "frequency_penalty": (-2.0, 2.0),
    "presence_penalty": (-2.0, 2.0),
}

_RESET = "__reset__"


class GenerationConfigError(ValueError):
    """A generation update that cannot be persisted (bad type, unknown key, out of range)."""


def validate_generation_value(key: str, value: Any) -> float | int | None:
    """Validate one ``generation.<key>`` value; ``None`` clears the override."""
    if key not in GENERATION_KEYS:
        raise GenerationConfigError(f"unknown generation field: {key}")
    if value is None:
        return None
    if key == "max_tokens":
        if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
            raise GenerationConfigError("max_tokens must be an integer greater than 0")
        return int(value)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise GenerationConfigError(f"{key} must be a number or null")
    number = float(value)
    if not math.isfinite(number):
        raise GenerationConfigError(f"{key} must be a finite number")
    low, high = GENERATION_RANGES[key]
    if number < low or number > high:
        raise GenerationConfigError(f"{key} must be between {low} and {high}")
    return number


def parse_generation_update(value: Any) -> dict[str, Any]:
    """Parse a ``config.set generation`` value: a dict/JSON object, or ``"reset"``.

    Partial dicts are accepted; each present key is validated (``null`` clears it). Returns a
    validated patch, or ``{"__reset__": True}`` for a full reset to null.
    """
    if isinstance(value, str):
        text = value.strip()
        if text.lower() == "reset":
            return {_RESET: True}
        try:
            value = json.loads(text)
        except Exception as exc:
            raise GenerationConfigError("generation must be an object, a JSON object, or 'reset'") from exc
    if not isinstance(value, dict):
        raise GenerationConfigError("generation must be an object, a JSON object, or 'reset'")
    unknown = sorted(set(value) - set(GENERATION_KEYS))
    if unknown:
        raise GenerationConfigError(f"unknown generation field(s): {', '.join(unknown)}")
    return {key: validate_generation_value(key, raw) for key, raw in value.items()}


def merge_generation_patch(current: Any, patch: dict[str, Any]) -> dict[str, float | int | None]:
    """Apply a parsed patch over the current (possibly partial/raw) block; returns all keys."""
    if patch.get(_RESET):
        return dict(GENERATION_DEFAULTS)
    merged = normalize_generation_block(current)
    for key, value in patch.items():
        if key in GENERATION_KEYS:
            merged[key] = value
    return merged


def normalize_generation_block(raw: Any) -> dict[str, float | int | None]:
    """Full five-key block; invalid/missing individual values read as ``None`` (Auto)."""
    out: dict[str, float | int | None] = dict(GENERATION_DEFAULTS)
    if not isinstance(raw, dict):
        return out
    for key in GENERATION_KEYS:
        if key not in raw:
            continue
        try:
            out[key] = validate_generation_value(key, raw[key])
        except GenerationConfigError:
            out[key] = None
    return out


def configured_generation(cfg: dict[str, Any] | None = None) -> dict[str, float | int | None]:
    """Current ``generation`` block (all five keys) from config.yaml, defaults filled in."""
    if cfg is None:
        try:
            from hermes_cli.config import load_config_readonly
            cfg = load_config_readonly()
        except Exception:
            cfg = {}
    return normalize_generation_block((cfg or {}).get("generation") if isinstance(cfg, dict) else None)


def generation_request_overrides(cfg: dict[str, Any] | None = None) -> dict[str, float | int]:
    """Only the non-None generation fields, ready to layer into ``request_overrides``."""
    return {key: value for key, value in configured_generation(cfg).items() if value is not None}
