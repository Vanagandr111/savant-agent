"""Per-session Atlas switch stored in state.db (default: enabled).

A tiny side table keeps the flag independent of the large sessions schema:
older state.db files simply lack the table and read as ``atlas_enabled=True``.
"""

from __future__ import annotations

import json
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


def _session_row(conn: sqlite3.Connection, sid: str):
    try:
        return conn.execute(
            "SELECT id, parent_session_id, end_reason, source, model_config FROM sessions WHERE id = ?",
            (sid,),
        ).fetchone()
    except sqlite3.OperationalError:
        return None


def _is_compression_child(child_row, parent_row) -> bool:
    """Mirror persistence' compression-continuation test for the lightweight flag DB."""
    if not child_row or not parent_row:
        return False
    _cid, parent_id, _end, source, model_config = child_row
    if not parent_id or source == "tool":
        return False
    cfg = model_config
    if isinstance(cfg, str):
        try:
            cfg = json.loads(cfg)
        except (TypeError, ValueError):
            cfg = None
    if isinstance(cfg, dict):
        markers = (cfg.get("_branched_from"), cfg.get("_delegate_from"), cfg.get("_reset_from"))
        if parent_id in markers:
            return False
    return parent_row[2] == "compression"


def _session_chain(conn: sqlite3.Connection, sid: str) -> tuple[str, list[str]]:
    """Canonical compression root plus every segment in its compression chain.

    A live gateway agent is keyed by the compression root (logical owner), while
    the desktop sidebar and PATCH endpoint address the visible tip row.  Store
    and read flags against the root so both names resolve to the same switch.
    """
    sid = str(sid or "").strip()
    if not sid:
        return sid, []
    row = _session_row(conn, sid)
    if row is None:
        return sid, [sid]
    climbed = [sid]
    seen = {sid}
    cur_row = row
    while True:
        parent_id = cur_row[1]
        if not parent_id:
            break
        parent_row = _session_row(conn, parent_id)
        if not _is_compression_child(cur_row, parent_row):
            break
        if parent_id in seen:
            break
        seen.add(parent_id)
        climbed.append(parent_id)
        cur_row = parent_row
    root = climbed[-1]
    root_row = _session_row(conn, root)
    ids: list[str] = []
    queue = [root]
    visited: set[str] = set()
    while queue:
        current = queue.pop(0)
        if current in visited:
            continue
        visited.add(current)
        ids.append(current)
        try:
            children = conn.execute(
                "SELECT id, parent_session_id, end_reason, source, model_config FROM sessions WHERE parent_session_id = ? ORDER BY started_at ASC",
                (current,),
            ).fetchall()
        except sqlite3.OperationalError:
            children = []
        parent_row = root_row if current == root else _session_row(conn, current)
        for child in children:
            if _is_compression_child(child, parent_row) and child[0] not in visited:
                queue.append(child[0])
    if sid in ids and root not in ids:
        ids.insert(0, root)
    return root, ids


def _read_flag(conn: sqlite3.Connection, root: str, chain_ids: list[str]) -> bool:
    try:
        row = conn.execute(
            f"SELECT atlas_enabled FROM {_TABLE} WHERE session_id = ?", (root,)
        ).fetchone()
    except sqlite3.OperationalError:
        return True
    if row is not None:
        return bool(row[0])
    # Legacy rows were written under the visible tip (the old session-key bug):
    # honour them until the next canonical write lands on the root.
    for sid in chain_ids:
        if sid == root:
            continue
        try:
            legacy = conn.execute(
                f"SELECT atlas_enabled FROM {_TABLE} WHERE session_id = ?", (sid,)
            ).fetchone()
        except sqlite3.OperationalError:
            break
        if legacy is not None:
            return bool(legacy[0])
    return True


def is_atlas_enabled(
    session_id: Optional[str],
    *,
    hermes_home: Optional[str | Path] = None,
    db_path: Optional[str | Path] = None,
) -> bool:
    """True for missing rows, legacy databases without the table, and no session.

    Compression aliases (tip row vs gateway logical root) resolve to one key.
    """
    sid = str(session_id or "").strip()
    if not sid:
        return True
    path = Path(db_path) if db_path is not None else _db_path(hermes_home)
    conn = None
    try:
        conn = _connect(path, create=False)
        if conn is None:
            return True
        root, chain_ids = _session_chain(conn, sid)
        try:
            return _read_flag(conn, root, chain_ids)
        except sqlite3.OperationalError:
            return True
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
        root, chain_ids = _session_chain(conn, sid)
        target = root or sid
        conn.execute(
            f"INSERT INTO {_TABLE} (session_id, atlas_enabled) VALUES (?, ?) "
            "ON CONFLICT(session_id) DO UPDATE SET atlas_enabled = excluded.atlas_enabled",
            (target, 1 if enabled else 0),
        )
        conn.commit()
    finally:
        conn.close()
    if not enabled:
        # The switch is live: drop the previous turn's warm Librarian cache and
        # any in-flight prefetch job under every aliasing id for this chat.
        try:
            from atlas import librarian

            home = hermes_home if hermes_home is not None else path.parent
            for alias in {sid, root}:
                librarian.clear_session_prefetch(alias, hermes_home=home)
        except Exception:
            pass
    return True


def filter_atlas_tool_names(tool_names, session_id, *, hermes_home=None):
    """Drop atlas_* names from a live valid-name set when the chat switch is off."""
    if is_atlas_enabled(session_id, hermes_home=hermes_home):
        return set(tool_names or ())
    return {name for name in (tool_names or ()) if not str(name).startswith("atlas_")}


def atlas_guidance_matches(agent, prompt: str) -> bool:
    """Whether a system prompt carries Atlas guidance iff the live chat wants it."""
    tool_names = getattr(agent, "valid_tool_names", None) or set()
    enabled = is_atlas_enabled(
        getattr(agent, "session_id", None),
        hermes_home=getattr(agent, "hermes_home", None) or getattr(agent, "_hermes_home", None),
    )
    want = enabled and "atlas_search" in tool_names
    has = "## Atlas shared knowledge base" in (prompt or "")
    return has == want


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


def _read_custom_prompt(conn: sqlite3.Connection, root: str, chain_ids: list[str]) -> str:
    try:
        row = conn.execute(
            f"SELECT custom_system_prompt FROM {_TABLE} WHERE session_id = ?", (root,)
        ).fetchone()
    except sqlite3.OperationalError:
        return ""
    if row is not None:
        return str(row[0] or "") if row[0] else ""
    for sid in chain_ids:
        if sid == root:
            continue
        try:
            legacy = conn.execute(
                f"SELECT custom_system_prompt FROM {_TABLE} WHERE session_id = ?", (sid,)
            ).fetchone()
        except sqlite3.OperationalError:
            break
        if legacy is not None and legacy[0]:
            return str(legacy[0])
    return ""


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
        root, chain_ids = _session_chain(conn, sid)
        return _read_custom_prompt(conn, root, chain_ids)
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
        root, chain_ids = _session_chain(conn, sid)
        target = root or sid
        enabled = _read_flag(conn, root, chain_ids)
        conn.execute(
            f"INSERT INTO {_TABLE} (session_id, atlas_enabled, custom_system_prompt) "
            "VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET custom_system_prompt = excluded.custom_system_prompt",
            (target, 1 if enabled else 0, value),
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
