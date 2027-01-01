"""SQLite FTS5 + link graph index for the local Atlas vault.

Tables:
- ``notes``     note metadata (core, type, path, title, tags, reviewed, mtime, hash).
- ``links``     wikilink edges ``(src_path, dst_raw, dst_path, unresolved)``.
- ``notes_fts`` FTS5 ``unicode61`` index over title, tags and body.

Every vault write/delete goes through :class:`AtlasVault` which updates this
index incrementally.  :meth:`AtlasIndex.rebuild_index` rebuilds everything
from the Markdown files.  Search supports three modes: ``tree`` (INDEX walk),
``fts`` (BM25 with active-core/_core boost) and ``hybrid`` (FTS + capped 1-hop
graph expansion).
"""

from __future__ import annotations

import contextlib
import difflib
import json
import os
import re
import sqlite3
import threading
import time
from pathlib import Path, PurePosixPath
from typing import Any, Optional

from atlas.vault import (
    CORES_DIR,
    CORE_DIR,
    AtlasVault,
    core_of_path,
    extract_wikilinks,
    note_rel_from_atlas,
    note_title,
    parse_frontmatter,
    resolve_inside,
    resolve_wikilink,
    sha256_bytes,
)

DEFAULT_DEGREE_CAP = 12
DEFAULT_MAX_NEIGHBORS = 6
FTS_TOKEN_RE = re.compile(r"[^\W_]+", re.UNICODE)
_SYSTEM_SEARCH_NAMES = ("LOG.md", "SCHEMA.md")
_META_FIELDS = ("id", "type", "core", "title", "reviewed", "source_session", "commit", "updated")
_SKIP_INDEX_FILES = {f"{CORE_DIR}/SCHEMA.md"}
# Light EN expansion for Russian queries: guide/agent can find English docs
# with the same FTS5 call without a separate translation round trip.
_EN_EXPANSIONS: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    (("цикл агент", "агентск"), ("agent loop", "agent", "loop")),
    (("сжат",), ("compression", "compress", "context")),
    (("контекст",), ("context", "compression")),
    (("провайдер",), ("provider", "providers")),
    (("api-ключ", "api ключ", "ключ"), ("api key", "keys", "credentials")),
    (("настро", "конфиг"), ("settings", "configuration", "config")),
    (("скилл", "навык"), ("skills", "skill")),
    (("разработ",), ("development", "developer", "guide")),
    (("память", "хранилищ"), ("memory", "vault")),
    (("поиск", "искать"), ("search", "fts")),
    (("ядр",), ("core", "cores")),
    (("заметк",), ("note", "notes")),
    (("модел",), ("model", "models")),
    (("инструмент",), ("tool", "tools")),
    (("плагин",), ("plugin", "plugins")),
    (("сесси",), ("session", "sessions")),
    (("канал",), ("channel", "channels")),
    (("телеграм",), ("telegram",)),
    (("установ", "настройк"), ("installation", "install", "setup")),
    (("запуск",), ("run", "start", "launch")),
    (("ошибк",), ("error", "troubleshooting", "debug")),
    (("терминал",), ("terminal", "shell", "cli")),
    (("голос", "озвуч"), ("voice", "tts", "audio")),
    (("изображен", "картинк"), ("image", "vision")),
    (("файл",), ("file", "files")),
    (("хук",), ("hook", "hooks")),
    (("регулярн", "крон"), ("cron", "schedule")),
    (("канбан",), ("kanban",)),
    (("исследован",), ("research",)),
)


def expand_search_query(query: str) -> str:
    """Append compact English synonyms when a query contains Russian terms."""
    raw = str(query or "").strip()
    lowered = raw.casefold()
    additions: list[str] = []
    for keys, english in _EN_EXPANSIONS:
        if any(key in lowered for key in keys):
            for term in english:
                if term not in additions:
                    additions.append(term)
    if not additions:
        return raw
    return f"{raw} {' '.join(additions)}"


def _tags_list(value: Any) -> list[str]:
    if isinstance(value, list):
        return [str(item).strip() for item in value if str(item).strip()]
    if isinstance(value, str) and value.strip():
        return [part.strip() for part in value.split(",") if part.strip()]
    return []


def _reviewed_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "y"}


def _snippet_from_text(text: str, limit: int = 180) -> str:
    lines = [line.strip() for line in text.splitlines() if line.strip() and not line.strip().startswith("#")]
    snippet = lines[0] if lines else text.strip()
    return " ".join(snippet.split())[:limit]


def _escape_fts_query(query: str) -> str:
    tokens = FTS_TOKEN_RE.findall(query or "")
    if not tokens:
        return ""
    unique = list(dict.fromkeys(tokens))
    quoted = ['"' + token.replace('"', '""') + '"' for token in unique]
    parts = list(quoted)
    if len(unique) > 1:
        # Phrase matches rank identifier-like adjacent tokens (HERMES_HOME, agent loop)
        # above incidental single-token hits while OR keeps recall broad.
        parts.insert(0, '"' + " ".join(token.replace('"', '""') for token in unique) + '"')
    return " OR ".join(parts)


def _query_tokens(query: str) -> list[str]:
    return [tok.casefold() for tok in FTS_TOKEN_RE.findall(query or "")]


