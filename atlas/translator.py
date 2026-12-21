"""Atlas note translator with a persistent delta cache.

Original Markdown notes and index.db are never modified. Translations live in
``<vault>/.cache/translations.db`` keyed by ``(note_path, lang)``. A changed
note only sends new or changed Markdown blocks to the auxiliary model; code
blocks, frontmatter and inline technical tokens stay untouched.
"""

from __future__ import annotations

import concurrent.futures
import contextvars
import hashlib
import json
import re
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

from atlas.vault import AtlasVault, resolve_inside, utc_now_iso

CACHE_DIR = ".cache"
CACHE_FILE = "translations.db"
MAX_ENTRIES = 1000
CHUNK_MAX_BLOCKS = 6
CHUNK_MAX_CHARS = 2500
TRANSLATE_CONCURRENCY = 3
CHUNK_TIMEOUT_S = 90.0
CHUNK_MAX_TOKENS = 4096
SUPPORTED_LANGS = {"ru", "en"}
FENCE_RE = re.compile(r"(?ms)^(```|~~~)[^\n]*\n.*?\n\1[ \t]*$")
BLANK_RE = re.compile(r"(\n[ \t]*\n+)")
MASK_RE = re.compile(r"`[^`\n]+`|https?://[^\s)\]>\"']+|\[\[[^\]]+\]\]")
PLACEHOLDER_RE = re.compile(r"⟦(\d+)⟧")
_LOCK = threading.RLock()


class TranslationError(RuntimeError):
    """Real translation call failed; surfaced to the UI instead of a fake copy."""


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def cache_path(vault: AtlasVault) -> Path:
    folder = vault.root / CACHE_DIR
    folder.mkdir(parents=True, exist_ok=True)
    return folder / CACHE_FILE


