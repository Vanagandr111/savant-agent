"""Read-only virtual session overlay + Persistent Memory audit.

Reads the profile's ``state.db`` and memories via SessionDB/MemoryStore-like
public stores. Never writes to ``.md`` notes, the vault, or the session DB.
Aggregation ideas adapted from hermes-memory-wiki (MIT, NousResearch).
"""

from __future__ import annotations

import contextlib
import os
import re
import sqlite3
import warnings
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from hermes_constants import get_hermes_home

_WORD_RE = re.compile(r"[A-Za-zА-Яа-яЁё0-9_+.-]{4,}")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,127}$")
_STOPWORDS = frozenset(
    {
        "this", "that", "with", "from", "have", "what", "will", "your", "about", "there", "which",
        "would", "could", "should", "please", "need", "want", "make", "made", "into", "then", "than",
        "when", "where", "were", "been", "being", "just", "like", "some", "more", "very", "also",
        "only", "over", "under", "after", "before", "because", "but", "and", "the", "for", "are",
        "not", "can", "you", "our", "its", "it's", "they", "them", "their", "есть", "это", "как",
        "что", "чтобы", "для", "мне", "меня", "если", "или", "все", "уже", "него", "там", "тут",
        "надо", "можешь", "сделай", "давай", "очень", "только", "было", "будет", "эти", "этот",
    }
)


class OverlayNotFound(LookupError):
    """Unknown day/subject slug (maps to HTTP 404)."""


def _open_db(hermes_home: Optional[str | Path] = None):
    home = Path(hermes_home).expanduser() if hermes_home is not None else Path(get_hermes_home())
    db_path = home / "state.db"
    if not db_path.is_file():
        return None
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        from hermes_state import SessionDB

        return SessionDB(db_path=db_path, read_only=True)


def _message_text(message: dict[str, Any]) -> str:
    content = message.get("content")
    if isinstance(content, list):
        content = " ".join(
            str(block.get("text") or "")
            for block in content
            if isinstance(block, dict) and block.get("type") == "text"
        )
    if isinstance(content, str):
        return " ".join(content.split())
    return ""


def _safe_messages(db, session_id: str) -> list[dict[str, Any]]:
    try:
        rows = db.get_messages(session_id)
    except Exception:
        return []
    return [row for row in (rows or []) if isinstance(row, dict)]


def _session_location(db, session: dict[str, Any], session_id: str) -> tuple[str, str]:
    cwd = str(session.get("cwd") or "")
    repo = str(session.get("git_repo_root") or "")
    if not cwd and not repo:
        try:
            row = db.get_session(session_id)
        except Exception:
            row = None
        if isinstance(row, dict):
            cwd = str(row.get("cwd") or "")
            repo = str(row.get("git_repo_root") or "")
        elif row is not None:
            cwd = str(getattr(row, "cwd", "") or "")
            repo = str(getattr(row, "git_repo_root", "") or "")
    return cwd, repo


def _session_info(session: dict[str, Any], cwd: str = "") -> dict[str, Any]:
    return {
        "id": session.get("id"),
        "title": session.get("title") or session.get("id") or "Untitled",
        "source": session.get("source") or "",
        "started_at": float(session.get("started_at") or 0),
        "last_active": float(session.get("last_active") or session.get("started_at") or 0),
        "preview": session.get("preview") or "",
        "message_count": int(session.get("message_count") or 0),
        "cwd": cwd,
    }


def _norm_path(value: str) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    return os.path.normcase(os.path.abspath(os.path.expanduser(text)))


def _within(child: str, root: str) -> bool:
    if not child or not root:
        return False
    return child == root or child.startswith(root.rstrip(os.sep) + os.sep)


def _registry_root(hermes_home: Optional[str | Path], core: str) -> str:
    if not core or core == "_core":
        return ""
    from archive.vault import ArchiveVault, archive_root

    home = Path(hermes_home).expanduser() if hermes_home is not None else Path(get_hermes_home())
    index_path = archive_root(home) / "_core" / "INDEX.md"
    try:
        text = index_path.read_text(encoding="utf-8")
    except OSError:
        return ""
    rows = ArchiveVault._core_rows_from_text(text)
    row = rows.get(core)
    return str(row[1] or "") if row else ""