# Query words that carry no retrieval signal on their own. Technical tokens (file extensions,
# abbreviations, identifiers with digits/dots) stay eligible through the whitelist below.
_STOPWORDS = frozenset("""
а без более больше будем будет будете будешь были было была были быть в вам вами вас ваш ваша
ваше ваши ведь весь во вот все всего всей всем всеми всех вся всякий вы где да даже для до
его ее её если есть ещё еще же за здесь и из или им ими их к как какая какие каким каких
какой которые который которая которое которые кроме кто куда ли либо мне меня мной мой моя
моё мои мы на над надо нам нами нас наш наша наше наши не него нее неё ней нем нём нет ни
них но ну о об один она они оно от очень по под пока после потом потому почти при просто
против раз раза с сам сама само сами свою своя своё свои себе себя сейчас со совсем так
такая такие таким таких такой такая такое такие там тебе тебя тем теми тех то тогда того
тоже той только том тому ты у уже хорошо хоть чего чем через что чтобы чуть эта эти этим
этих это этой этом этого эту я
первый первая первое первые раз снова опять перезапустил перезапустила перезапустили
перезапустить запустил запустила запустили запустить работает работают работать сделал
сделала сделали сделать надо нужно нужно просто меню приложение приложения приложению
приложением приложении приложений приолжение компьютер компа комп пк программа программу
программы программой программе программ привет здравствуйте спасибо пожалуйста ок окей
понял понятно да нет верно ладно хорошо такой такая такие вот тут там оно они он она
the a an and or but if then else of to in on at for with from by as is are was were be
been being have has had do does did will would can could should may might must i you he
she it we they me my your his her its our their this that these those not no yes ok okay
thanks thank please just now again still already really very so too also there here what
when where why how which who whom about into over under after before up down out off all
any some more most few many much one two first once restarted relaunched launched started
works working worked made make need needs needed simply application app menu computer pc
program issue problem broken fails failing happened happens fix fixed fixing please
""".split())

_TECH_SHORT_TOKENS = frozenset(
    "ai api app asar bat c cjs cli cpu css csv db dll dns exe fs fts gif go gpu gui h hpp html "
    "http https id ini io ip jpeg jpg js json jsx jwt kt log md mjs mp3 mp4 png ps1 py pyw ram "
    "rb rs sdk sh sql svg tar tcp tls toml ts tsx ttl txt udp ui uri url ux vpn vue wav webm "
    "webp xml yaml yml zip".split()
)

_TECHNICAL_EXTENSIONS = (
    "exe", "py", "pyw", "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc", "md",
    "toml", "yaml", "yml", "ps1", "bat", "cmd", "sh", "dll", "zip", "asar", "db",
    "sqlite", "sql", "txt", "log", "ini", "cfg", "conf", "xml", "html", "css", "scss",
    "vue", "rs", "go", "cpp", "c", "h", "hpp", "java", "kt", "rb", "php", "png", "jpg",
    "jpeg", "svg", "gif", "webp", "mp3", "wav", "mp4", "webm", "pdf", "csv",
)
_FILE_TOKEN_RE = re.compile(
    r"[A-Za-z0-9_\-./\\]+\.(?:" + "|".join(sorted(_TECHNICAL_EXTENSIONS, key=len, reverse=True)) + r")\b",
    re.IGNORECASE,
)
_PATH_TOKEN_RE = re.compile(r"(?:[A-Za-z]:[\\/]|/)[^\s\"'<>|]+")
_PROPER_TOKEN_RE = re.compile(r"(?:[A-Z][A-Za-z0-9_-]{2,}|[A-Za-z]+(?:[A-Z][A-Za-z0-9_-]*)+|[A-Za-z]*\d[A-Za-z0-9]*)")
_CONTEXT_LABELS = frozenset(
    {
        "title", "session_title", "chat_title", "name", "project", "project_name", "core_name",
        "previous_message", "previous", "previous_turn", "last_message", "current_message",
        "message", "query", "cwd", "path", "paths", "files", "file", "root", "active_core",
    }
)


def _is_technical_token(token: str) -> bool:
    raw = str(token or "").strip()
    if not raw:
        return False
    low = raw.casefold()
    return (
        low in _TECH_SHORT_TOKENS
        or bool(re.search(r"\d", raw))
        or (raw.isupper() and 2 <= len(raw) <= 8)
        or bool(re.search(r"[._/\\:-]", raw))
    )


def filter_query_tokens(query: str) -> list[str]:
    """Drop RU/EN filler words and short garbage while keeping file/CLI identifiers."""
    kept: list[str] = []
    for raw in FTS_TOKEN_RE.findall(str(query or "")):
        low = raw.casefold()
        if low in _STOPWORDS:
            continue
        if len(raw) < 2 and low not in _TECH_SHORT_TOKENS:
            continue
        if len(raw) <= 2 and not _is_technical_token(raw):
            continue
        if low not in kept:
            kept.append(low)
    return kept


def has_technical_token(text: str) -> bool:
    raw = str(text or "")
    if _FILE_TOKEN_RE.search(raw) or _PATH_TOKEN_RE.search(raw):
        return True
    for match in _PROPER_TOKEN_RE.finditer(raw):
        if match.group(0).casefold() not in _STOPWORDS:
            return True
    return any(_is_technical_token(tok) and tok.casefold() not in _STOPWORDS for tok in FTS_TOKEN_RE.findall(raw))


def extract_technical_anchors(text: str) -> list[str]:
    """Technical tokens (file names, paths, extensions, project/model names) from context."""
    raw = str(text or "")
    anchors: list[str] = []

    def add(value: str) -> None:
        for tok in FTS_TOKEN_RE.findall(str(value or "")):
            low = tok.casefold()
            if low in _STOPWORDS or len(low) < 2 or low in anchors:
                continue
            if len(low) <= 2 and not _is_technical_token(tok):
                continue
            anchors.append(low)

    for match in _FILE_TOKEN_RE.finditer(raw):
        add(match.group(0))
    for match in _PATH_TOKEN_RE.finditer(raw):
        add(match.group(0))
    for match in _PROPER_TOKEN_RE.finditer(raw):
        add(match.group(0))
    return anchors


