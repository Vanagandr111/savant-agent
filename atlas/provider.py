"""KV-safe built-in memory provider for the local Atlas.

``system_prompt_block()`` is always empty: dynamic recall goes only through
``prefetch()``, which the host appends to the current user message (never the
cached system prefix).  ``prefetch`` is fast (SQLite/FTS + filesystem stat) and
hard-bounded to :data:`PREFETCH_CHAR_BUDGET` characters.  The only compression
hook is a light, best-effort raw checkpoint with no LLM calls.
"""

from __future__ import annotations

import contextlib
import json
import logging
import time
from pathlib import Path
from typing import Any, Optional

from agent.memory_provider import MemoryProvider, RecallStatus
from atlas.resolve import resolve_active_core
from atlas.session_flag import is_atlas_enabled
from atlas.vault import AtlasVault

logger = logging.getLogger(__name__)

PREFETCH_CHAR_BUDGET = 1400
PREFETCH_MAX_NOTES = 5
PREFETCH_MAX_TOKENS = 400
MAX_CHECKPOINT_MESSAGES = 200
MAX_CHECKPOINT_BYTES = 256_000
_EXCLUDED_NOTE_NAMES = {"INDEX.md", "LOG.md", "SCHEMA.md"}


def estimate_prefetch_tokens(text: str) -> int:
    """Conservative token estimate: roughly four UTF-8 bytes per token."""
    if not text:
        return 0
    return (len(text.encode("utf-8")) + 3) // 4


def _clip_line(value: str, limit: int) -> str:
    clean = " ".join(str(value or "").split())
    return clean if len(clean) <= limit else clean[: limit - 1].rstrip() + "…"


def _relevant_notes(vault: AtlasVault, query: str, slug: str) -> list[dict[str, Any]]:
    if not query.strip():
        return []
    try:
        vault.index.ensure_current()
        found = vault.index.search_fts(query, core=None, active_core=slug, limit=16)
    except Exception as exc:
        logger.debug("atlas prefetch search failed: %s", exc)
        return []
    notes: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in found:
        path = item.get("path") or ""
        name = Path(path).name
        if not path or name in _EXCLUDED_NOTE_NAMES:
            continue
        if item.get("core") not in (slug, "_core"):
            continue
        if path in seen:
            continue
        seen.add(path)
        notes.append(item)
        try:
            vault.index.touch_access(path)
        except Exception:
            pass
        if len(notes) >= PREFETCH_MAX_NOTES:
            break
    return notes


def build_prefetch_context(
    query: str,
    session_id: str = "",
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[AtlasVault] = None,
) -> dict[str, Any]:
    """Build ``{text, count, core}`` for the active core (deterministic, bounded)."""
    vault_instance = vault or AtlasVault(hermes_home=hermes_home)
    if not is_atlas_enabled(session_id, hermes_home=hermes_home):
        return {"text": "", "count": 0, "core": None, "core_name": None,
                "hint": False, "notes": []}
    active = resolve_active_core(session_id=session_id, hermes_home=hermes_home, vault=vault_instance)
    if active is None:
        return {"text": "", "count": 0, "core": None, "core_name": None,
                "hint": False, "notes": []}
    if not active.get("core_exists"):
        hint = active.get("hint") or ""
        return {"text": hint, "count": 0, "core": active.get("slug"),
                "core_name": active.get("name") or active.get("slug"), "hint": bool(hint), "notes": []}
    slug = active["slug"]
    note_results = _relevant_notes(vault_instance, query, slug)
    header_lines = [
        "Atlas memory",
        f"Active core: {_clip_line(active.get('name') or slug, 80)} ({slug})",
        f"Index: {(vault_instance.root / 'cores' / slug / 'INDEX.md').as_posix()}",
        f"Architecture: {Path(active['architecture_path']).as_posix()} [{active.get('architecture_status', 'missing')}]",
    ]
    note_lines = [
        f"- [[{item['path']}]] — {_clip_line(item.get('title') or Path(item['path']).stem, 90)}"
        for item in note_results
    ]
    lines = list(header_lines)
    if note_lines:
        lines.append("Notes:")
        lines.extend(note_lines)
    text = "\n".join(lines).strip()
    if len(text) > PREFETCH_CHAR_BUDGET:
        # Drop trailing note lines first, then hard-clip the header if paths are huge.
        while note_lines and len("\n".join(header_lines + ["Notes:"] + note_lines)) > PREFETCH_CHAR_BUDGET:
            note_lines.pop()
        lines = header_lines + (["Notes:"] + note_lines if note_lines else [])
        text = "\n".join(lines).strip()[:PREFETCH_CHAR_BUDGET].rstrip()
    notes = [
        {"path": str(item.get("path") or ""),
         "title": _clip_line(item.get("title") or Path(str(item.get("path") or "")).stem, 120)}
        for item in note_results
    ]
    return {"text": text, "count": len(note_results), "core": slug,
            "core_name": active.get("name") or slug, "hint": False, "notes": notes}


