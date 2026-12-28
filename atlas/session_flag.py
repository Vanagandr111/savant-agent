"""Per-session Atlas switch stored in state.db (default: enabled).

A tiny side table keeps the flag independent of the large sessions schema:
older state.db files simply lack the table and read as ``atlas_enabled=True``.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Optional

_TABLE = "session_atlas_flags"
MAX_CUSTOM_SYSTEM_PROMPT = 16000


def _hermes_home(hermes_home: Optional[str | Path] = None) -> Path:
    if hermes_home is not None:
        return Path(hermes_home).expanduser()
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:
        import os
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")


def _db_path(hermes_home: Optional[str | Path] = None) -> Path:
    home = _hermes_home(hermes_home)
    if home.suffix == ".db":
        return home
    return home / "state.db"


def _connect(db_path: Path, *, create: bool) -> Optional[sqlite3.Connection]:
    if not create and not db_path.exists():
        return None
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=5.0)
    if create:
        conn.execute(
            f"CREATE TABLE IF NOT EXISTS {_TABLE} ("
            "session_id TEXT PRIMARY KEY, atlas_enabled INTEGER NOT NULL DEFAULT 1, "
            "custom_system_prompt TEXT NOT NULL DEFAULT '')"
        )
        try:
            conn.execute(
                f"ALTER TABLE {_TABLE} ADD COLUMN custom_system_prompt TEXT NOT NULL DEFAULT ''"
            )
        except sqlite3.OperationalError:
            pass
        conn.commit()
    return conn


def is_atlas_enabled(
    session_id: Optional[str],
    *,
    hermes_home: Optional[str | Path] = None,
    db_path: Optional[str | Path] = None,
) -> bool:
    """True for missing rows, legacy databases without the table, and no session."""
    sid = str(session_id or "").strip()
    if not sid:
        return True
    path = Path(db_path) if db_path is not None else _db_path(hermes_home)
    conn = None
    try:
        conn = _connect(path, create=False)
        if conn is None:
            return True
        try:
            row = conn.execute(
                f"SELECT atlas_enabled FROM {_TABLE} WHERE session_id = ?", (sid,)
            ).fetchone()
        except sqlite3.OperationalError:
            return True
        return True if row is None else bool(row[0])
    except Exception:
        return True
    finally:
        if conn is not None:
            conn.close()


def set_atlas_enabled(
    session_id: str,
    enabled: bool,
    *,
    hermes_home: Optional[str | Path] = None,
    db_path: Optional[str | Path] = None,
) -> bool:
    sid = str(session_id or "").strip()
    if not sid:
        return False
    path = Path(db_path) if db_path is not None else _db_path(hermes_home)
    conn = _connect(path, create=True)
    assert conn is not None
    try:
        conn.execute(
            f"INSERT INTO {_TABLE} (session_id, atlas_enabled) VALUES (?, ?) "
            "ON CONFLICT(session_id) DO UPDATE SET atlas_enabled = excluded.atlas_enabled",
            (sid, 1 if enabled else 0),
        )
        conn.commit()
        return True
    finally:
        conn.close()


def filter_atlas_tools(tool_defs, session_id, *, hermes_home=None):
    """Drop every atlas_* tool definition when the session switch is off."""
    if is_atlas_enabled(session_id, hermes_home=hermes_home):
        return list(tool_defs or [])
    kept = []
    for tool in tool_defs or []:
        fn = tool.get("function") if isinstance(tool, dict) else None
        name = str((fn or {}).get("name") or "") if isinstance(fn, dict) else ""
        if not name.startswith("atlas_"):
            kept.append(tool)
    return kept


def get_custom_system_prompt(
    session_id: Optional[str],
    *,
    hermes_home: Optional[str | Path] = None,
    db_path: Optional[str | Path] = None,
) -> str:
    sid = str(session_id or "").strip()
    if not sid:
        return ""
    path = Path(db_path) if db_path is not None else _db_path(hermes_home)
    conn = None
    try:
        conn = _connect(path, create=False)
        if conn is None:
            return ""
        try:
            row = conn.execute(
                f"SELECT custom_system_prompt FROM {_TABLE} WHERE session_id = ?", (sid,)
            ).fetchone()
        except sqlite3.OperationalError:
            return ""
        return str(row[0] or "") if row else ""
    except Exception:
        return ""
    finally:
        if conn is not None:
            conn.close()


def set_custom_system_prompt(
    session_id: str,
    prompt: str,
    *,
    hermes_home: Optional[str | Path] = None,
    db_path: Optional[str | Path] = None,
) -> str:
    sid = str(session_id or "").strip()
    if not sid:
        return ""
    value = str(prompt or "").strip()
    if len(value) > MAX_CUSTOM_SYSTEM_PROMPT:
        value = value[:MAX_CUSTOM_SYSTEM_PROMPT].rstrip()
    path = Path(db_path) if db_path is not None else _db_path(hermes_home)
    conn = _connect(path, create=True)
    assert conn is not None
    try:
        conn.execute(
            f"INSERT INTO {_TABLE} (session_id, atlas_enabled, custom_system_prompt) "
            "VALUES (?, 1, ?) ON CONFLICT(session_id) DO UPDATE SET custom_system_prompt = excluded.custom_system_prompt",
            (sid, value),
        )
        conn.commit()
        return value
    finally:
        conn.close()


def chat_settings_fingerprint(
    session_id: Optional[str],
    *,
    hermes_home: Optional[str | Path] = None,
    db_path: Optional[str | Path] = None,
) -> str:
    prompt = get_custom_system_prompt(session_id, hermes_home=hermes_home, db_path=db_path)
    return f"{len(prompt)}:{prompt}"
