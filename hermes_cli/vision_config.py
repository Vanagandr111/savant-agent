"""Vision "eyes" mode settings: explicit modes over the config primitives.

``native`` → ``agent.image_input_mode = "native"``.
``aux_fast`` → ``agent.image_input_mode = "text"`` + ``auxiliary.vision.prompt_mode = "fast"``.
``aux_detailed`` → ``agent.image_input_mode = "text"`` + ``auxiliary.vision.prompt_mode = "detailed"``.
``off`` → ``vision.enabled = false`` (global eyes kill switch; keeps the last routing mode).

``agent.image_input_mode`` is always written explicitly as ``native`` or ``text`` — never left at
``auto`` after a mode switch, because in ``auto`` an explicit ``auxiliary.vision`` model overrides
native routing (``agent/image_routing.py::_explicit_aux_vision_override``).

``vision.enabled`` is the master switch read by every image-viewing lane (routing, vision tools,
inbound enrichment, Computer Use, MCP images and history replay). It defaults to true.
"""

from __future__ import annotations

from typing import Any

VISION_MODES: tuple[str, ...] = ("native", "aux_fast", "aux_detailed", "off")
PROMPT_MODES: tuple[str, ...] = ("fast", "detailed")


def vision_enabled(cfg: dict[str, Any] | None = None) -> bool:
    """True unless the profile explicitly turned the eyes master switch off.

    Reads the top-level ``vision.enabled`` leaf (default true). A missing or
    unreadable config is treated as enabled, matching the legacy behaviour.
    """
    if cfg is None:
        try:
            from hermes_cli.config import load_config_readonly
            cfg = load_config_readonly()
        except Exception:
            return True
    if not isinstance(cfg, dict):
        return True
    vision = cfg.get("vision")
    raw = vision.get("enabled", True) if isinstance(vision, dict) else True
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, int):
        return raw != 0
    return str(raw).strip().lower() not in {"0", "false", "off", "no"}


def normalize_vision_mode(value: Any) -> str:
    """Validate a client vision-mode pick (case/space tolerant). Raises ValueError."""
    mode = str(value or "").strip().lower()
    if mode not in VISION_MODES:
        raise ValueError(f"vision_mode must be one of: {', '.join(VISION_MODES)}")
    return mode


def vision_mode_updates(mode: str) -> dict[str, str]:
    """Dotted config leaves written for *mode* (already normalized). Never ``auto``."""
    mode = normalize_vision_mode(mode)
    if mode == "off":
        return {"vision.enabled": False}
    if mode == "native":
        return {"vision.enabled": True, "agent.image_input_mode": "native"}
    prompt_mode = "fast" if mode == "aux_fast" else "detailed"
    return {
        "vision.enabled": True,
        "agent.image_input_mode": "text",
        "auxiliary.vision.prompt_mode": prompt_mode,
    }


def resolve_vision_mode(cfg: dict[str, Any] | None = None) -> str:
    """Compute the current UI mode from config (inverse of :func:`vision_mode_updates`).

    The master switch off → ``off``. Explicit ``native`` → native. ``text`` → aux_fast /
    aux_detailed from prompt_mode. ``auto`` (a legacy/unconfigured file) reports aux when an
    explicit auxiliary.vision backend forces the text route in ``auto``, else native.
    """
    if cfg is None:
        try:
            from hermes_cli.config import load_config_readonly
            cfg = load_config_readonly()
        except Exception:
            cfg = {}
    cfg = cfg if isinstance(cfg, dict) else {}
    if not vision_enabled(cfg):
        return "off"
    agent_cfg = cfg.get("agent") if isinstance(cfg.get("agent"), dict) else {}
    auxiliary = cfg.get("auxiliary")
    vision = auxiliary.get("vision") if isinstance(auxiliary, dict) else {}
    vision = vision if isinstance(vision, dict) else {}
    prompt_mode = str(vision.get("prompt_mode") or "detailed").strip().lower()
    if prompt_mode not in PROMPT_MODES:
        prompt_mode = "detailed"
    image_input_mode = str(agent_cfg.get("image_input_mode") or "auto").strip().lower()
    aux_mode = "aux_fast" if prompt_mode == "fast" else "aux_detailed"
    if image_input_mode == "native":
        return "native"
    if image_input_mode == "text":
        return aux_mode
    explicit_aux = (
        str(vision.get("provider") or "").strip().lower() not in {"", "auto"}
        or bool(str(vision.get("model") or "").strip())
        or bool(str(vision.get("base_url") or "").strip())
    )
    return aux_mode if explicit_aux else "native"