def _connect(vault: AtlasVault) -> sqlite3.Connection:
    path = cache_path(vault)
    conn = sqlite3.connect(str(path), timeout=20, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 10000")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS note_translations(
            note_path TEXT,
            lang TEXT,
            file_hash TEXT,
            model_id TEXT,
            blocks_json TEXT,
            updated_at TEXT,
            PRIMARY KEY (note_path, lang)
        )
        """
    )
    conn.commit()
    return conn


def _open_existing(vault: AtlasVault) -> Optional[sqlite3.Connection]:
    path = vault.root / CACHE_DIR / CACHE_FILE
    if not path.is_file():
        return None
    return _connect(vault)


def model_id_for_task() -> str:
    try:
        from atlas.aux_route import describe_atlas_aux_route

        return describe_atlas_aux_route("atlas_translator")
    except Exception:
        return "auto:main"


def call_aux_model(system_prompt: str, user_prompt: str, **kwargs: Any) -> str:
    from atlas import librarian

    kwargs.setdefault("task", "atlas_translator")
    return librarian.call_aux_model(system_prompt, user_prompt, **kwargs)


# ---------------------------------------------------------------------------
# Markdown segmentation and masking
# ---------------------------------------------------------------------------


def split_segments(text: str) -> list[tuple[str, str]]:
    """Split markdown into raw (frontmatter/code/whitespace) and block pieces."""
    segments: list[tuple[str, str]] = []
    start = 0
    if text.startswith("---"):
        match = re.match(r"^---\s*\n.*?\n---+\s*(?:\n|$)", text, re.DOTALL)
        if match:
            segments.append(("raw", match.group(0)))
            start = match.end()
    rest = text[start:]
    cursor = 0
    for fence in FENCE_RE.finditer(rest):
        segments.extend(_split_text(rest[cursor : fence.start()]))
        segments.append(("raw", fence.group(0)))
        cursor = fence.end()
    segments.extend(_split_text(rest[cursor:]))
    return segments


def _split_text(chunk: str) -> list[tuple[str, str]]:
    if not chunk:
        return []
    pieces = BLANK_RE.split(chunk)
    result: list[tuple[str, str]] = []
    for index, piece in enumerate(pieces):
        if index % 2 == 1:
            result.append(("raw", piece))
        elif piece:
            kind = "block" if piece.strip() else "raw"
            result.append((kind, piece))
    return result


def mask_inline(block: str) -> tuple[str, list[str]]:
    tokens: list[str] = []

    def protect(match: re.Match[str]) -> str:
        tokens.append(match.group(0))
        return f"⟦{len(tokens) - 1}⟧"

    return MASK_RE.sub(protect, block), tokens


def restore_inline(text: str, tokens: list[str]) -> str:
    def restore(match: re.Match[str]) -> str:
        index = int(match.group(1))
        return tokens[index] if index < len(tokens) else match.group(0)

    return PLACEHOLDER_RE.sub(restore, text)


def _block_hash(block: str) -> str:
    return _sha256(block.encode("utf-8"))


def _parse_blocks(raw: str) -> list[dict[str, str]]:
    try:
        data = json.loads(raw or "{}")
    except ValueError:
        return []
    items = data.get("blocks") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return []
    result: list[dict[str, str]] = []
    for item in items:
        if isinstance(item, dict) and isinstance(item.get("hash"), str) and isinstance(item.get("translated"), str):
            result.append({"hash": item["hash"], "translated": item["translated"]})
    return result


def _blocks_json(blocks: list[tuple[str, str]]) -> str:
    return json.dumps({"blocks": [{"hash": h, "translated": t} for h, t in blocks]}, ensure_ascii=False)


def _reconstruct(segments: list[tuple[str, str]], translations: dict[str, str]) -> str:
    parts: list[str] = []
    for kind, value in segments:
        if kind == "block" and value.strip() and _block_hash(value) in translations:
            parts.append(translations[_block_hash(value)])
        else:
            parts.append(value)
    return "".join(parts)


def _parse_translated_blocks(raw: str, expected: int) -> list[str]:
    text = str(raw or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    parsed: Any = None
    try:
        parsed = json.loads(text)
    except ValueError:
        match = re.search(r"\{.*\}", text, re.DOTALL)
        if match:
            try:
                parsed = json.loads(match.group(0))
            except ValueError:
                parsed = None
    if isinstance(parsed, dict) and isinstance(parsed.get("blocks"), list):
        items = parsed["blocks"]
    elif isinstance(parsed, list):
        items = parsed
    else:
        items = []
    if len(items) != expected:
        raise TranslationError(
            f"LLM returned {len(items)} blocks instead of {expected}; translation was not saved"
        )
    return [str(item) for item in items]


def _llm_translate(blocks: list[str], lang: str) -> list[str]:
    return _translate_masked_chunk(blocks, lang, None)


def _translate_masked_chunk(
    blocks: list[str],
    lang: str,
    aux_call: Optional[Callable[..., str]],
) -> list[str]:
    if not blocks:
        return []
    system_prompt = (
        "You are a precise technical translator for Savant Agent documentation. "
        "Translate each Markdown block into the requested target language. "
        "Keep Markdown structure, headings, lists, tables, links and placeholders like ⟦0⟧ unchanged. "
        "Never translate code, URLs or technical identifiers. "
        "Return ONLY JSON: {\"blocks\": [\"translated block 1\", ...]} in the same order."
    )
    user_prompt = json.dumps({"target_lang": lang, "blocks": blocks}, ensure_ascii=False)
    try:
        if aux_call is None:
            raw = call_aux_model(
                system_prompt, user_prompt, max_tokens=CHUNK_MAX_TOKENS, timeout=CHUNK_TIMEOUT_S
            )
        else:
            raw = aux_call(
                system_prompt, user_prompt, max_tokens=CHUNK_MAX_TOKENS, timeout=CHUNK_TIMEOUT_S
            )
    except TranslationError:
        raise
    except Exception as exc:
        from atlas.aux_route import describe_atlas_aux_route

        route = describe_atlas_aux_route("atlas_translator")
        raise TranslationError(f"LLM translation request failed ({route}): {exc}") from exc
    try:
        return _parse_translated_blocks(raw, len(blocks))
    except TranslationError:
        if len(blocks) <= 1:
            raise
        # A model occasionally merges two short paragraphs; split the chunk
        # and retry smaller pieces instead of failing the whole note.
        middle = len(blocks) // 2
        return _translate_masked_chunk(blocks[:middle], lang, aux_call) + _translate_masked_chunk(
            blocks[middle:], lang, aux_call
        )


def _chunk_masked(masked: list[str]) -> list[list[int]]:
    """Group block indexes into compact model requests (<=6 blocks, <=2500 chars)."""
    chunks: list[list[int]] = []
    current: list[int] = []
    current_chars = 0
    for index, block in enumerate(masked):
        size = len(block)
        if current and (
            len(current) >= CHUNK_MAX_BLOCKS or current_chars + size > CHUNK_MAX_CHARS
        ):
            chunks.append(current)
            current = []
            current_chars = 0
        current.append(index)
        current_chars += size
    if current:
        chunks.append(current)
    return chunks


def _translate_chunks(
    needed: list[str],
    lang: str,
    aux_call: Optional[Callable[..., str]],
    on_chunk: Optional[Callable[[list[tuple[str, str]]], None]] = None,
) -> dict[str, str]:
    """Translate unique blocks in bounded parallel chunks, reporting each finished chunk."""
    if not needed:
        return {}
    masked: list[str] = []
    token_sets: list[list[str]] = []
    for block in needed:
        masked_block, tokens = mask_inline(block)
        masked.append(masked_block)
        token_sets.append(tokens)
    chunks = _chunk_masked(masked)
    results: dict[str, str] = {}
    errors: list[Exception] = []
    workers = max(1, min(TRANSLATE_CONCURRENCY, len(chunks)))
    with concurrent.futures.ThreadPoolExecutor(
        max_workers=workers, thread_name_prefix="atlas-translate"
    ) as executor:
        futures = {
            executor.submit(
                contextvars.copy_context().run,
                _translate_masked_chunk,
                [masked[index] for index in chunk],
                lang,
                aux_call,
            ): chunk
            for chunk in chunks
        }
        for future in concurrent.futures.as_completed(futures):
            chunk = futures[future]
            try:
                translated = future.result()
            except Exception as exc:
                errors.append(exc)
                continue
            pairs = [
                (
                    _block_hash(needed[index]),
                    restore_inline(str(item), token_sets[index]),
                )
                for index, item in zip(chunk, translated)
            ]
            results.update(pairs)
            if on_chunk is not None:
                on_chunk(pairs)
    if errors:
        first = errors[0]
        if isinstance(first, TranslationError):
            raise first
        raise TranslationError(f"LLM translation request failed: {first}") from first
    return results


def _translate_needed(
    needed: list[str],
    lang: str,
    blocks: list[str],
    aux_call: Optional[Callable[..., str]],
) -> dict[str, str]:
    if not needed:
        return {}
    return _translate_chunks(needed, lang, aux_call)


def _trim_lru(conn: sqlite3.Connection, max_entries: int = MAX_ENTRIES) -> int:
    count = int(conn.execute("SELECT COUNT(*) FROM note_translations").fetchone()[0] or 0)
    if count <= max_entries:
        return 0
    excess = count - max_entries
    with conn:
        conn.execute(
            "DELETE FROM note_translations WHERE rowid IN "
            "(SELECT rowid FROM note_translations ORDER BY updated_at ASC LIMIT ?)",
            (excess,),
        )
    return excess


def _resolve_note(vault: AtlasVault, path: str) -> tuple[str, Path]:
    rel = str(path or "").strip().replace("\\", "/").lstrip("/")
    if not rel.endswith(".md") or ".trash" in Path(rel).parts:
        raise ValueError(f"not a Markdown note path: {path!r}")
    target = resolve_inside(vault.root, rel)
    if not target.is_file():
        raise FileNotFoundError(f"note not found: {rel}")
    return rel, target


def translate_note(
    vault: AtlasVault,
    path: str,
    lang: str,
    *,
    force: bool = False,
    aux_call: Optional[Callable[..., str]] = None,
    max_entries: int = MAX_ENTRIES,
    progress: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    language = str(lang or "").strip().lower()
    if language not in SUPPORTED_LANGS:
        raise ValueError("lang must be 'ru' or 'en'")
    rel, file_path = _resolve_note(vault, path)
    data = file_path.read_bytes()
    file_hash = _sha256(data)
    text = data.decode("utf-8", errors="replace")
    segments = split_segments(text)
    blocks = [value for kind, value in segments if kind == "block" and value.strip()]
    model_id = model_id_for_task()
    if progress is not None:
        progress.update({"done_chunks": 0, "total_chunks": 0, "partial_markdown": None})

    with _LOCK:
        conn = _connect(vault)
        try:
            row = conn.execute(
                "SELECT file_hash, model_id, blocks_json, updated_at FROM note_translations WHERE note_path = ? AND lang = ?",
                (rel, language),
            ).fetchone()
            old_map: dict[str, str] = {}
            if row is not None:
                old_map = {item["hash"]: item["translated"] for item in _parse_blocks(str(row["blocks_json"] or ""))}
            if row is not None and str(row["file_hash"]) == file_hash and not force:
                translations = old_map
                return {
                    "ok": True,
                    "path": rel,
                    "lang": language,
                    "translated": _reconstruct(segments, translations),
                    "cached": True,
                    "stale": False,
                    "delta_blocks": 0,
                    "chunks": 0,
                    "model_id": str(row["model_id"] or model_id),
                    "file_hash": file_hash,
                    "updated_at": row["updated_at"],
                }
            unique_needed: list[str] = []
            seen_hash: set[str] = set()
            for block in blocks:
                block_hash = _block_hash(block)
                if block_hash in seen_hash:
                    continue
                if force or block_hash not in old_map:
                    seen_hash.add(block_hash)
                    unique_needed.append(block)
            block_hashes = [_block_hash(block) for block in blocks]
            new_translations = {} if force else dict(old_map)

            def _store(conn: sqlite3.Connection, file_hash_value: str, updated_at_value: str) -> None:
                ordered = [
                    (block_hash, new_translations[block_hash])
                    for block_hash in block_hashes
                    if block_hash in new_translations
                ]
                stored: list[tuple[str, str]] = []
                stored_seen: set[str] = set()
                for block_hash, translated in ordered:
                    if block_hash in stored_seen:
                        continue
                    stored_seen.add(block_hash)
                    stored.append((block_hash, translated))
                with conn:
                    conn.execute(
                        "INSERT OR REPLACE INTO note_translations"
                        "(note_path, lang, file_hash, model_id, blocks_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                        (rel, language, file_hash_value, model_id, _blocks_json(stored), updated_at_value),
                    )

            chunk_count = 0
            if unique_needed:
                chunk_count = len(
                    _chunk_masked([mask_inline(block)[0] for block in unique_needed])
                )
                if progress is not None:
                    progress.update(
                        {
                            "done_chunks": 0,
                            "total_chunks": chunk_count,
                            "partial_markdown": _reconstruct(segments, new_translations),
                        }
                    )

                def _on_chunk(pairs: list[tuple[str, str]]) -> None:
                    # Persist every completed chunk immediately under a partial marker,
                    # so an interrupted/retried translation keeps all finished chunks.
                    new_translations.update(pairs)
                    _store(conn, f"{file_hash}:partial", utc_now_iso())
                    if progress is not None:
                        progress["done_chunks"] = int(progress.get("done_chunks") or 0) + 1
                        progress["total_chunks"] = chunk_count
                        progress["partial_markdown"] = _reconstruct(segments, new_translations)

                translated_map = _translate_chunks(
                    unique_needed, language, aux_call, on_chunk=_on_chunk
                )
                new_translations.update(translated_map)
            current_hashes = set(block_hashes)
            final_map = {h: new_translations[h] for h in current_hashes if h in new_translations}
            updated_at = utc_now_iso()
            _store(conn, file_hash, updated_at)
            _trim_lru(conn, max_entries)
            if progress is not None:
                progress.update(
                    {
                        "done_chunks": chunk_count,
                        "total_chunks": chunk_count,
                        "partial_markdown": _reconstruct(segments, final_map),
                    }
                )
            return {
                "ok": True,
                "path": rel,
                "lang": language,
                "translated": _reconstruct(segments, final_map),
                "cached": False,
                "stale": False,
                "delta_blocks": len(unique_needed),
                "chunks": chunk_count,
                "model_id": model_id,
                "file_hash": file_hash,
                "updated_at": updated_at,
            }
        finally:
            conn.close()


_JOBS: dict[str, dict[str, Any]] = {}
_JOBS_LOCK = threading.RLock()


def start_translation_job(
    vault: AtlasVault,
    path: str,
    lang: str,
    *,
    force: bool = False,
    max_entries: int = MAX_ENTRIES,
    profile: Optional[str] = None,
) -> dict[str, Any]:
    """Run a chunked translation in the background and expose live progress."""
    job_id = uuid.uuid4().hex
    progress: dict[str, Any] = {
        "done_chunks": 0,
        "total_chunks": 0,
        "partial_markdown": None,
    }
    job: dict[str, Any] = {
        "job_id": job_id,
        "status": "running",
        "path": str(path or ""),
        "lang": str(lang or ""),
        "force": bool(force),
        "created_at": utc_now_iso(),
        "updated_at": None,
        "error": None,
        "result": None,
        "progress": progress,
    }
    with _JOBS_LOCK:
        if len(_JOBS) >= 40:
            for stale in sorted(_JOBS, key=lambda key: str(_JOBS[key].get("created_at") or ""))[:12]:
                _JOBS.pop(stale, None)
        _JOBS[job_id] = job

    def _runner() -> None:
        try:
            result = translate_note(
                vault,
                path,
                lang,
                force=force,
                max_entries=max_entries,
                progress=progress,
            )
            with _JOBS_LOCK:
                job["result"] = result
                job["status"] = "done"
                job["updated_at"] = utc_now_iso()
        except Exception as exc:
            with _JOBS_LOCK:
                job["status"] = "error"
                job["error"] = str(exc)
                job["updated_at"] = utc_now_iso()

    def _runner_entry() -> None:
        try:
            from hermes_cli.web_server_profiles import _config_profile_scope

            with _config_profile_scope(profile):
                _runner()
        except Exception:
            _runner()

    threading.Thread(target=_runner_entry, name=f"atlas-translate-{job_id[:8]}", daemon=True).start()
    return get_translation_job(job_id)


def get_translation_job(job_id: str) -> dict[str, Any]:
    with _JOBS_LOCK:
        job = _JOBS.get(str(job_id or "").strip())
        if job is None:
            raise KeyError(f"translation job not found: {job_id}")
        progress = job.get("progress") or {}
        return {
            "ok": True,
            "job_id": job["job_id"],
            "status": str(job["status"]),
            "path": str(job.get("path") or ""),
            "lang": str(job.get("lang") or ""),
            "error": job.get("error"),
            "progress": {
                "done_chunks": int(progress.get("done_chunks") or 0),
                "total_chunks": int(progress.get("total_chunks") or 0),
                "partial_markdown": progress.get("partial_markdown"),
            },
            "result": job.get("result"),
        }


def get_cached_translation(vault: AtlasVault, path: str, lang: str) -> dict[str, Any]:
    language = str(lang or "").strip().lower()
    if language not in SUPPORTED_LANGS:
        raise ValueError("lang must be 'ru' or 'en'")
    rel, file_path = _resolve_note(vault, path)
    data = file_path.read_bytes()
    file_hash = _sha256(data)
    with _LOCK:
        conn = _open_existing(vault)
        if conn is None:
            return {"ok": True, "path": rel, "lang": language, "cached": False, "stale": False, "translated": "", "file_hash": file_hash}
        try:
            row = conn.execute(
                "SELECT file_hash, model_id, blocks_json, updated_at FROM note_translations WHERE note_path = ? AND lang = ?",
                (rel, language),
            ).fetchone()
        finally:
            conn.close()
    if row is None:
        return {"ok": True, "path": rel, "lang": language, "cached": False, "stale": False, "translated": "", "file_hash": file_hash}
    segments = split_segments(data.decode("utf-8", errors="replace"))
    old_map = {item["hash"]: item["translated"] for item in _parse_blocks(str(row["blocks_json"] or ""))}
    stale = str(row["file_hash"]) != file_hash
    return {
        "ok": True,
        "path": rel,
        "lang": language,
        "cached": True,
        "stale": stale,
        "translated": _reconstruct(segments, old_map),
        "model_id": str(row["model_id"] or ""),
        "file_hash": file_hash,
        "cache_file_hash": str(row["file_hash"]),
        "updated_at": row["updated_at"],
    }


def move_cached_note(vault: AtlasVault, old_path: str, new_path: str) -> int:
    conn = _open_existing(vault)
    if conn is None:
        return 0
    try:
        with conn:
            cur = conn.execute(
                "UPDATE OR REPLACE note_translations SET note_path = ? WHERE note_path = ?",
                (str(new_path), str(old_path)),
            )
            return int(cur.rowcount or 0)
    finally:
        conn.close()


def delete_cached_note(vault: AtlasVault, path: str) -> int:
    conn = _open_existing(vault)
    if conn is None:
        return 0
    try:
        with conn:
            cur = conn.execute("DELETE FROM note_translations WHERE note_path = ?", (str(path),))
            return int(cur.rowcount or 0)
    finally:
        conn.close()


def cleanup_orphans(vault: AtlasVault, max_entries: int = MAX_ENTRIES) -> dict[str, int]:
    conn = _open_existing(vault)
    if conn is None:
        return {"removed": 0, "trimmed": 0}
    try:
        rows = conn.execute("SELECT DISTINCT note_path FROM note_translations").fetchall()
        missing = [str(row["note_path"]) for row in rows if not (vault.root / str(row["note_path"])).is_file()]
        removed = 0
        with conn:
            for path in missing:
                cur = conn.execute("DELETE FROM note_translations WHERE note_path = ?", (path,))
                removed += int(cur.rowcount or 0)
        return {"removed": removed, "trimmed": _trim_lru(conn, max_entries)}
    finally:
        conn.close()
