"""Native virtual session overlay + memory audit for the Archive UI.

Adapted from hermes-memory-wiki (MIT, NousResearch): state.db is opened
read-only; nothing is written into Markdown notes for session slices.
"""

from __future__ import annotations

import contextlib
import re
import warnings
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from hermes_constants import get_hermes_home

_WORD_RE = re.compile(r"[A-Za-zА-Яа-яЁё0-9_+.-]{4,}")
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


def _session_info(session: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": session.get("id"),
        "title": session.get("title") or session.get("id") or "Untitled",
        "source": session.get("source") or "",
        "started_at": float(session.get("started_at") or 0),
        "last_active": float(session.get("last_active") or session.get("started_at") or 0),
        "preview": session.get("preview") or "",
        "message_count": int(session.get("message_count") or 0),
        # Нужен фильтру виртуального слоя по субядру (проекту/cwd).
        "cwd": str(session.get("cwd") or ""),
    }


def build_overlay(
    *,
    hermes_home: Optional[str | Path] = None,
    limit: int = 30,
    subject_limit: int = 24,
    day_limit: int = 30,
) -> dict[str, Any]:
    """Return ``{subjects, days, recent_sessions}`` derived read-only from state.db."""
    empty = {"ok": True, "subjects": [], "days": [], "recent_sessions": [], "session_count": 0}
    limit = max(1, min(int(limit or 30), 200))
    try:
        db = _open_db(hermes_home)
    except Exception:
        return empty
    if db is None:
        return empty
    try:
        try:
            sessions = db.list_sessions_rich(
                limit=limit,
                include_children=False,
                order_by_last_active=True,
                exclude_sources=["cron", "subagent"],
                include_hidden=True,
            )
        except TypeError:
            sessions = db.list_sessions_rich(
                limit=limit,
                include_children=False,
                order_by_last_active=True,
                exclude_sources=["cron", "subagent"],
            )
        subjects: dict[str, dict[str, Any]] = {}
        days: dict[str, dict[str, Any]] = {}
        recent: list[dict[str, Any]] = []
        for session in sessions:
            info = _session_info(session)
            session_id = str(info["id"] or "")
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
        subject_list = sorted(subjects.values(), key=lambda item: (-int(item["count"]), item["name"]))
        for item in subject_list:
            item["snippets"].sort(key=lambda s: float(s.get("timestamp") or 0), reverse=True)
            item["snippet"] = (item["snippets"][0]["text"] if item["snippets"] else "")
        day_list = sorted(days.values(), key=lambda item: item["date"], reverse=True)
        return {
            "ok": True,
            "subjects": subject_list[: max(1, min(int(subject_limit or 24), 100))],
            "days": day_list[: max(1, min(int(day_limit or 30), 100))],
            "recent_sessions": recent[:limit],
            "session_count": len(sessions),
        }
    finally:
        with contextlib.suppress(Exception):
            db.close()


def _read_entries(path: Path, delimiter: str) -> list[str]:
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return []
    return [chunk.strip() for chunk in raw.split(delimiter) if chunk.strip()]


def build_audit(*, hermes_home: Optional[str | Path] = None) -> dict[str, Any]:
    """Read-only Persistent Memory audit: MEMORY.md, USER.md and pending memory writes."""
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
    }