def _resolve_filter_root(
    hermes_home: Optional[str | Path], core: Optional[str], cwd: Optional[str]
) -> str:
    if cwd:
        return _norm_path(cwd)
    if core and core != "_core":
        return _norm_path(_registry_root(hermes_home, core))
    return ""


def build_overview(
    *,
    hermes_home: Optional[str | Path] = None,
    limit: int = 30,
    subject_limit: int = 24,
    day_limit: int = 30,
    core: Optional[str] = None,
    cwd: Optional[str] = None,
) -> dict[str, Any]:
    """Summary of recent sessions, daily logs and deterministic subjects (read-only)."""
    filter_root = _resolve_filter_root(hermes_home, core, cwd)
    empty = {
        "ok": True,
        "subjects": [],
        "days": [],
        "recent_sessions": [],
        "session_count": 0,
        "filter": {"core": core or None, "root": filter_root},
        "info": "Read-only virtual slice from state.db; no Markdown files are created.",
    }
    limit = max(1, min(int(limit or 30), 200))
    try:
        db = _open_db(hermes_home)
    except Exception:
        return empty
    if db is None:
        return empty
    try:
        scan_limit = min(200, max(limit * 3 if filter_root else limit, limit))
        try:
            sessions = db.list_sessions_rich(
                limit=scan_limit,
                include_children=False,
                order_by_last_active=True,
                exclude_sources=["cron", "subagent"],
                include_hidden=True,
            )
        except TypeError:
            sessions = db.list_sessions_rich(
                limit=scan_limit,
                include_children=False,
                order_by_last_active=True,
                exclude_sources=["cron", "subagent"],
            )
        subjects: dict[str, dict[str, Any]] = {}
        days: dict[str, dict[str, Any]] = {}
        recent: list[dict[str, Any]] = []
        matched_sessions = 0
        for session in sessions:
            session_id = str(session.get("id") or "")
            session_cwd, session_repo = _session_location(db, session, session_id)
            if filter_root:
                if not (
                    _within(_norm_path(session_cwd), filter_root)
                    or _within(_norm_path(session_repo), filter_root)
                ):
                    continue
            matched_sessions += 1
            info = _session_info(session, session_cwd)
            messages = _safe_messages(db, session_id)
            if not info["message_count"]:
                info["message_count"] = len(messages)
            if not info["preview"]:
                for message in messages:
                    if message.get("role") == "user":
                        text = _message_text(message)
                        if text:
                            info["preview"] = text[:240]
                            break
            recent.append(info)
            counters: dict[str, int] = {}
            for phrase in [str(info["title"] or ""), *(_message_text(m) for m in messages if m.get("role") == "user")]:
                for word in _WORD_RE.findall(phrase):
                    key = word.strip(".,:;!?()[]{}").lower()
                    if len(key) < 4 or key in _STOPWORDS or key.isdigit():
                        continue
                    counters[key] = counters.get(key, 0) + 1
            for name, score in counters.items():
                entry = subjects.setdefault(
                    name,
                    {
                        "slug": name,
                        "name": name,
                        "count": 0,
                        "sessions": [],
                        "snippets": [],
                        "last_seen": 0.0,
                    },
                )
                entry["count"] += score
                if session_id not in entry["sessions"]:
                    entry["sessions"].append(session_id)
                entry["last_seen"] = max(float(entry["last_seen"]), float(info["last_active"]))
                if info["preview"] and len(entry["snippets"]) < 5:
                    entry["snippets"].append(
                        {
                            "session_id": session_id,
                            "title": info["title"],
                            "text": info["preview"],
                            "timestamp": float(info["last_active"]),
                        }
                    )
            for message in messages:
                timestamp = message.get("timestamp")
                ts = float(timestamp) if timestamp is not None else float(info["started_at"] or 0)
                day_key = datetime.fromtimestamp(ts).strftime("%Y-%m-%d")
                bucket = days.setdefault(
                    day_key,
                    {"date": day_key, "sessions": [], "session_count": 0, "message_count": 0, "snippets": []},
                )
                if session_id not in bucket["sessions"]:
                    bucket["sessions"].append(session_id)
                    bucket["session_count"] += 1
                bucket["message_count"] += 1
                role = message.get("role")
                if role in ("user", "assistant") and len(bucket["snippets"]) < 8:
                    text = _message_text(message)
                    if text:
                        bucket["snippets"].append(
                            {
                                "session_id": session_id,
                                "title": info["title"],
                                "role": role,
                                "text": text[:240],
                                "timestamp": ts,
                            }
                        )
            if not messages:
                day_key = datetime.fromtimestamp(float(info["started_at"] or 0)).strftime("%Y-%m-%d")
                bucket = days.setdefault(
                    day_key,
                    {"date": day_key, "sessions": [], "session_count": 0, "message_count": 0, "snippets": []},
                )
                if session_id not in bucket["sessions"]:
                    bucket["sessions"].append(session_id)
                    bucket["session_count"] += 1
            if len(recent) >= limit:
                break
        subject_list = sorted(subjects.values(), key=lambda item: (-int(item["count"]), item["name"]))
        for item in subject_list:
            item["snippets"].sort(key=lambda s: float(s.get("timestamp") or 0), reverse=True)
            item["snippet"] = item["snippets"][0]["text"] if item["snippets"] else ""
            item["session_count"] = len(item["sessions"])
        day_list = sorted(days.values(), key=lambda item: item["date"], reverse=True)
        return {
            "ok": True,
            "subjects": subject_list[: max(1, min(int(subject_limit or 24), 1000))],
            "days": day_list[: max(1, min(int(day_limit or 30), 1000))],
            "recent_sessions": recent[:limit],
            "session_count": matched_sessions,
            "filter": {"core": core or None, "root": filter_root},
            "info": "Read-only virtual slice from state.db; no Markdown files are created.",
        }
    finally:
        with contextlib.suppress(Exception):
            db.close()