def _context_strings(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        parts: list[str] = []
        for item in value.values():
            parts.extend(_context_strings(item))
        return parts
    if isinstance(value, (list, tuple, set)):
        parts = []
        for item in value:
            parts.extend(_context_strings(item))
        return parts
    return [str(value)]


def session_context_anchors(session_context: Any) -> list[str]:
    anchors: list[str] = []
    for text in _context_strings(session_context):
        for token in extract_technical_anchors(text):
            if token not in anchors:
                anchors.append(token)
    return anchors[:16]


def build_contextual_query(query: str, session_context: Any = None) -> str:
    """Filter the ask and, when it is specific-term poor, anchor it with session tech tokens."""
    tokens = filter_query_tokens(query)
    anchors = session_context_anchors(session_context)
    specific = [tok for tok in tokens if len(tok) >= 3 and not _is_technical_token(tok)]
    if anchors and (len(tokens) < 3 or (len(specific) < 2 and not has_technical_token(query))):
        for token in anchors:
            if token not in tokens:
                tokens.append(token)
    return " ".join(tokens)


class AtlasIndex:
    def __init__(self, vault: AtlasVault) -> None:
        self.vault = vault
        self.root: Path = vault.root
        self.db_path: Path = self.root / "index.db"
        self._lock = threading.RLock()
        self._conn: Optional[sqlite3.Connection] = None

    # -- connection / schema ----------------------------------------------

    def _connect(self) -> sqlite3.Connection:
        if self._conn is None:
            self.root.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.db_path), timeout=20, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA busy_timeout = 10000")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS notes (
                    path TEXT PRIMARY KEY,
                    core TEXT NOT NULL,
                    type TEXT,
                    title TEXT,
                    tags TEXT NOT NULL DEFAULT '[]',
                    reviewed INTEGER NOT NULL DEFAULT 0,
                    auto_generated INTEGER NOT NULL DEFAULT 0,
                    mtime REAL NOT NULL,
                    hash TEXT NOT NULL,
                    note_id TEXT,
                    source_session TEXT,
                    commit_sha TEXT,
                    updated TEXT,
                    access_count INTEGER NOT NULL DEFAULT 0,
                    last_accessed_at REAL,
                    size_bytes INTEGER NOT NULL DEFAULT 0,
                    changed_by TEXT NOT NULL DEFAULT 'user',
                    changed_at REAL NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS atlas_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS links (
                    src_path TEXT NOT NULL,
                    dst_raw TEXT NOT NULL,
                    dst_path TEXT,
                    unresolved INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (src_path, dst_raw)
                );
                CREATE INDEX IF NOT EXISTS idx_links_src ON links(src_path);
                CREATE INDEX IF NOT EXISTS idx_links_dst ON links(dst_path);
                CREATE INDEX IF NOT EXISTS idx_links_unresolved ON links(unresolved);
                CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
                    path UNINDEXED,
                    core UNINDEXED,
                    title,
                    tags,
                    body,
                    tokenize='unicode61'
                );
                """
            )
            columns = {row[1] for row in conn.execute("PRAGMA table_info(notes)")}
            if "auto_generated" not in columns:
                conn.execute("ALTER TABLE notes ADD COLUMN auto_generated INTEGER NOT NULL DEFAULT 0")
                conn.commit()
            if "access_count" not in columns:
                conn.execute("ALTER TABLE notes ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0")
            if "last_accessed_at" not in columns:
                conn.execute("ALTER TABLE notes ADD COLUMN last_accessed_at REAL")
            if "size_bytes" not in columns:
                conn.execute("ALTER TABLE notes ADD COLUMN size_bytes INTEGER NOT NULL DEFAULT 0")
            if "changed_by" not in columns:
                conn.execute("ALTER TABLE notes ADD COLUMN changed_by TEXT NOT NULL DEFAULT 'user'")
            if "changed_at" not in columns:
                conn.execute("ALTER TABLE notes ADD COLUMN changed_at REAL NOT NULL DEFAULT 0")
            conn.commit()
            self._conn = conn
        return self._conn

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                with contextlib.suppress(Exception):
                    self._conn.close()
                self._conn = None

    def ensure_current(self) -> None:
        """Create schema if needed; rebuild once when the DB has no notes yet."""
        with self._lock:
            conn = self._connect()
            has_notes = conn.execute("SELECT 1 FROM notes LIMIT 1").fetchone() is not None
        if not has_notes:
            files = self.vault.list_markdown()
            if files:
                self.sync()

    # -- note parsing / upsert --------------------------------------------

    def _parse_note_file(self, rel: str) -> Optional[dict[str, Any]]:
        rel = note_rel_from_atlas(rel)
        path = resolve_inside(self.root, rel)
        if not path.is_file():
            return None
        data = path.read_bytes()
        stat = path.stat()
        text = data.decode("utf-8", errors="replace")
        meta, body = parse_frontmatter(text)
        title = note_title(meta, rel, body)
        name = PurePosixPath(rel).name
        note_type = str(meta.get("type") or "").strip().lower()
        if not note_type:
            note_type = {
                "INDEX.md": "index",
                "LOG.md": "log",
                "SCHEMA.md": "schema",
            }.get(name, "note")
        links: list[tuple[str, Optional[str], int]] = []
        targets = list(extract_wikilinks(body))
        raw_meta_links = meta.get("links")
        if isinstance(raw_meta_links, list):
            for item in raw_meta_links:
                value = str(item).strip()
                if value.startswith("[[") and value.endswith("]]"):
                    value = value[2:-2].strip()
                value = value.split("|", 1)[0].strip()
                if value and value not in targets:
                    targets.append(value)
        for target in targets:
            resolved = resolve_wikilink(self.root, rel, target)
            links.append((target, resolved, 0 if resolved else 1))
        return {
            "path": rel,
            "core": core_of_path(rel),
            "type": note_type,
            "title": title,
            "tags": _tags_list(meta.get("tags")),
            "reviewed": 1 if _reviewed_bool(meta.get("reviewed")) else 0,
            "auto_generated": 1 if _reviewed_bool(meta.get("auto_generated")) else 0,
            "mtime": float(stat.st_mtime),
            "hash": sha256_bytes(data),
            "note_id": str(meta.get("id") or ""),
            "source_session": str(meta.get("source_session") or ""),
            "commit_sha": str(meta.get("commit") or ""),
            "updated": str(meta.get("updated") or ""),
            "size_bytes": len(body.encode("utf-8")),
            "body": body,
            "links": links,
        }

    def _upsert_record(self, conn: sqlite3.Connection, record: dict[str, Any], *, actor: str = "user") -> None:
        rel = record["path"]
        old = conn.execute(
            "SELECT hash, access_count, last_accessed_at, changed_by, changed_at FROM notes WHERE path = ?",
            (rel,),
        ).fetchone()
        access_count = int(old["access_count"] or 0) if old is not None else 0
        last_accessed = old["last_accessed_at"] if old is not None else None
        if old is not None and str(old["hash"] or "") == str(record["hash"] or ""):
            changed_by = str(old["changed_by"] or "user")
            changed_at = float(old["changed_at"] or 0)
        else:
            changed_by = "agent" if str(actor or "").lower() in {"agent", "librarian", "scan", "ingest", "evolve"} else "user"
            changed_at = time.time()
        conn.execute("DELETE FROM notes_fts WHERE path = ?", (rel,))
        conn.execute("DELETE FROM links WHERE src_path = ?", (rel,))
        conn.execute("DELETE FROM notes WHERE path = ?", (rel,))
        conn.execute(
            """
            INSERT INTO notes(path, core, type, title, tags, reviewed, auto_generated, mtime, hash,
                              note_id, source_session, commit_sha, updated, access_count, last_accessed_at,
                              size_bytes, changed_by, changed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                rel,
                record["core"],
                record["type"],
                record["title"],
                json.dumps(record["tags"], ensure_ascii=False),
                record["reviewed"],
                record.get("auto_generated", 0),
                record["mtime"],
                record["hash"],
                record["note_id"],
                record["source_session"],
                record["commit_sha"],
                record["updated"],
                access_count,
                last_accessed,
                int(record.get("size_bytes") or 0),
                changed_by,
                changed_at,
            ),
        )
        conn.execute(
            "INSERT INTO notes_fts(path, core, title, tags, body) VALUES (?, ?, ?, ?, ?)",
            (
                rel,
                record["core"],
                record["title"],
                " ".join(record["tags"]),
                record["body"],
            ),
        )
        for dst_raw, dst_path, unresolved in record["links"]:
            conn.execute(
                "INSERT OR REPLACE INTO links(src_path, dst_raw, dst_path, unresolved) VALUES (?, ?, ?, ?)",
                (rel, dst_raw, dst_path, unresolved),
            )

    def _resolve_pending_links(self, conn: sqlite3.Connection) -> int:
        rows = conn.execute(
            "SELECT src_path, dst_raw FROM links WHERE unresolved = 1 OR dst_path IS NULL"
        ).fetchall()
        changed = 0
        for row in rows:
            resolved = resolve_wikilink(self.root, row["src_path"], row["dst_raw"])
            if resolved:
                conn.execute(
                    "UPDATE links SET dst_path = ?, unresolved = 0 WHERE src_path = ? AND dst_raw = ?",
                    (resolved, row["src_path"], row["dst_raw"]),
                )
                changed += 1
        return changed

    def update_note(self, rel: str, *, force: bool = False, actor: str = "user") -> bool:
        """Incrementally index one ``.md`` note (remove if the file vanished)."""
        rel = note_rel_from_atlas(rel)
        if not rel.endswith(".md"):
            return False
        if ".trash" in PurePosixPath(rel).parts:
            return False
        if rel in _SKIP_INDEX_FILES:
            return False
        with self._lock:
            conn = self._connect()
            try:
                path = resolve_inside(self.root, rel)
            except ValueError:
                return False
            if not path.is_file():
                return self.remove_note(rel)
            record = self._parse_note_file(rel)
            if record is None:
                return self.remove_note(rel)
            if not force:
                existing = conn.execute("SELECT hash, mtime FROM notes WHERE path = ?", (rel,)).fetchone()
                if existing is not None and existing["hash"] == record["hash"] and float(existing["mtime"]) == record["mtime"]:
                    return False
            with conn:
                self._upsert_record(conn, record, actor=actor)
                self._resolve_pending_links(conn)
            return True

    def remove_note(self, rel: str) -> bool:
        rel = note_rel_from_atlas(rel)
        with self._lock:
            conn = self._connect()
            with conn:
                cur = conn.execute("DELETE FROM notes WHERE path = ?", (rel,))
                conn.execute("DELETE FROM links WHERE src_path = ?", (rel,))
                conn.execute("DELETE FROM notes_fts WHERE path = ?", (rel,))
                conn.execute(
                    "UPDATE links SET dst_path = NULL, unresolved = 1 WHERE dst_path = ?",
                    (rel,),
                )
            return cur.rowcount > 0

    def sync(self) -> dict[str, int]:
        """Incrementally reconcile the index with the files on disk."""
        files = self.vault.list_markdown()
        with self._lock:
            conn = self._connect()
            stored = {row["path"]: float(row["mtime"]) for row in conn.execute("SELECT path, mtime FROM notes")}
        updated = 0
        removed = 0
        for rel in files:
            if rel in _SKIP_INDEX_FILES:
                continue
            try:
                mtime = float(resolve_inside(self.root, rel).stat().st_mtime)
            except (OSError, ValueError):
                continue
            old = stored.get(rel)
            if old is None or abs(old - mtime) > 1e-6:
                if self.update_note(rel):
                    updated += 1
        for rel in sorted(set(stored) - set(files)):
            if self.remove_note(rel):
                removed += 1
        return {"updated": updated, "removed": removed, "total": len(files)}

    def rebuild_index(self) -> int:
        """Drop all index rows and rebuild from the Markdown files."""
        files = [rel for rel in self.vault.list_markdown() if rel not in _SKIP_INDEX_FILES]
        with self._lock:
            conn = self._connect()
            with conn:
                conn.execute("DELETE FROM notes")
                conn.execute("DELETE FROM links")
                conn.execute("DELETE FROM notes_fts")
                for rel in files:
                    record = self._parse_note_file(rel)
                    if record is not None:
                        self._upsert_record(conn, record, actor="user")
                self._resolve_pending_links(conn)
            try:
                from atlas import translator

                translator.cleanup_orphans(self.vault)
            except Exception:
                pass
            return len(files)

    # -- graph/status counts ----------------------------------------------

    def core_stats(self) -> dict[str, dict[str, int]]:
        """``{core: {"notes": knowledge notes, "links": links from notes}}`` for status reports."""
        with self._lock:
            conn = self._connect()
            note_rows = conn.execute(
                """
                SELECT core, COUNT(*) AS n FROM notes
                WHERE path NOT LIKE '%/INDEX.md' AND path NOT LIKE '%/LOG.md'
                  AND path NOT LIKE '%/SCHEMA.md'
                GROUP BY core
                """
            ).fetchall()
            link_rows = conn.execute(
                """
                SELECT notes.core AS core, COUNT(*) AS n
                FROM links JOIN notes ON notes.path = links.src_path
                WHERE notes.path NOT LIKE '%/INDEX.md' AND notes.path NOT LIKE '%/LOG.md'
                  AND notes.path NOT LIKE '%/SCHEMA.md'
                GROUP BY notes.core
                """
            ).fetchall()
        stats: dict[str, dict[str, int]] = {}
        for row in note_rows:
            stats.setdefault(str(row["core"]), {"notes": 0, "links": 0})["notes"] = int(row["n"] or 0)
        for row in link_rows:
            stats.setdefault(str(row["core"]), {"notes": 0, "links": 0})["links"] = int(row["n"] or 0)
        return stats

    def all_note_meta(self, *, include_system: bool = False) -> list[dict[str, Any]]:
        """Every indexed note's metadata (newest DB state) for graph/tree/completion."""
        with self._lock:
            conn = self._connect()
            clauses = []
            if not include_system:
                clauses.append("path NOT LIKE '%/LOG.md' AND path NOT LIKE '%/SCHEMA.md'")
            where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
            rows = conn.execute(
                f"""
                SELECT path, core, type, title, tags, reviewed, auto_generated, updated,
                       access_count, last_accessed_at, mtime, size_bytes, changed_by, changed_at
                FROM notes {where} ORDER BY path
                """
            ).fetchall()
        return [
            {
                "path": row["path"],
                "core": row["core"],
                "type": row["type"],
                "title": row["title"],
                "tags": json.loads(row["tags"] or "[]"),
                "reviewed": bool(row["reviewed"]),
                "auto_generated": bool(row["auto_generated"]) if "auto_generated" in row.keys() else False,
                "updated": row["updated"],
                "access_count": int(row["access_count"] or 0) if "access_count" in row.keys() else 0,
                "last_accessed_at": row["last_accessed_at"] if "last_accessed_at" in row.keys() else None,
                "mtime": float(row["mtime"] or 0.0) if "mtime" in row.keys() else 0.0,
                "size_bytes": int(row["size_bytes"] or 0) if "size_bytes" in row.keys() else 0,
                "changed_by": str(row["changed_by"] or "user") if "changed_by" in row.keys() else "user",
                "changed_at": float(row["changed_at"] or 0.0) if "changed_at" in row.keys() else 0.0,
            }
            for row in rows
        ]

    def all_links(self) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                "SELECT src_path, dst_raw, dst_path, unresolved FROM links ORDER BY src_path, dst_raw"
            ).fetchall()
        return [
            {
                "src_path": row["src_path"],
                "dst_raw": row["dst_raw"],
                "dst_path": row["dst_path"],
                "unresolved": bool(row["unresolved"]),
            }
            for row in rows
        ]

    def note_meta(self, path: str) -> Optional[dict[str, Any]]:
        rel = note_rel_from_atlas(path)
        with self._lock:
            conn = self._connect()
            row = conn.execute(
                "SELECT path, core, type, title, tags, reviewed, auto_generated, hash, mtime, updated, size_bytes FROM notes WHERE path = ?",
                (rel,),
            ).fetchone()
        if row is None:
            return None
        return {
            "path": row["path"],
            "core": row["core"],
            "type": row["type"],
            "title": row["title"],
            "tags": json.loads(row["tags"] or "[]"),
            "reviewed": bool(row["reviewed"]),
            "auto_generated": bool(row["auto_generated"]),
            "hash": row["hash"],
            "mtime": row["mtime"],
            "updated": row["updated"],
            "size_bytes": int(row["size_bytes"] or 0) if "size_bytes" in row.keys() else 0,
        }

    # -- unseen agent changes ----------------------------------------------

    def last_seen_at(self) -> float:
        with self._lock:
            conn = self._connect()
            row = conn.execute("SELECT value FROM atlas_meta WHERE key = 'last_seen_at'").fetchone()
        try:
            return float(row["value"]) if row is not None else 0.0
        except (TypeError, ValueError):
            return 0.0

    def mark_seen(self, when: Optional[float] = None) -> float:
        stamp = time.time() if when is None else float(when)
        with self._lock:
            conn = self._connect()
            with conn:
                conn.execute(
                    "INSERT INTO atlas_meta(key, value) VALUES('last_seen_at', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (str(stamp),),
                )
        return stamp

    def unseen_count(self) -> int:
        seen = self.last_seen_at()
        with self._lock:
            conn = self._connect()
            row = conn.execute(
                "SELECT COUNT(*) AS n FROM notes WHERE changed_by = 'agent' AND changed_at > ? "
                "AND path NOT LIKE '%/INDEX.md' AND path NOT LIKE '%/LOG.md' AND path NOT LIKE '%/SCHEMA.md'",
                (seen,),
            ).fetchone()
        return int(row["n"] or 0) if row is not None else 0

    def unseen_paths(self, seen: Optional[float] = None, limit: int = 40) -> list[str]:
        """Agent-created/changed note paths newer than last_seen_at (newest first)."""
        since = self.last_seen_at() if seen is None else float(seen)
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                "SELECT path FROM notes WHERE changed_by = 'agent' AND changed_at > ? "
                "AND path NOT LIKE '%/INDEX.md' AND path NOT LIKE '%/LOG.md' AND path NOT LIKE '%/SCHEMA.md' "
                "ORDER BY changed_at DESC LIMIT ?",
                (since, max(1, min(int(limit or 40), 40))),
            ).fetchall()
        return [str(row["path"]) for row in rows]

    # -- usage feedback ----------------------------------------------------

    def touch_access(self, rel: str, *, when: Optional[float] = None) -> bool:
        """Increment access_count and last_accessed_at for one indexed note."""
        try:
            rel = note_rel_from_atlas(rel)
            if ".trash" in PurePosixPath(rel).parts:
                return False
            stamp = time.time() if when is None else float(when)
            with self._lock:
                conn = self._connect()
                with conn:
                    cur = conn.execute(
                        "UPDATE notes SET access_count = COALESCE(access_count, 0) + 1, "
                        "last_accessed_at = ? WHERE path = ?",
                        (stamp, rel),
                    )
                    return cur.rowcount > 0
        except Exception:
            return False

    def access_counts(self) -> dict[str, int]:
        with self._lock:
            conn = self._connect()
            rows = conn.execute("SELECT path, access_count FROM notes").fetchall()
        return {str(row["path"]): int(row["access_count"] or 0) for row in rows}

    # -- link graph queries ------------------------------------------------

    def outgoing_links(self, rel: str) -> list[dict[str, Any]]:
        rel = note_rel_from_atlas(rel)
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                "SELECT dst_raw, dst_path, unresolved FROM links WHERE src_path = ? ORDER BY dst_raw",
                (rel,),
            ).fetchall()
        return [
            {
                "raw": row["dst_raw"],
                "path": row["dst_path"],
                "resolved": not bool(row["unresolved"]),
            }
            for row in rows
        ]

    def incoming_links(self, rel: str) -> list[dict[str, Any]]:
        rel = note_rel_from_atlas(rel)
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                "SELECT src_path FROM links WHERE dst_path = ? ORDER BY src_path",
                (rel,),
            ).fetchall()
        return [{"path": row["src_path"], "resolved": True} for row in rows]

    def degree(self, rel: str) -> int:
        rel = note_rel_from_atlas(rel)
        with self._lock:
            conn = self._connect()
            row = conn.execute(
                """
                SELECT COUNT(DISTINCT CASE WHEN src_path = ? THEN dst_path ELSE src_path END) AS d
                FROM links
                WHERE unresolved = 0 AND dst_path IS NOT NULL AND (src_path = ? OR dst_path = ?)
                """,
                (rel, rel, rel),
            ).fetchone()
        return int(row["d"] or 0) if row else 0

    def neighbors(self, rel: str) -> list[str]:
        rel = note_rel_from_atlas(rel)
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                """
                SELECT DISTINCT CASE WHEN src_path = ? THEN dst_path ELSE src_path END AS other
                FROM links
                WHERE unresolved = 0 AND dst_path IS NOT NULL AND (src_path = ? OR dst_path = ?)
                ORDER BY other
                """,
                (rel, rel, rel),
            ).fetchall()
        return [row["other"] for row in rows if row["other"] and row["other"] != rel]

    # -- search ------------------------------------------------------------

    def search_fts(
        self,
        query: str,
        *,
        core: Optional[str] = None,
        active_core: Optional[str] = None,
        limit: int = 8,
        include_system: bool = False,
    ) -> list[dict[str, Any]]:
        expanded = expand_search_query(query)
        filtered = " ".join(filter_query_tokens(expanded))
        match = _escape_fts_query(filtered)
        if not match:
            return []
        query_tokens = set(_query_tokens(filtered))
        limit = max(1, min(int(limit or 8), 50))
        params: list[Any] = [match]
        core_clause = ""
        if core:
            core_clause = "AND notes.core = ?"
            params.append(core)
        system_clause = ""
        if not include_system:
            system_clause = (
                "AND notes.path NOT LIKE '%/LOG.md' AND notes.path NOT LIKE '%/SCHEMA.md'"
            )
        with self._lock:
            conn = self._connect()
            rows = conn.execute(
                f"""
                SELECT notes.path, notes.core, notes.type, notes.title, notes.tags,
                       notes.reviewed, notes.access_count,
                       snippet(notes_fts, -1, '', '', '…', 16) AS snip,
                       bm25(notes_fts) AS rank
                FROM notes_fts
                JOIN notes ON notes.path = notes_fts.path
                WHERE notes_fts MATCH ? {core_clause} {system_clause}
                ORDER BY rank ASC
                LIMIT ?
                """,
                (*params, max(limit * 5, 40)),
            ).fetchall()
        results: list[dict[str, Any]] = []
        for row in rows:
            base = -float(row["rank"] or 0.0)
            boost = 0.0
            if active_core and row["core"] == active_core:
                boost = 1.0
            elif row["core"] == CORE_DIR:
                boost = 0.5
            access_count = int(row["access_count"] or 0) if "access_count" in row.keys() else 0
            boost += min(0.35, access_count * 0.03)
            title_text = str(row["title"] or "").casefold()
            tags_text = " ".join(json.loads(row["tags"] or "[]")).casefold()
            path_text = str(row["path"] or "").casefold()
            title_hits = sum(1 for token in query_tokens if len(token) >= 3 and token in title_text)
            tag_hits = sum(1 for token in query_tokens if len(token) >= 3 and token in tags_text)
            path_hits = sum(1 for token in query_tokens if len(token) >= 3 and token in path_text)
            boost += min(7.5, title_hits * 2.6) + min(3.5, tag_hits * 1.6) + min(2.0, path_hits * 0.8)
            snippet = " ".join(str(row["snip"] or "").split())
            if not snippet:
                snippet = _snippet_from_text(title_text or path_text)
            raw_query = str(query or "").strip().casefold()
            identifier_like = bool(re.search(r"[_./:-]", raw_query)) or (
                raw_query.isascii() and raw_query.isupper() and len(raw_query) >= 3
            )
            if identifier_like and raw_query:
                if raw_query in title_text or raw_query in path_text:
                    boost += 8.0
                if raw_query in snippet.casefold():
                    boost += 5.0
            results.append(
                {
                    "path": row["path"],
                    "core": row["core"],
                    "type": row["type"],
                    "title": row["title"],
                    "tags": json.loads(row["tags"] or "[]"),
                    "reviewed": bool(row["reviewed"]),
                    "access_count": access_count,
                    "snippet": snippet[:240],
                    "reason": "fts",
                    "score": round(base + boost, 6),
                }
            )
        results.sort(key=lambda item: (-float(item["score"]), item["path"]))
        return results[:limit]

    def _index_title_candidates(
        self, core: str, terms: list[str], *, limit: int, max_chars: int = 1200
    ) -> list[dict[str, Any]]:
        """Fuzzy title fallback from the active core's INDEX.md, hard-bounded by chars."""
        if not terms or limit <= 0:
            return []
        prefer = f"{CORES_DIR}/{core}/INDEX.md" if core and core != CORE_DIR else f"{CORE_DIR}/INDEX.md"
        fallback_files = [prefer]
        if core and core != CORE_DIR:
            fallback_files.append(f"{CORE_DIR}/INDEX.md")
        normalized_terms = [t.casefold() for t in terms if len(t) >= 2]
        if not normalized_terms:
            return []
        for rel in fallback_files:
            try:
                text = self.vault.read_note(rel)
            except (OSError, ValueError):
                continue
            found: list[tuple[float, float, str, str, int]] = []
            for raw_line in text.splitlines():
                line = raw_line.strip()
                if not line.startswith("|") or line.startswith(("|---", "| path", "|------")):
                    continue
                cells = [cell.strip().replace("\\|", "|") for cell in line.strip("|").split("|")]
                if len(cells) < 2:
                    continue
                rel_note, title = cells[0].strip(), cells[1].strip()
                if not rel_note.endswith(".md") or not title:
                    continue
                if rel_note in {"INDEX.md", "LOG.md", "SCHEMA.md"} or title.casefold() in {"title"}:
                    continue
                full_path = (
                    f"{CORES_DIR}/{core}/{rel_note}"
                    if core and core != CORE_DIR
                    else f"{CORE_DIR}/{rel_note}"
                )
                haystack = f"{title} {rel_note}".casefold()
                title_tokens = FTS_TOKEN_RE.findall(haystack)
                quality = 0.0
                for term in normalized_terms:
                    if term in haystack:
                        quality = max(quality, 2.0 + (0.5 if term in title.casefold() else 0.0))
                        continue
                    for candidate in title_tokens:
                        if len(candidate) >= 3:
                            ratio = difflib.SequenceMatcher(None, term, candidate).ratio()
                            if ratio >= 0.72:
                                quality = max(quality, ratio)
                if quality <= 0:
                    continue
                try:
                    mtime = (self.root / full_path).stat().st_mtime
                except OSError:
                    mtime = 0.0
                found.append((quality, mtime, full_path, title, len(found)))
            found.sort(key=lambda item: (-item[0], -item[1], item[2]))
            matched: list[dict[str, Any]] = []
            used_chars = 0
            for _quality, _mtime, full_path, title, _order in found:
                entry_line = f"[[{full_path}]] — {title}"
                if used_chars + len(entry_line) > max_chars:
                    break
                used_chars += len(entry_line) + 1
                matched.append(
                    {
                        "path": full_path,
                        "title": title[:200],
                        "snippet": title[:160],
                        "score": 0.0,
                    }
                )
                if len(matched) >= limit:
                    break
            if matched:
                return matched
        return []

    def shortlist_for_librarian(
        self,
        query: str,
        session_context: Any = None,
        limit: int = 15,
        *,
        core: Optional[str] = None,
        active_core: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        """Compact FTS shortlist (path, title, snippet, BM25 score) for the Librarian."""
        contextual = build_contextual_query(query, session_context)
        if not contextual:
            return []
        limit = max(1, min(int(limit or 15), 30))
        found = self.search_fts(
            contextual, core=core, active_core=active_core, limit=limit
        )
        candidates: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in found:
            path = str(item.get("path") or "")
            if not path or path in seen or PurePosixPath(path).name in _SYSTEM_SEARCH_NAMES or PurePosixPath(path).name == "INDEX.md":
                continue
            seen.add(path)
            candidates.append(
                {
                    "path": path,
                    "title": str(item.get("title") or ""),
                    "snippet": str(item.get("snippet") or "")[:200],
                    "score": round(float(item.get("score") or 0.0), 6),
                }
            )
        if len(candidates) < 3:
            fallback_core = active_core or core
            if not fallback_core:
                cores_dir = self.root / CORES_DIR
                if cores_dir.is_dir():
                    known = sorted(
                        path.name
                        for path in cores_dir.iterdir()
                        if path.is_dir() and (path / "INDEX.md").is_file()
                    )
                    if len(known) == 1:
                        fallback_core = known[0]
            if fallback_core:
                terms = filter_query_tokens(contextual)
                for item in self._index_title_candidates(
                    str(fallback_core), terms, limit=limit - len(candidates), max_chars=1200
                ):
                    if item["path"] in seen or PurePosixPath(item["path"]).name == "INDEX.md":
                        continue
                    seen.add(item["path"])
                    candidates.append(item)
        return candidates[:limit]

    def _neighbor_snippet(self, rel: str) -> str:
        try:
            path = resolve_inside(self.root, rel)
            with path.open("r", encoding="utf-8", errors="replace") as fh:
                head = fh.read(4096)
            _, body = parse_frontmatter(head)
            return _snippet_from_text(body)
        except (OSError, ValueError):
            return ""

    def search_hybrid(
        self,
        query: str,
        *,
        core: Optional[str] = None,
        active_core: Optional[str] = None,
        limit: int = 8,
        max_degree: int = DEFAULT_DEGREE_CAP,
        max_neighbors: int = DEFAULT_MAX_NEIGHBORS,
        include_system: bool = False,
    ) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit or 8), 50))
        primaries = self.search_fts(
            query,
            core=core,
            active_core=active_core,
            limit=limit,
            include_system=include_system,
        )
        if not primaries:
            return []
        scores = {
            item["path"]: float(item["score"])
            for item in self.search_fts(
                query, core=None, active_core=active_core, limit=200, include_system=include_system
            )
        }
        results: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in primaries:
            if len(results) >= limit:
                break
            results.append(item)
            seen.add(item["path"])
        if len(results) >= limit:
            return results
        max_neighbors = max(0, min(int(max_neighbors), 8))
        for seed in primaries:
            if len(results) >= limit:
                break
            seed_path = seed["path"]
            if self.degree(seed_path) > max_degree:
                continue
            candidates: list[str] = []
            for neighbor in self.neighbors(seed_path):
                if neighbor in seen:
                    continue
                if not include_system and PurePosixPath(neighbor).name in _SYSTEM_SEARCH_NAMES:
                    continue
                if core and core_of_path(neighbor) != core:
                    continue
                candidates.append(neighbor)
            candidates.sort(key=lambda path: (-scores.get(path, 0.0), path))
            for neighbor in candidates[:max_neighbors]:
                if len(results) >= limit:
                    break
                if neighbor in seen:
                    continue
                seen.add(neighbor)
                results.append(
                    {
                        "path": neighbor,
                        "core": core_of_path(neighbor),
                        "type": "",
                        "title": PurePosixPath(neighbor).stem,
                        "tags": [],
                        "reviewed": False,
                        "snippet": self._neighbor_snippet(neighbor),
                        "reason": f"graph-1hop:{seed_path}",
                        "score": round(scores.get(neighbor, 0.0), 6),
                    }
                )
        return results[:limit]

    def search_tree(self, query: str, *, core: Optional[str] = None, limit: int = 8) -> list[dict[str, Any]]:
        tokens = _query_tokens(query)
        if not tokens:
            return []
        limit = max(1, min(int(limit or 8), 50))
        index_files: list[str] = [f"{CORE_DIR}/INDEX.md"]
        if core:
            index_files.append(f"{CORES_DIR}/{core}/INDEX.md")
        else:
            for path in sorted((self.root / CORES_DIR).glob("*/INDEX.md")) if (self.root / CORES_DIR).is_dir() else []:
                index_files.append(path.relative_to(self.root).as_posix())
        results: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()
        core_re = re.compile(r"cores/([a-z0-9][a-z0-9_-]{0,63})(?:/|$)")
        for rel in index_files:
            try:
                text = self.vault.read_note(rel)
            except (OSError, ValueError):
                continue
            source_core = core_of_path(rel)
            for raw_line in text.splitlines():
                line = raw_line.strip()
                if not line or line.startswith(("#", "<!--", "|---")):
                    continue
                low = line.casefold()
                hits = sum(1 for token in tokens if token in low)
                if hits == 0:
                    continue
                path = ""
                for link in extract_wikilinks(line):
                    resolved = resolve_wikilink(self.root, rel, link)
                    if resolved:
                        path = resolved
                        break
                if not path:
                    match = core_re.search(line)
                    if match:
                        candidate = f"{CORES_DIR}/{match.group(1)}/INDEX.md"
                        if resolve_inside(self.root, candidate).is_file():
                            path = candidate
                if not path:
                    path = rel
                key = (path, line)
                if key in seen:
                    continue
                seen.add(key)
                results.append(
                    {
                        "path": path,
                        "core": source_core if path == rel else core_of_path(path),
                        "type": "index",
                        "title": line[:120],
                        "tags": [],
                        "reviewed": False,
                        "snippet": line[:240],
                        "reason": "tree-index",
                        "score": float(hits),
                    }
                )
        results.sort(key=lambda item: (-float(item["score"]), item["path"], item["snippet"]))
        return results[:limit]