def build_prefetch_text(
    query: str,
    session_id: str = "",
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[AtlasVault] = None,
) -> str:
    return build_prefetch_context(query, session_id, hermes_home=hermes_home, vault=vault)["text"]


def shortlist_for_librarian(
    query: str,
    session_context: Any = None,
    limit: int = 15,
    *,
    session_id: str = "",
    hermes_home: Optional[str | Path] = None,
    vault: Optional[AtlasVault] = None,
    core: Optional[str] = None,
    active_core: Optional[str] = None,
) -> list[dict[str, Any]]:
    """Public provider-level alias for the compact FTS Librarian shortlist."""
    from atlas import librarian

    return librarian.shortlist_for_librarian(
        query,
        session_context,
        limit,
        session_id=session_id,
        hermes_home=hermes_home,
        vault=vault,
        core=core,
        active_core=active_core,
    )


def _serialize_checkpoint(messages: list[dict[str, Any]]) -> bytes:
    lines: list[str] = []
    used = 0
    for message in list(messages)[-MAX_CHECKPOINT_MESSAGES:]:
        if not isinstance(message, dict):
            continue
        row = {
            "role": message.get("role"),
            "content": message.get("content"),
        }
        if message.get("tool_calls"):
            row["tool_calls"] = message.get("tool_calls")
        if message.get("tool_call_id"):
            row["tool_call_id"] = message.get("tool_call_id")
        encoded = json.dumps(row, ensure_ascii=False, default=str)
        size = len(encoded.encode("utf-8")) + 1
        if used + size > MAX_CHECKPOINT_BYTES:
            break
        lines.append(encoded)
        used += size
    if not lines:
        return b""
    return ("\n".join(lines) + "\n").encode("utf-8")