# Backwards-compatible alias for earlier tests/importers.
build_overlay = build_overview


def get_day(
    date: str,
    *,
    hermes_home: Optional[str | Path] = None,
    core: Optional[str] = None,
    cwd: Optional[str] = None,
) -> dict[str, Any]:
    day = str(date or "").strip()
    if not _DATE_RE.fullmatch(day):
        raise ValueError("date must match YYYY-MM-DD")
    overview = build_overview(
        hermes_home=hermes_home,
        limit=200,
        subject_limit=100,
        day_limit=1000,
        core=core,
        cwd=cwd,
    )
    for item in overview["days"]:
        if item["date"] == day:
            return {
                "ok": True,
                "date": day,
                "day": item,
                "session_ids": item["sessions"],
                "sessions": [s for s in overview["recent_sessions"] if s["id"] in item["sessions"]],
            }
    raise OverlayNotFound(f"day not found: {day}")


def get_subject(
    slug: str,
    *,
    hermes_home: Optional[str | Path] = None,
    core: Optional[str] = None,
    cwd: Optional[str] = None,
) -> dict[str, Any]:
    clean = str(slug or "").strip().lower()
    if not _SLUG_RE.fullmatch(clean):
        raise ValueError("invalid subject slug")
    overview = build_overview(
        hermes_home=hermes_home,
        limit=200,
        subject_limit=1000,
        day_limit=100,
        core=core,
        cwd=cwd,
    )
    for item in overview["subjects"]:
        if item["slug"] == clean:
            return {
                "ok": True,
                "subject": item,
                "slug": clean,
                "session_ids": item["sessions"],
                "sessions": [s for s in overview["recent_sessions"] if s["id"] in item["sessions"]],
            }
    raise OverlayNotFound(f"subject not found: {clean}")


# ---------------------------------------------------------------------------
# Memory audit + integration status
# ---------------------------------------------------------------------------

def _read_entries(path: Path, delimiter: str) -> list[str]:
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return []
    return [chunk.strip() for chunk in raw.split(delimiter) if chunk.strip()]


def _configured_memory_provider() -> str:
    try:
        from hermes_cli.config import cfg_get, load_config_readonly

        value = cfg_get(load_config_readonly(), "memory", "provider", default="")
        return str(value or "builtin").strip() or "builtin"
    except Exception:
        return "builtin"


def _vault_integration_readonly(hermes_home: Optional[str | Path] = None) -> dict[str, Any]:
    from archive.vault import ArchiveVault, archive_root

    home = Path(hermes_home).expanduser() if hermes_home is not None else Path(get_hermes_home())
    root = archive_root(home)
    if not root.exists():
        return {"vault_present": False, "active_cores": [], "cores_count": 0, "notes_total": 0, "links_total": 0}
    registry_text = ""
    index_path = root / "_core" / "INDEX.md"
    try:
        registry_text = index_path.read_text(encoding="utf-8")
    except OSError:
        pass
    rows = ArchiveVault._core_rows_from_text(registry_text)
    counts: dict[str, dict[str, int]] = {}
    db_path = root / "index.db"
    if db_path.is_file():
        try:
            uri = db_path.resolve().as_uri() + "?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=5)
            try:
                note_rows = conn.execute(
                    "SELECT core, COUNT(*) FROM notes WHERE path NOT LIKE '%/INDEX.md' "
                    "AND path NOT LIKE '%/LOG.md' AND path NOT LIKE '%/SCHEMA.md' GROUP BY core"
                ).fetchall()
                link_rows = conn.execute(
                    "SELECT notes.core, COUNT(*) FROM links JOIN notes ON notes.path = links.src_path "
                    "WHERE notes.path NOT LIKE '%/INDEX.md' AND notes.path NOT LIKE '%/LOG.md' "
                    "AND notes.path NOT LIKE '%/SCHEMA.md' GROUP BY notes.core"
                ).fetchall()
                for slug, count in note_rows:
                    counts.setdefault(str(slug), {"notes": 0, "links": 0})["notes"] = int(count or 0)
                for slug, count in link_rows:
                    counts.setdefault(str(slug), {"notes": 0, "links": 0})["links"] = int(count or 0)
            finally:
                conn.close()
        except sqlite3.Error:
            counts = {}
    slugs = set(rows) | set(counts)
    if (root / "cores").is_dir():
        slugs.update(p.name for p in (root / "cores").iterdir() if p.is_dir())
    active_cores: list[dict[str, Any]] = []
    for slug in sorted(slugs):
        row = rows.get(slug)
        name = row[0] if row else slug
        core_root = row[1] if row else ""
        counts_core = counts.get(slug, {})
        notes = int(counts_core.get("notes") or (int(row[4]) if row and str(row[4]).isdigit() else 0))
        links = int(counts_core.get("links") or 0)
        active_cores.append(
            {
                "slug": slug,
                "name": name or slug,
                "root": core_root or "",
                "notes": notes,
                "links": links,
                "architecture": row[5] if row and len(row) > 5 else "",
            }
        )
    main_notes = int(counts.get("_core", {}).get("notes") or 0)
    main_links = int(counts.get("_core", {}).get("links") or 0)
    return {
        "vault_present": True,
        "active_cores": active_cores,
        "cores_count": len(active_cores),
        "notes_total": sum(item["notes"] for item in active_cores),
        "links_total": sum(item["links"] for item in active_cores),
        "main_core": {"slug": "_core", "notes": main_notes, "links": main_links},
    }


def build_audit(*, hermes_home: Optional[str | Path] = None) -> dict[str, Any]:
    """Read-only Persistent Memory audit plus Archive integration status."""
    from tools.memory_tool import ENTRY_DELIMITER, get_memory_dir

    if hermes_home is not None:
        memory_dir = Path(hermes_home).expanduser() / "memories"
    else:
        memory_dir = Path(get_memory_dir())
    memory_entries = _read_entries(memory_dir / "MEMORY.md", ENTRY_DELIMITER)
    user_entries = _read_entries(memory_dir / "USER.md", ENTRY_DELIMITER)
    pending: list[dict[str, Any]] = []
    try:
        from approval import write_approval as wa

        records = wa.list_pending("memory")
        for record in records or []:
            if isinstance(record, dict):
                pending.append(
                    {
                        "id": record.get("id"),
                        "action": record.get("action") or record.get("kind") or "memory",
                        "created_at": record.get("created_at"),
                        "summary": str(record.get("summary") or record.get("reason") or "")[:240],
                    }
                )
    except Exception:
        pending = []
    integration = {
        "memory_provider": _configured_memory_provider(),
        **_vault_integration_readonly(hermes_home),
    }
    return {
        "ok": True,
        "memory": memory_entries,
        "user": user_entries,
        "memory_count": len(memory_entries),
        "user_count": len(user_entries),
        "pending": pending,
        "pending_count": len(pending),
        "memory_path": (memory_dir / "MEMORY.md").as_posix(),
        "user_path": (memory_dir / "USER.md").as_posix(),
        "integration": integration,
    }