class AtlasMemoryProvider(MemoryProvider):
    """Built-in ``atlas`` memory provider."""

    def __init__(self) -> None:
        self._session_id = ""
        self._hermes_home: Optional[Path] = None
        self._vault: Optional[AtlasVault] = None
        self._agent_context = "primary"
        self._last_recall_count = 0
        self._last_core_found = False
        self._last_prefetch_meta: dict[str, Any] = {}
        self._last_prefetch_job: Any = None
        self._previous_message = ""
        self._initialized = False

    @property
    def name(self) -> str:
        return "atlas"

    def is_available(self) -> bool:
        return True

    def initialize(self, session_id: str, **kwargs: Any) -> None:
        self._session_id = session_id or ""
        home = kwargs.get("hermes_home")
        self._hermes_home = Path(home).expanduser() if home else None
        self._vault = AtlasVault(hermes_home=self._hermes_home)
        self._agent_context = str(kwargs.get("agent_context") or "primary")
        try:
            self._vault.init()
        except Exception as exc:
            logger.debug("atlas vault init failed: %s", exc)
        try:
            from atlas import librarian

            librarian.start_idle_watchdog(self._hermes_home)
        except Exception as exc:
            logger.debug("atlas idle watchdog start failed: %s", exc)
        self._initialized = True

    def _vault_instance(self) -> AtlasVault:
        if self._vault is None:
            self._vault = AtlasVault(hermes_home=self._hermes_home)
        return self._vault

    def system_prompt_block(self) -> str:
        return ""

    def on_turn_start(self, turn_number: int, message: str, **kwargs: Any) -> None:
        self._previous_message = str(kwargs.get("previous_message") or "")

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        """Start the Librarian in the background and return immediately.

        The first model step must not wait for the aux selection call. A valid warm result
        from the previous turn may be returned synchronously; otherwise the ``done()`` job is
        polled by the agent loop after tool results and injects ``<atlas_librarian>`` once.
        """
        self._last_recall_count = 0
        self._last_core_found = False
        self._last_prefetch_meta = {}
        sid = session_id or self._session_id
        if not is_atlas_enabled(sid, hermes_home=self._hermes_home):
            return ""
        try:
            from atlas import librarian

            context = {
                "current_message": str(query or ""),
                "previous_message": self._previous_message,
            }
            warm = librarian.warm_prefetch_block(
                query or "",
                context,
                session_id=sid,
                hermes_home=self._hermes_home,
                vault=self._vault_instance(),
            )
            if warm:
                notes = list(warm.get("notes") or [])
                self._last_recall_count = len(notes)
                self._last_core_found = bool(warm.get("core"))
                self._last_prefetch_meta = {
                    "core": warm.get("core"),
                    "core_name": warm.get("core_name"),
                    "notes": notes,
                }
                return str(warm.get("text") or "")
            try:
                active = resolve_active_core(
                    session_id=sid,
                    hermes_home=self._hermes_home,
                    vault=self._vault_instance(),
                )
            except Exception:
                active = None
            if active and not active.get("core_exists") and active.get("hint"):
                return str(active["hint"])
            if not str(query or "").strip():
                return ""
            self._last_prefetch_job = librarian.start_prefetch_job(
                query or "",
                context,
                session_id=sid,
                hermes_home=self._hermes_home,
                vault=self._vault_instance(),
                previous_message=self._previous_message,
            )
            return ""
        except Exception as exc:
            logger.debug("atlas prefetch failed: %s", exc)
            return ""

    def prefetch_metadata(self) -> Optional[dict[str, Any]]:
        return dict(self._last_prefetch_meta) if self._last_prefetch_meta else None

    def recall_status(self) -> Optional[RecallStatus]:
        if not self._last_core_found:
            return None
        return RecallStatus(provider_label="atlas", count=self._last_recall_count, glyph="🗂")

    def get_tool_schemas(self) -> list[dict[str, Any]]:
        return []

    def handle_tool_call(self, tool_name: str, args: dict[str, Any], **kwargs: Any) -> str:
        raise NotImplementedError(f"Provider {self.name} does not expose tools")

    def get_config_schema(self) -> list[dict[str, Any]]:
        return []

    def save_config(self, values: dict[str, Any], hermes_home: str) -> None:
        return None

    def on_pre_compress(self, messages: list[dict[str, Any]]) -> str:
        """Best-effort raw checkpoint under ``cores/<slug>/raw/``; no LLM calls."""
        if self._agent_context not in ("primary", "") or not is_atlas_enabled(
            self._session_id, hermes_home=self._hermes_home
        ):
            return ""
        try:
            vault = self._vault_instance()
            active = resolve_active_core(
                session_id=self._session_id,
                hermes_home=self._hermes_home,
                vault=vault,
            )
            if not active or not active.get("core_exists"):
                return ""
            slug = active["slug"]
            payload = _serialize_checkpoint(messages)
            if not payload:
                return ""
            stamp = time.strftime("%Y%m%dT%H%M%S", time.gmtime())
            sid = "".join(ch for ch in str(self._session_id or "session") if ch.isalnum())[-12:] or "session"
            rel = f"cores/{slug}/raw/precompress-{stamp}-{sid}.jsonl"
            vault.write_raw_bytes(rel, payload)
            return ""
        except Exception as exc:
            logger.debug("atlas pre-compress checkpoint failed: %s", exc)
            return ""

    def on_session_end(self, messages: list[dict[str, Any]]) -> None:
        """Cheap trigger: enqueue background Librarian ingest for contentful sessions."""
        if self._agent_context not in ("primary", "") or not is_atlas_enabled(
            self._session_id, hermes_home=self._hermes_home
        ):
            return
        try:
            from atlas import librarian

            librarian.on_session_end_hook(
                messages,
                session_id=self._session_id,
                hermes_home=self._hermes_home,
            )
        except Exception as exc:
            logger.debug("atlas on_session_end trigger failed: %s", exc)

    def shutdown(self) -> None:
        with contextlib.suppress(Exception):
            if self._vault is not None:
                self._vault.index.close()
