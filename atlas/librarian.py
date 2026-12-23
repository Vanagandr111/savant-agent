"""Atlas Librarian — background LLM-Wiki compiler and graph linter.

Aux-model calls are routed through ``agent.auxiliary_client.call_llm`` with
``task="atlas_librarian"``.  The service never runs an LLM on every turn:
session-end/post-turn hooks only count and enqueue background jobs.  Graph and
memory-wiki patterns adapt hermes-memory-wiki (MIT, NousResearch); implementation
is native to Savant.

Invariants: deterministic secret-guard blocks writes; ``reviewed: true`` notes
are never overwritten or deleted by the Librarian; destructive operations go to
``.trash/`` only via explicit user actions.
"""

from __future__ import annotations

import contextlib
import difflib
import hashlib
import json
import logging
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

from atlas import service, session_overlay
from atlas import resolve as atlas_resolve
from atlas import secrets as secret_guard
from atlas.resolve import architecture_status, resolve_active_core, resolve_location
from atlas import translator
from atlas.vault import (
    AtlasVault,
    atomic_write_text,
    dump_frontmatter,
    parse_frontmatter,
    resolve_inside,
    slugify,
    utc_now_iso,
    validate_slug,
)

logger = logging.getLogger(__name__)

DEFAULT_LIBRARIAN_CONFIG: dict[str, Any] = {
    "enabled": True,
    "review_every_turns": 6,
    "ingest_min_user_turns": 3,
    "ingest_min_tool_calls": 2,
    "max_cards_per_ingest": 8,
    "llm_lint_budget": 8,
    "max_retries": 2,
    "retry_delay_seconds": 0.25,
    "aux_timeout_seconds": 120,
    "lint_after_idle_minutes": 60,
    "lint_min_interval_hours": 24,
    "oversized_notes": 60,
    "unused_auto_days": 7,
    "raw_max_bytes": 64000,
    # A session outside a project (desktop chats, home dir) still records its facts here instead of
    # refusing the ingest; "" turns the refusal back on and is logged as librarian_ingest_error.
    "core_fallback": "general",
}

GARBAGE_ROOT_NAMES = frozenset(
    {"temp", "tmp", "home", "node_modules", "windows", "users", "appdata", "local", "program files", ".git", ".venv", "venv"}
)
CARD_CATEGORIES = frozenset({"entities", "decisions", "gotchas", "concepts", "patterns", "identity"})
GLOBAL_CATEGORIES = frozenset({"patterns", "identity"})
_SYSTEM_FILES = {"INDEX.md", "LOG.md", "SCHEMA.md"}
_REPORT_NAME = ".lint_report.json"
_RAW_WATCH_NAME = ".raw_watch.json"
_STATE_NAME = ".librarian_state.json"


class LibrarianError(RuntimeError):
    """Librarian job failure (transient aux errors are retried by the runner)."""


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

def _config_value(config: Any, key: str, default: Any) -> Any:
    if isinstance(config, dict):
        value = config.get(key, default)
    else:
        value = default
    return default if value is None else value


def get_librarian_config(hermes_home: Optional[str | Path] = None) -> dict[str, Any]:
    """Merge ``atlas.librarian`` config with safe defaults (read-only)."""
    cfg = dict(DEFAULT_LIBRARIAN_CONFIG)
    try:
        from hermes_cli.config import load_config_readonly

        loaded = load_config_readonly()
        atlas_cfg = loaded.get("atlas", {}) if isinstance(loaded, dict) else {}
        librarian_cfg = atlas_cfg.get("librarian", {}) if isinstance(atlas_cfg, dict) else {}
        if isinstance(librarian_cfg, dict):
            for key in DEFAULT_LIBRARIAN_CONFIG:
                if key in librarian_cfg and librarian_cfg[key] is not None:
                    cfg[key] = librarian_cfg[key]
    except Exception as exc:
        logger.debug("librarian config read failed: %s", exc)
    return cfg


def _vault(hermes_home: Optional[str | Path] = None, vault: Optional[AtlasVault] = None) -> AtlasVault:
    instance = vault or AtlasVault(hermes_home=hermes_home)
    instance.init()
    return instance


def _home_path(hermes_home: Optional[str | Path] = None) -> Path:
    if hermes_home is not None:
        return Path(hermes_home).expanduser()
    from hermes_constants import get_hermes_home

    return Path(get_hermes_home())


# ---------------------------------------------------------------------------
# Core resolution / ensure_core
# ---------------------------------------------------------------------------

def ensure_core_for_project(
    root_path: str | Path,
    *,
    slug: Optional[str] = None,
    name: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[AtlasVault] = None,
) -> dict[str, Any]:
    """Create/register a sub-core only for a real project directory."""
    try:
        root = Path(root_path).expanduser().resolve()
    except (OSError, RuntimeError) as exc:
        return {"ok": False, "status": "ignored", "reason": f"invalid path: {exc}"}
    if not root.is_dir():
        return {"ok": False, "status": "ignored", "reason": "not a directory"}
    lower_name = root.name.lower()
    if (
        lower_name in GARBAGE_ROOT_NAMES
        or "node_modules" in {part.lower() for part in root.parts}
        or ".git" in {part.lower() for part in root.parts}
    ):
        return {"ok": False, "status": "ignored", "reason": "temporary or non-project directory"}
    if not atlas_resolve.is_real_project(root):
        return {"ok": False, "status": "ignored", "reason": "no project markers (.git/manifest)"}
    instance = _vault(hermes_home, vault)
    location = resolve_location(cwd=str(root), hermes_home=hermes_home) or {}
    raw_slug = slug or location.get("slug") or root.name
    try:
        core_slug = validate_slug(slugify(str(raw_slug)))
    except ValueError as exc:
        return {"ok": False, "status": "ignored", "reason": f"invalid core slug: {exc}"}
    existed = instance.core_exists(core_slug)
    display_name = str(name or location.get("name") or root.name or core_slug).strip() or core_slug
    project_id = str(location.get("project_id") or "")
    instance.ensure_core(
        core_slug,
        name=display_name,
        root=str(root),
        project_id=project_id,
        register=True,
    )
    stats = instance.index.core_stats().get(core_slug, {})
    instance.update_core_registry(
        core_slug,
        name=display_name,
        root=str(root),
        project_id=project_id,
        notes_count=int(stats.get("notes") or 0),
    )
    return {
        "ok": True,
        "status": "exists" if existed else "created",
        "slug": core_slug,
        "name": display_name,
        "root": str(root),
        "core_dir": str(instance.root / "cores" / core_slug),
        "project_id": project_id,
    }


def _core_fallback_target(
    hermes_home: Optional[str | Path], instance: AtlasVault, *, reason: str
) -> dict[str, Any]:
    """Where to ingest when the session resolved no project core.

    Without a configured fallback the ingest is refused with *reason* (logged by the caller);
    with one, the named core is ensured on demand and receives the cards, so a desktop chat in
    a non-project folder still records its facts.
    """
    fallback = str(get_librarian_config(hermes_home).get("core_fallback") or "").strip()
    if not fallback:
        return {"ok": False, "error": reason}
    try:
        slug = validate_slug(fallback)
    except ValueError as exc:
        return {"ok": False, "error": f"invalid atlas.librarian.core_fallback {fallback!r}: {exc}"}
    if slug != "_core" and not instance.core_exists(slug):
        instance.ensure_core(slug, name=slug.replace("-", " ").capitalize(), root="")
    return {"ok": True, "slug": slug, "root": "", "fallback": True}


def _resolve_ingest_core(
    *,
    core: Optional[str] = None,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[AtlasVault] = None,
) -> dict[str, Any]:
    instance = _vault(hermes_home, vault)
    if core:
        try:
            slug = validate_slug(str(core).strip())
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        if slug != "_core" and not instance.core_exists(slug):
            row = instance.registry_rows().get(slug)
            if row and row.get("root"):
                ensured = ensure_core_for_project(row["root"], slug=slug, hermes_home=hermes_home, vault=instance)
                if not ensured.get("ok"):
                    return {"ok": False, "error": f"core {slug} is not onboarded and cannot be ensured: {ensured.get('reason')}"}
            else:
                return {"ok": False, "error": f"core not found: {slug}"}
        return {"ok": True, "slug": slug, "root": str((instance.registry_rows().get(slug) or {}).get("root") or "")}
    active = resolve_active_core(
        session_id=session_id,
        hermes_home=hermes_home,
        vault=instance,
        cwd=cwd,
        git_repo_root=git_repo_root,
    )
    if active and active.get("slug"):
        slug = str(active["slug"])
        if not instance.core_exists(slug):
            root = str(active.get("root") or "")
            if root:
                ensured = ensure_core_for_project(root, slug=slug, name=active.get("name"), hermes_home=hermes_home, vault=instance)
                if ensured.get("ok"):
                    return {"ok": True, "slug": slug, "root": root, "ensured": True}
            reason = (
                f"active core {slug} is not onboarded yet; run /atlas scan"
                if root
                else "no project root resolved for the active session"
            )
            return {
                **_core_fallback_target(hermes_home, instance, reason=reason),
                "hint": active.get("hint") or "",
            }
        return {"ok": True, "slug": slug, "root": str(active.get("root") or "")}
    candidate = cwd or git_repo_root
    if candidate:
        ensured = ensure_core_for_project(candidate, hermes_home=hermes_home, vault=instance)
        if ensured.get("ok"):
            return {"ok": True, "slug": ensured["slug"], "root": ensured["root"], "ensured": True}
        return _core_fallback_target(
            hermes_home, instance,
            reason=str(ensured.get("reason") or "no project core resolved"))
    return _core_fallback_target(
        hermes_home, instance,
        reason="no Atlas core resolved; pass core or run inside a project session")


# ---------------------------------------------------------------------------
# Session + raw source reading (read-only)
# ---------------------------------------------------------------------------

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


def transcript_from_messages(messages: list[dict[str, Any]], max_chars: int = 12000) -> str:
    lines: list[str] = []
    used = 0
    for message in messages or []:
        if not isinstance(message, dict):
            continue
        role = str(message.get("role") or "user")
        if role in ("system", "developer"):
            continue
        text = _message_text(message)
        tool_calls = message.get("tool_calls")
        if isinstance(tool_calls, list) and tool_calls:
            names = []
            for item in tool_calls:
                if isinstance(item, dict):
                    fn = item.get("function") if isinstance(item.get("function"), dict) else {}
                    names.append(str(fn.get("name") or item.get("name") or "tool"))
            suffix = f" [tool_calls: {', '.join(names)}]"
        else:
            suffix = ""
        if not text and not suffix:
            continue
        line = f"{role}: {text[:2000]}{suffix}"
        if used + len(line) > max_chars:
            break
        lines.append(line)
        used += len(line) + 1
    return "\n".join(lines)


def _conversation_stats(messages: list[dict[str, Any]]) -> dict[str, int]:
    user_turns = 0
    tool_calls = 0
    for message in messages or []:
        if not isinstance(message, dict):
            continue
        role = message.get("role")
        if role == "user" and _message_text(message):
            user_turns += 1
        if isinstance(message.get("tool_calls"), list):
            tool_calls += len(message["tool_calls"])
        if role == "tool":
            tool_calls += 1
    return {"user_turns": user_turns, "tool_calls": tool_calls, "messages": len(messages or [])}


def is_substantive_conversation(messages: list[dict[str, Any]], config: Optional[dict[str, Any]] = None) -> bool:
    cfg = config or get_librarian_config()
    stats = _conversation_stats(messages)
    return (
        stats["user_turns"] >= int(cfg.get("ingest_min_user_turns") or 3)
        or stats["tool_calls"] >= int(cfg.get("ingest_min_tool_calls") or 2)
    )


def read_session_transcript(session_id: str, hermes_home: Optional[str | Path] = None) -> dict[str, Any]:
    db = session_overlay._open_db(hermes_home)
    if db is None:
        return {"ok": False, "error": "state.db is not available", "messages": [], "transcript": ""}
    try:
        messages = session_overlay._safe_messages(db, str(session_id or ""))
        return {
            "ok": True,
            "messages": messages,
            "transcript": transcript_from_messages(messages),
            "stats": _conversation_stats(messages),
        }
    finally:
        with contextlib.suppress(Exception):
            db.close()


def _raw_watch_path(instance: AtlasVault, slug: str) -> Path:
    return resolve_inside(instance.root, f"cores/{slug}/{_RAW_WATCH_NAME}")


def _read_raw_files(instance: AtlasVault, slug: str, max_bytes: int) -> list[dict[str, Any]]:
    raw_dir = resolve_inside(instance.root, f"cores/{slug}/raw")
    if not raw_dir.is_dir():
        return []
    files: list[dict[str, Any]] = []
    budget = int(max_bytes)
    for path in sorted(raw_dir.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        if path.name.startswith("."):
            continue
        rel = path.relative_to(instance.root).as_posix()
        try:
            data = path.read_bytes()
        except OSError:
            continue
        digest = hashlib.sha256(data).hexdigest()
        text = ""
        if budget > 0 and path.suffix.lower() in {".md", ".txt", ".json", ".jsonl", ".log", ".yaml", ".yml"}:
            take = data[: min(len(data), budget, 16000)]
            text = take.decode("utf-8", errors="replace")
            budget -= len(take)
        files.append(
            {
                "rel": rel,
                "path": path.as_posix(),
                "sha256": digest,
                "mtime": path.stat().st_mtime,
                "size": len(data),
                "text": text,
            }
        )
    return files


def scan_raw_sources(
    vault: AtlasVault,
    slug: str,
    *,
    config: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Hash ``cores/<slug>/raw/`` and return new/changed files vs the watch state."""
    cfg = config or {}
    files = _read_raw_files(vault, slug, int(cfg.get("raw_max_bytes") or 64000))
    watch_path = _raw_watch_path(vault, slug)
    previous: dict[str, str] = {}
    try:
        if watch_path.is_file():
            loaded = json.loads(watch_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                previous = {str(k): str(v) for k, v in loaded.items()}
    except (OSError, ValueError):
        previous = {}
    changed = [item for item in files if previous.get(item["rel"]) != item["sha256"]]
    return {"ok": True, "total": len(files), "changed": changed, "files": files}


def mark_raw_processed(
    vault: AtlasVault,
    slug: str,
    files: list[dict[str, Any]],
    managed: Optional[list[dict[str, Any]]] = None,
) -> None:
    watch_path = _raw_watch_path(vault, slug)
    current: dict[str, str] = {}
    all_files = managed if managed is not None else _read_raw_files(vault, slug, 0)
    for item in all_files:
        current[str(item["rel"])] = str(item["sha256"])
    for item in files:
        current[str(item["rel"])] = str(item["sha256"])
    watch_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(watch_path, json.dumps(current, ensure_ascii=False, indent=2, sort_keys=True) + "\n")


# ---------------------------------------------------------------------------
# Auxiliary LLM call
# ---------------------------------------------------------------------------

def aux_timeout() -> float:
    """The atlas aux budget (``atlas.librarian.aux_timeout_seconds``) for guide and delegate calls.

    One knob for every atlas side-LLM call: the guide and the background delegate used to
    hardcode 90s while ingest used the configured 120s, so the log's own hint to raise
    ``auxiliary.atlas_librarian.timeout`` never matched the call that failed.
    """
    try:
        return float(get_librarian_config().get("aux_timeout_seconds") or 120.0)
    except Exception:
        return 120.0


def call_aux_model(
    system_prompt: str,
    user_prompt: str,
    *,
    task: str = "atlas_librarian",
    max_tokens: int = 1800,
    timeout: float = 120.0,
) -> str:
    """Single aux-model completion (sync). Tests monkeypatch this function."""
    from agent.auxiliary_client import call_llm, extract_content_or_reasoning
    from atlas.aux_route import resolve_atlas_aux_route

    route = resolve_atlas_aux_route(task)
    call_kwargs: dict[str, Any] = {}
    if route.get("provider") and route["provider"] != "auto":
        call_kwargs["provider"] = route["provider"]
        if route.get("model"):
            call_kwargs["model"] = route["model"]
        if route.get("base_url"):
            call_kwargs["base_url"] = route["base_url"]
        if route.get("api_key"):
            call_kwargs["api_key"] = route["api_key"]
        if route.get("api_mode"):
            call_kwargs["api_mode"] = route["api_mode"]
    response = call_llm(
        task=task,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        temperature=0,
        max_tokens=max_tokens,
        timeout=timeout,
        **call_kwargs,
    )
    if hasattr(response, "choices"):
        try:
            content = response.choices[0].message.content
            if isinstance(content, list):
                content = " ".join(str(part.get("text") or "") for part in content if isinstance(part, dict))
            if content:
                return str(content)
        except Exception:
            pass
    try:
        return str(extract_content_or_reasoning(response) or "")
    except Exception:
        return ""


def _call_aux_model(system_prompt: str, user_prompt: str, **kwargs: Any) -> str:
    return call_aux_model(system_prompt, user_prompt, **kwargs)


def _extract_json(text: str) -> Any:
    raw = str(text or "").strip()
    if not raw:
        raise LibrarianError("empty aux-model response")
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
    try:
        return json.loads(raw)
    except ValueError:
        pass
    starts = [pos for pos in (raw.find("{"), raw.find("[")) if pos >= 0]
    if starts:
        start = min(starts)
        for end in range(len(raw), start, -1):
            try:
                return json.loads(raw[start:end])
            except ValueError:
                continue
    raise LibrarianError("aux-model response is not valid JSON")


def _parse_aux_json(response: Any) -> Any:
    if isinstance(response, (dict, list)):
        return response
    return _extract_json(str(response or ""))


_INGEST_SYSTEM_PROMPT = """You are the Atlas Librarian for Savant.
Extract ONLY crystallized, reusable knowledge from the session/raw text.
Do NOT retell the conversation or log chit-chat.
Return strict JSON: {"cards":[{"category":"entities|decisions|gotchas|concepts|patterns",
"slug":"lower-slug","title":"Short title","body":"Markdown knowledge, concise",
"tags":["tag"],"links":["core/wiki/category/slug"],"supersedes":"optional old path/title"}]}.
Categories: entities (components/services/people), decisions (choices + rationale),
gotchas (pitfalls), concepts (definitions/how-it-works), patterns (cross-project reusable
practice; routed to _core/patterns). Create at most %(max_cards)s cards. Use English or
Russian matching the source; slug only [a-z0-9_-]. Never include secrets or credentials.
If nothing worth preserving, return {"cards":[]}."""


def _extract_cards(
    transcript: str,
    *,
    core: str,
    config: dict[str, Any],
    aux_call: Optional[Callable[..., str]] = None,
) -> list[dict[str, Any]]:
    max_cards = max(1, min(int(config.get("max_cards_per_ingest") or 8), 20))
    caller = aux_call or _call_aux_model
    system_prompt = _INGEST_SYSTEM_PROMPT % {"max_cards": max_cards}
    user_prompt = f"Target core: {core}\nSource transcript/raw:\n{transcript[:12000]}"
    attempts = max(1, int(config.get("max_retries") or 2) + 1)
    last_error: Optional[Exception] = None
    payload: Any = None
    for attempt in range(attempts):
        try:
            response = caller(system_prompt, user_prompt, max_tokens=2200, timeout=float(config.get("aux_timeout_seconds") or 120))
            payload = _parse_aux_json(response)
            break
        except Exception as exc:  # transient aux error -> retry
            last_error = exc
            if attempt + 1 < attempts:
                time.sleep(float(config.get("retry_delay_seconds") or 0.25))
    if payload is None:
        raise LibrarianError(f"aux-model ingest failed: {last_error}")
    cards_raw = payload.get("cards") if isinstance(payload, dict) else payload
    if not isinstance(cards_raw, list):
        raise LibrarianError("aux-model JSON did not contain a cards array")
    cards: list[dict[str, Any]] = []
    for item in cards_raw[:max_cards]:
        if not isinstance(item, dict):
            continue
        category_raw = str(item.get("category") or "").strip().lower()
        aliases = {
            "entity": "entities",
            "decision": "decisions",
            "gotcha": "gotchas",
            "concept": "concepts",
            "pattern": "patterns",
            "identities": "identity",
        }
        category = aliases.get(category_raw, category_raw)
        if category not in CARD_CATEGORIES:
            continue
        title = str(item.get("title") or "").strip()
        body = str(item.get("body") or "").strip()
        if not title or not body:
            continue
        slug_raw = str(item.get("slug") or slugify(title))
        try:
            slug = validate_slug(slugify(slug_raw))
        except ValueError:
            slug = slugify(title)
        tags = [str(tag).strip() for tag in item.get("tags", []) if str(tag).strip()] if isinstance(item.get("tags"), list) else []
        links = [str(link).strip() for link in item.get("links", []) if str(link).strip()] if isinstance(item.get("links"), list) else []
        card: dict[str, Any] = {
            "category": category,
            "slug": slug,
            "title": title,
            "body": body,
            "tags": tags,
            "links": links,
        }
        if item.get("supersedes"):
            card["supersedes"] = item["supersedes"]
        cards.append(card)
    return cards


# ---------------------------------------------------------------------------
# Ingest
# ---------------------------------------------------------------------------

def _rel_parts(rel: str) -> tuple[str, str, str]:
    rel = rel.strip("/")
    parts = rel.split("/")
    if parts[0] == "cores" and len(parts) >= 5 and parts[2] == "wiki":
        return parts[1], parts[3], Path(parts[-1]).stem
    if parts[0] == "_core" and len(parts) >= 3:
        return "_core", parts[1], Path(parts[-1]).stem
    return "_core", "concepts", Path(rel).stem


def _mark_superseded(instance: AtlasVault, old_rel: str, new_rel: str) -> dict[str, Any]:
    """Mark an unreviewed old note superseded and link it to the new note."""
    try:
        path = resolve_inside(instance.root, old_rel)
    except ValueError:
        return {"path": old_rel, "status": "invalid_path"}
    if not path.is_file():
        return {"path": old_rel, "status": "missing"}
    meta, body = parse_frontmatter(path.read_text(encoding="utf-8", errors="replace"))
    reviewed = meta.get("reviewed")
    if reviewed is True or str(reviewed).lower() in ("true", "1", "yes"):
        return {"path": old_rel, "status": "reviewed_protected"}
    meta["status"] = "superseded"
    meta["updated"] = utc_now_iso()
    old_core, _category, _slug = _rel_parts(old_rel)
    new_stem = Path(new_rel).stem
    if new_stem and f"[[{new_rel}" not in body and f"[[{new_stem}" not in body:
        body = body.rstrip() + f"\n\n## Superseded by\n\n- [[{new_rel}]]\n"
    content = dump_frontmatter(meta) + body.rstrip() + "\n"
    instance.write_note(old_rel, content, log_action="superseded", log_detail=f"{old_rel} -> {new_rel}", actor="librarian")
    if old_core != "_core":
        instance.refresh_core_index(old_core)
    return {"path": old_rel, "status": "superseded", "superseded_by": new_rel}


def run_ingest(
    *,
    core: Optional[str] = None,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
    messages: Optional[list[dict[str, Any]]] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[AtlasVault] = None,
    source: str = "manual",
    use_raw: bool = True,
    respect_threshold: bool = False,
    aux_call: Optional[Callable[..., str]] = None,
) -> dict[str, Any]:
    """Compile knowledge from a session and/or changed raw files into Atlas cards."""
    instance = _vault(hermes_home, vault)
    config = get_librarian_config(hermes_home)
    target = _resolve_ingest_core(
        core=core,
        session_id=session_id,
        cwd=cwd,
        git_repo_root=git_repo_root,
        hermes_home=hermes_home,
        vault=instance,
    )
    if not target.get("ok"):
        error = str(target.get("error") or "no core")
        with contextlib.suppress(Exception):
            instance.append_log(
                "librarian_ingest_error",
                detail=f"source={source} core_unresolved error={error}",
                core=None,
                actor="librarian",
            )
        return {"ok": False, "status": "error", "error": error, "hint": target.get("hint") or ""}
    slug = target["slug"]
    commit = ""
    self_heal: dict[str, Any] = {}
    if slug != "_core":
        try:
            from atlas import onboard

            self_heal = onboard.self_heal_project(slug, hermes_home=hermes_home, vault=instance)
        except Exception as exc:
            self_heal = {"ok": False, "error": str(exc)}
    try:
        root_for_commit = target.get("root") or (instance.registry_rows().get(slug) or {}).get("root") or ""
        if root_for_commit and Path(root_for_commit).is_dir():
            commit = str(atlas_resolve._git_head(Path(root_for_commit)) or "")
    except Exception:
        commit = ""
    transcript_parts: list[str] = []
    stats = {"user_turns": 0, "tool_calls": 0, "messages": 0}
    if messages:
        stats = _conversation_stats(messages)
        text = transcript_from_messages(messages)
        if text:
            transcript_parts.append(text)
    elif session_id:
        loaded = read_session_transcript(session_id, hermes_home)
        if loaded.get("ok"):
            stats = loaded.get("stats") or stats
            if loaded.get("transcript"):
                transcript_parts.append(str(loaded["transcript"]))
    if respect_threshold and not (
        stats["user_turns"] >= int(config.get("ingest_min_user_turns") or 3)
        or stats["tool_calls"] >= int(config.get("ingest_min_tool_calls") or 2)
    ) and not transcript_parts:
        with contextlib.suppress(Exception):
            instance.append_log(
                "librarian_ingest",
                detail=f"source={source} core={slug} status=noop reason=too_short",
                core=None if slug == "_core" else slug,
                actor="librarian",
            )
        return {"ok": True, "status": "noop", "reason": "too_short", "core": slug, "created": 0, "updated": 0, "skipped": 0}
    raw_changed: list[dict[str, Any]] = []
    raw_managed: list[dict[str, Any]] = []
    if use_raw and slug != "_core":
        raw_info = scan_raw_sources(instance, slug, config=config)
        raw_changed = raw_info.get("changed") or []
        raw_managed = raw_info.get("files") or []
        for item in raw_changed:
            if item.get("text"):
                transcript_parts.append(f"\n--- raw:{item['rel']} ---\n{item['text']}")
    transcript = "\n".join(part for part in transcript_parts if part).strip()
    if not transcript:
        result = {
            "ok": True,
            "status": "noop",
            "reason": "no_content",
            "core": slug,
            "created": 0,
            "updated": 0,
            "skipped": 0,
            "blocked": 0,
        }
        with contextlib.suppress(Exception):
            instance.append_log(
                "librarian_ingest",
                detail=f"source={source} core={slug} status=noop reason=no_content",
                core=None if slug == "_core" else slug,
                actor="librarian",
            )
        return result
    if respect_threshold and not (
        stats["user_turns"] >= int(config.get("ingest_min_user_turns") or 3)
        or stats["tool_calls"] >= int(config.get("ingest_min_tool_calls") or 2)
        or raw_changed
    ):
        with contextlib.suppress(Exception):
            instance.append_log(
                "librarian_ingest",
                detail=f"source={source} core={slug} status=noop reason=too_short",
                core=None if slug == "_core" else slug,
                actor="librarian",
            )
        return {"ok": True, "status": "noop", "reason": "too_short", "core": slug, "created": 0, "updated": 0, "skipped": 0}
    try:
        cards = _extract_cards(transcript, core=slug, config=config, aux_call=aux_call)
    except LibrarianError as exc:
        with contextlib.suppress(Exception):
            instance.append_log(
                "librarian_ingest_error",
                detail=f"source={source} core={slug} error={str(exc)[:300]}",
                core=None if slug == "_core" else slug,
                actor="librarian",
            )
        return {"ok": False, "status": "error", "error": str(exc), "core": slug}

    created = updated = skipped = blocked = 0
    processed: list[dict[str, Any]] = []
    for card in cards:
        title = card["title"]
        body = card["body"]
        protected = secret_guard.guard_secrets(f"{title}\n{body}")
        if not protected["ok"]:
            blocked += 1
            instance.append_log(
                "secret_blocked",
                detail=(
                    f"surface=librarian_ingest core={slug} kinds={','.join(protected.get('kinds') or [])} "
                    f"title={title[:120]}"
                ),
                core=None,
                actor="librarian",
            )
            processed.append({"title": title, "status": "secret_blocked", "kinds": protected.get("kinds") or []})
            continue
        category = str(card["category"])
        target_core = "_core" if category in GLOBAL_CATEGORIES else slug
        if target_core == slug and category in GLOBAL_CATEGORIES:
            target_core = "_core"
        card_slug = str(card["slug"])
        rel = service._note_rel(target_core, category, card_slug)
        existing_rel: Optional[str] = None
        existing_meta: dict[str, Any] = {}
        existing_body = ""
        try:
            target_path = resolve_inside(instance.root, rel)
        except ValueError:
            processed.append({"title": title, "status": "invalid_path"})
            skipped += 1
            continue
        if target_path.is_file():
            existing_rel = rel
            existing_meta, existing_body = parse_frontmatter(target_path.read_text(encoding="utf-8", errors="replace"))
        else:
            similar = service._similar_existing(
                instance,
                core=target_core,
                slug=card_slug,
                query=f"{title} {body[:500]}",
                exclude_path=rel,
                limit=4,
            )
            same_core = [
                item
                for item in similar
                if item.get("core") == target_core
                and "/wiki/" in str(item.get("path") or "")
                and f"/wiki/{category}/" in str(item.get("path") or "")
            ]
            if same_core:
                candidate_rel = str(same_core[0].get("path") or "")
                try:
                    candidate_path = resolve_inside(instance.root, candidate_rel)
                except ValueError:
                    candidate_path = None
                if candidate_path is not None and candidate_path.is_file():
                    existing_rel = candidate_rel
                    existing_meta, existing_body = parse_frontmatter(candidate_path.read_text(encoding="utf-8", errors="replace"))
        if existing_rel:
            if existing_meta.get("reviewed") is True or str(existing_meta.get("reviewed")).lower() in ("true", "1", "yes"):
                skipped += 1
                processed.append({"title": title, "path": existing_rel, "status": "reviewed_protected"})
                continue
            upd_core, upd_category, upd_slug = _rel_parts(existing_rel)
            existing_title = str(existing_meta.get("title") or title)
            merged_body = existing_body.rstrip()
            if body.strip() and body.strip() not in merged_body:
                merged_body = (merged_body + "\n\n## Update\n\n" + body.strip()).strip()
            old_tags = existing_meta.get("tags") if isinstance(existing_meta.get("tags"), list) else []
            old_links = existing_meta.get("links") if isinstance(existing_meta.get("links"), list) else []
            tags = sorted({str(t) for t in [*old_tags, *card["tags"]] if str(t).strip()})
            links = sorted({str(t) for t in [*old_links, *card["links"]] if str(t).strip()})
            result = service.atlas_upsert_note(
                core=upd_core,
                category=upd_category,
                slug=upd_slug,
                title=existing_title,
                body=merged_body,
                tags=tags,
                links=links,
                source_session=session_id or "",
                reviewed=False,
                force=False,
                commit=commit,
                status=str(existing_meta.get("status") or ""),
                hermes_home=hermes_home,
                vault=instance,
            )
            if not result.get("ok"):
                if result.get("status") == "reviewed_protected":
                    skipped += 1
                elif result.get("status") == "secret_blocked":
                    blocked += 1
                else:
                    skipped += 1
                processed.append({"title": title, "path": existing_rel, "status": result.get("status") or "skipped"})
                continue
            updated += 1
            processed.append({"title": existing_title, "path": result.get("path"), "status": "updated", "kind": "update"})
        else:
            result = service.atlas_upsert_note(
                core=target_core,
                category=category,
                slug=card_slug,
                title=title,
                body=body,
                tags=card["tags"],
                links=card["links"],
                source_session=session_id or "",
                reviewed=False,
                force=False,
                commit=commit,
                hermes_home=hermes_home,
                vault=instance,
            )
            if not result.get("ok"):
                if result.get("status") == "secret_blocked":
                    blocked += 1
                elif result.get("status") == "reviewed_protected":
                    skipped += 1
                else:
                    skipped += 1
                processed.append({"title": title, "path": rel, "status": result.get("status") or "skipped"})
                continue
            created += 1
            processed.append({"title": title, "path": result.get("path"), "status": "created", "kind": "create"})
            new_rel = str(result.get("path") or rel)
            supersedes = card.get("supersedes")
            if supersedes:
                old_items = [supersedes] if isinstance(supersedes, str) else list(supersedes) if isinstance(supersedes, list) else []
                for old in old_items:
                    old_rel = str(old).strip()
                    if not old_rel:
                        continue
                    if not old_rel.endswith(".md"):
                        matches = sorted(instance.root.glob(f"cores/{target_core}/wiki/*/{old_rel}.md")) + sorted(
                            instance.root.glob(f"cores/{target_core}/wiki/*/{slugify(old_rel)}.md")
                        )
                        if matches:
                            old_rel = matches[0].relative_to(instance.root).as_posix()
                    outcome = _mark_superseded(instance, old_rel, new_rel)
                    if outcome.get("status") == "superseded":
                        processed.append({"path": old_rel, "status": "superseded", "superseded_by": new_rel})
    if raw_changed:
        with contextlib.suppress(Exception):
            mark_raw_processed(instance, slug, raw_changed, raw_managed)
    total = created + updated
    instance.append_log(
        "librarian_ingest",
        detail=(
            f"source={source} core={slug} session={session_id or '-'} candidates={len(cards)} "
            f"created={created} updated={updated} skipped={skipped} blocked={blocked}"
        ),
        core=None if slug == "_core" else slug,
        actor="librarian",
    )
    return {
        "ok": True,
        "status": "done",
        "core": slug,
        "session_id": session_id or "",
        "source": source,
        "candidates": len(cards),
        "created": created,
        "updated": updated,
        "skipped": skipped,
        "blocked": blocked,
        "total_written": total,
        "raw_files": len(raw_changed),
        "cards": processed,
        "self_heal": self_heal,
    }


def run_file_back(
    title: str,
    content: str,
    *,
    core: Optional[str] = None,
    category: str = "concepts",
    links: Any = None,
    tags: Any = None,
    source_session: Optional[str] = None,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[AtlasVault] = None,
) -> dict[str, Any]:
    """File-back job entry: resolve target core and delegate to service.file_back."""
    instance = _vault(hermes_home, vault)
    target_core = core
    if not target_core:
        target = _resolve_ingest_core(
            session_id=source_session or session_id,
            cwd=cwd,
            hermes_home=hermes_home,
            vault=instance,
        )
        if not target.get("ok"):
            return {"ok": False, "error": target.get("error") or "no core resolved"}
        target_core = str(target["slug"])
    result = service.atlas_file_back(
        title=title,
        content=content,
        core=target_core,
        category=category,
        links=links,
        tags=tags,
        source_session=source_session or session_id,
        hermes_home=hermes_home,
        vault=instance,
    )
    if result.get("ok"):
        result["status"] = result.get("status") or "created"
    return result


# ---------------------------------------------------------------------------
# Lint
# ---------------------------------------------------------------------------

def _core_report_path(instance: AtlasVault, slug: str) -> str:
    return f"{slug}/{_REPORT_NAME}" if slug == "_core" else f"cores/{slug}/{_REPORT_NAME}"


def _mentioned_in_index(index_text: str, rel: str, title: str) -> bool:
    lowered = index_text.lower()
    if rel.lower() in lowered:
        return True
    rel_in_core = rel.split("/wiki/", 1)[1] if "/wiki/" in rel else rel.split("/", 2)[-1]
    if rel_in_core.lower() in lowered:
        return True
    stem = Path(rel).stem.lower()
    return bool(stem and re.search(rf"(?<![a-z0-9_-]){re.escape(stem)}(?![a-z0-9_-])", lowered))


def _lint_llm_contradictions(
    notes: list[dict[str, Any]],
    *,
    core: str,
    config: dict[str, Any],
    aux_call: Optional[Callable[..., str]] = None,
) -> tuple[list[dict[str, Any]], Optional[str]]:
    budget = max(1, min(int(config.get("llm_lint_budget") or 8), 30))
    selected = notes[:budget]
    if len(notes) < 2:
        return [], None
    caller = aux_call or _call_aux_model
    listing = "\n".join(
        f"- {item['path']}: {item.get('title') or Path(item['path']).stem}" for item in selected
    )
    excerpts = []
    for item in selected:
        snippet = " ".join(str(item.get("snippet") or "").split())[:240]
        excerpts.append(f"{item['path']} :: {item.get('title') or ''} :: {snippet}")
    system_prompt = (
        "You review Atlas wiki cards for contradictions and cross-language duplicates. "
        "Return strict JSON {\"conflicts\":[{\"a\":\"path\",\"b\":\"path\",\"reason\":\"short\"}]} "
        "using only the supplied paths; empty list when none."
    )
    user_prompt = f"Core: {core}\nPaths:\n{listing}\n\nCards:\n" + "\n".join(excerpts)
    try:
        response = caller(system_prompt, user_prompt, max_tokens=1200, timeout=float(config.get("aux_timeout_seconds") or 120))
        payload = _parse_aux_json(response)
    except Exception as exc:
        return [], str(exc)
    raw = payload.get("conflicts") if isinstance(payload, dict) else []
    conflicts: list[dict[str, Any]] = []
    valid_paths = {item["path"] for item in notes}
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        a = str(item.get("a") or "")
        b = str(item.get("b") or "")
        if a in valid_paths and b in valid_paths and a != b:
            conflicts.append({"a": a, "b": b, "reason": str(item.get("reason") or "")[:400]})
    return conflicts, None


def run_lint(
    *,
    core: Optional[str] = None,
    all_cores: bool = False,
    fix_index: bool = False,
    use_llm: bool = False,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[AtlasVault] = None,
    aux_call: Optional[Callable[..., str]] = None,
) -> dict[str, Any]:
    """Deterministic (+ optional aux) graph review saved as .lint_report.json."""
    instance = _vault(hermes_home, vault)
    instance.index.ensure_current()
    config = get_librarian_config(hermes_home)
    generated = utc_now_iso()
    stats = instance.index.core_stats()
    registry = instance.registry_rows()
    known = set(registry) | set(stats)
    if (instance.root / "cores").is_dir():
        known.update(
            path.name for path in (instance.root / "cores").iterdir() if path.is_dir() and (path / "INDEX.md").is_file()
        )
    if core and not all_cores:
        try:
            targets = [validate_slug(str(core).strip())]
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
    elif all_cores:
        targets = sorted({"_core", *known})
    else:
        active = resolve_active_core(session_id=None, hermes_home=hermes_home, vault=instance)
        active_slug = active.get("slug") if active else None
        targets = [active_slug] if active_slug and active_slug in known else sorted({"_core", *known})
    all_meta = instance.index.all_note_meta(include_system=False)
    all_links = instance.index.all_links()
    reports: dict[str, dict[str, Any]] = {}
    for slug in targets:
        notes = [
            item
            for item in all_meta
            if (item.get("core") == slug)
            and Path(str(item.get("path"))).name not in _SYSTEM_FILES
            and not str(item.get("path", "")).endswith("/INDEX.md")
        ]
        note_paths = {item["path"] for item in notes}
        issues: list[dict[str, Any]] = []
        seen_issue: set[tuple[str, str, str]] = set()

        def add(kind: str, path: str, **extra: Any) -> None:
            key = (kind, path, str(extra.get("other") or ""))
            if key in seen_issue:
                return
            seen_issue.add(key)
            issue: dict[str, Any] = {"type": kind, "path": path}
            issue.update(extra)
            issues.append(issue)

        # 1. Broken wikilinks
        for link in all_links:
            src = str(link.get("src_path") or "")
            if src not in note_paths:
                continue
            if link.get("unresolved"):
                add("broken_link", src, target=str(link.get("dst_raw") or ""), message="unresolved wikilink")
        # 2. Orphans
        index_rel = f"{slug}/INDEX.md" if slug == "_core" else f"cores/{slug}/INDEX.md"
        index_path = resolve_inside(instance.root, index_rel)
        index_text = index_path.read_text(encoding="utf-8", errors="replace") if index_path.is_file() else ""
        for note in notes:
            rel = note["path"]
            incoming = instance.index.incoming_links(rel)
            outgoing = instance.index.outgoing_links(rel)
            if not incoming and not outgoing and not _mentioned_in_index(index_text, rel, str(note.get("title") or "")):
                add("orphan", rel, title=note.get("title") or "")
        # 3. INDEX.md desync
        missing_from_index = [note["path"] for note in notes if not _mentioned_in_index(index_text, note["path"], str(note.get("title") or ""))]
        for rel in missing_from_index:
            add("index_desync", rel, reason="note missing from INDEX.md")
        missing_files: list[str] = []
        core_dir = instance.root / "_core" if slug == "_core" else instance.root / "cores" / slug
        for candidate in re.findall(r"([A-Za-z0-9_./-]+\.md)", index_text):
            if candidate in {"INDEX.md", "LOG.md", "SCHEMA.md"} or candidate.startswith("cores/") or candidate.startswith("_core/"):
                continue
            if candidate.endswith(_REPORT_NAME):
                continue
            if not (core_dir / candidate).is_file():
                missing_files.append(candidate)
        for candidate in missing_files:
            add("index_desync", f"{slug}/{candidate}" if slug == "_core" else f"cores/{slug}/{candidate}", reason="INDEX.md entry has no file")
        fixed_index = False
        if fix_index and slug != "_core" and instance.core_exists(slug):
            instance.refresh_core_index(slug)
            fixed_index = True
            issue_fix = {"type": "index_fix", "path": index_rel, "message": "INDEX.md regenerated"}
            issues.append(issue_fix)
        # 4. Duplicates (normalized title + same slug across categories + fuzzy)
        by_title: dict[str, list[dict[str, Any]]] = {}
        for note in notes:
            norm = re.sub(r"[^a-z0-9а-яё]+", "", str(note.get("title") or Path(note["path"]).stem).lower())
            if norm:
                by_title.setdefault(norm, []).append(note)
        for group in by_title.values():
            if len(group) > 1:
                paths = sorted(item["path"] for item in group)
                for rel in paths:
                    add("duplicate", rel, other=paths[0] if rel != paths[0] else paths[1], paths=paths, title=group[0].get("title") or "")
        by_slug: dict[str, list[dict[str, Any]]] = {}
        for note in notes:
            by_slug.setdefault(Path(note["path"]).stem, []).append(note)
        for stem_slug, group in by_slug.items():
            if len(group) > 1:
                paths = sorted(item["path"] for item in group)
                for rel in paths:
                    add("duplicate", rel, other=paths[0] if rel != paths[0] else paths[1], paths=paths, title=stem_slug, reason="same slug")
        titles = [(note["path"], str(note.get("title") or Path(note["path"]).stem)) for note in notes]
        for i in range(len(titles)):
            for j in range(i + 1, len(titles)):
                path_a, title_a = titles[i]
                path_b, title_b = titles[j]
                ratio = difflib.SequenceMatcher(None, title_a.lower(), title_b.lower()).ratio()
                if ratio >= 0.86 and title_a.lower().strip() != title_b.lower().strip():
                    add("duplicate", path_a, other=path_b, paths=[path_a, path_b], ratio=round(ratio, 3), title=title_b)
        # 5. Stale ARCHITECTURE.md
        row = registry.get(slug, {})
        root = row.get("root") or ""
        if root:
            status = architecture_status(root, instance, slug)
            if status == "stale":
                add("architecture_stale", root, core=slug, status=status, message="ARCHITECTURE.md is stale vs scan cache")
            elif status == "missing":
                add("architecture_missing", root, core=slug, status=status, message="ARCHITECTURE.md or scan cache missing")
        # 6. Oversized core
        oversize_limit = int(config.get("oversized_notes") or 60)
        if len(notes) > oversize_limit:
            add("core_oversized", f"cores/{slug}/INDEX.md", core=slug, count=len(notes), limit=oversize_limit)
        # 7. Long-unused auto cards (candidates for consolidation)
        unused_days = max(0, int(config.get("unused_auto_days") or 7))
        now_ts = time.time()
        for note in notes:
            if not note.get("auto_generated") or note.get("reviewed"):
                continue
            if int(note.get("access_count") or 0) > 0:
                continue
            mtime_val = float(note.get("mtime") or 0.0)
            age_days = (now_ts - mtime_val) / 86400.0 if mtime_val > 0 else 0.0
            if age_days >= unused_days:
                add(
                    "unused_auto_card",
                    note["path"],
                    title=note.get("title") or "",
                    age_days=round(age_days, 1),
                    message="auto-generated card has no recorded reads",
                )
        # Optional LLM layer
        llm_error: Optional[str] = None
        if use_llm:
            llm_notes = []
            for note in notes[: max(1, min(int(config.get("llm_lint_budget") or 8), 30))]:
                try:
                    _fm, body = parse_frontmatter((instance.root / note["path"]).read_text(encoding="utf-8", errors="replace"))
                    llm_notes.append({**note, "snippet": " ".join(body.split())[:240]})
                except OSError:
                    continue
            conflicts, llm_error = _lint_llm_contradictions(llm_notes, core=slug, config=config, aux_call=aux_call)
            for item in conflicts:
                add("contradiction", item["a"], other=item["b"], reason=item.get("reason") or "", message="possible contradiction")
        counts: dict[str, int] = {}
        for issue in issues:
            counts[issue["type"]] = counts.get(issue["type"], 0) + 1
        report = {
            "core": slug,
            "generated_at": generated,
            "issues": issues,
            "counts": counts,
            "total_issues": len(issues),
            "fixed_index": fixed_index,
            "llm_used": bool(use_llm),
            "llm_error": llm_error,
        }
        report_rel = _core_report_path(instance, slug)
        report_path = resolve_inside(instance.root, report_rel)
        report_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(report_path, json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        report["report_path"] = report_rel
        reports[slug] = report
        with contextlib.suppress(Exception):
            instance.append_log(
                "librarian_lint",
                detail=(
                    f"core={slug} issues={len(issues)} broken={counts.get('broken_link', 0)} "
                    f"orphans={counts.get('orphan', 0)} desync={counts.get('index_desync', 0)} "
                    f"duplicates={counts.get('duplicate', 0)} architecture={counts.get('architecture_stale', 0) + counts.get('architecture_missing', 0)} "
                    f"fix_index={fixed_index} llm={bool(use_llm)}"
                ),
                core=None if slug == "_core" else slug,
                actor="librarian",
            )
    flat_issues: list[dict[str, Any]] = []
    for slug in targets:
        for issue in reports[slug]["issues"]:
            flat_issues.append({"core": slug, **issue})
    total_issues = sum(item["total_issues"] for item in reports.values())
    try:
        translator.cleanup_orphans(instance)
    except Exception:
        pass
    aggregate = {
        "ok": True,
        "schema": "atlas.lint.v1",
        "generated_at": generated,
        "scope": "all" if (all_cores or len(targets) > 1) else targets[0] if targets else "none",
        "cores": reports,
        "issues": flat_issues,
        "total_issues": total_issues,
        "fixed_index": any(item["fixed_index"] for item in reports.values()),
        "llm_used": bool(use_llm),
    }
    if all_cores or len(targets) > 1:
        aggregate_rel = f"_core/{_REPORT_NAME}"
        aggregate_path = resolve_inside(instance.root, aggregate_rel)
        aggregate_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(aggregate_path, json.dumps(aggregate, ensure_ascii=False, indent=2) + "\n")
        aggregate["report_path"] = aggregate_rel
    else:
        single = reports[targets[0]]
        aggregate["core"] = targets[0]
        aggregate["report_path"] = single.get("report_path")
    return aggregate


def last_lint_report(
    hermes_home: Optional[str | Path] = None,
    vault: Optional[AtlasVault] = None,
) -> Optional[dict[str, Any]]:
    """Return the newest ``.lint_report.json`` (read-only)."""
    try:
        instance = _vault(hermes_home, vault)
    except Exception:
        return None
    candidates: list[Path] = []
    core_report = instance.root / "_core" / _REPORT_NAME
    if core_report.is_file():
        candidates.append(core_report)
    cores_dir = instance.root / "cores"
    if cores_dir.is_dir():
        candidates.extend(cores_dir.glob(f"*/{_REPORT_NAME}"))
    best: Optional[Path] = None
    best_mtime = -1.0
    for path in candidates:
        try:
            mtime = path.stat().st_mtime
        except OSError:
            continue
        if mtime > best_mtime:
            best_mtime = mtime
            best = path
    if best is None:
        return None
    try:
        data = json.loads(best.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if isinstance(data, dict):
        data.setdefault("report_path", best.relative_to(instance.root).as_posix())
        return data
    return None


# ---------------------------------------------------------------------------
# Runner (background queue with dedupe/retries)
# ---------------------------------------------------------------------------

class LibrarianRunner:
    """Threaded job queue for ingest/fileback/lint with per-core dedupe."""

    def __init__(self, hermes_home: Optional[str | Path] = None) -> None:
        self.hermes_home = str(_home_path(hermes_home))
        self._lock = threading.RLock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._running: dict[tuple[str, str], str] = {}

    def _copy(self, job: dict[str, Any]) -> dict[str, Any]:
        result = dict(job)
        result.pop("thread", None)
        return result

    def submit(
        self,
        kind: str,
        *,
        core: Optional[str] = None,
        session_id: Optional[str] = None,
        params: Optional[dict[str, Any]] = None,
        wait: bool = False,
        timeout: float = 60.0,
        profile: Optional[str] = None,
    ) -> dict[str, Any]:
        kind_name = str(kind or "").strip().lower()
        if kind_name not in {"ingest", "fileback", "lint", "ensure_core", "evolve", "delegate"}:
            return {"ok": False, "error": f"unknown librarian job: {kind}"}
        key = (kind_name, str(core or ""))
        with self._lock:
            existing_id = self._running.get(key)
            if existing_id and existing_id in self._jobs:
                existing = self._jobs[existing_id]
                if existing.get("status") in {"queued", "running"}:
                    return {"ok": True, **self._copy(existing), "deduplicated": True}
            job_id = uuid.uuid4().hex[:16]
            now = utc_now_iso()
            record: dict[str, Any] = {
                "id": job_id,
                "job_id": job_id,
                "kind": kind_name,
                "status": "queued",
                "progress": "queued",
                "core": core,
                "session_id": session_id,
                "created_at": now,
                "updated_at": now,
                "started_at": None,
                "finished_at": None,
                "attempts": 0,
                "error": None,
                "result": None,
                "deduplicated": False,
            }
            self._jobs[job_id] = record
            self._running[key] = job_id
            if len(self._jobs) > 200:
                stale = sorted(self._jobs.values(), key=lambda item: str(item.get("created_at") or ""))[:40]
                for item in stale:
                    if item.get("status") not in {"queued", "running"}:
                        self._jobs.pop(item["id"], None)
            payload = dict(params or {})
            payload["__profile"] = profile
            record["title"] = str(payload.get("title") or payload.get("task") or "")[:160]
            thread = threading.Thread(
                target=self._execute_scoped,
                args=(job_id, key, kind_name, payload),
                name=f"atlas-librarian-{kind_name}-{job_id[:6]}",
                daemon=True,
            )
            record["thread"] = thread
        thread.start()
        if wait:
            return self.wait(job_id, timeout=timeout)
        return {"ok": True, **self._copy(record)}

    def _execute_scoped(self, job_id: str, key: tuple[str, str], kind: str, payload: dict[str, Any]) -> None:
        profile = payload.pop("__profile", None)
        try:
            from hermes_cli.web_server_profiles import _config_profile_scope

            with _config_profile_scope(profile):
                self._execute(job_id, key, kind, payload)
        except Exception:
            self._execute(job_id, key, kind, payload)

    def _execute(self, job_id: str, key: tuple[str, str], kind: str, params: dict[str, Any]) -> None:
        config = get_librarian_config(self.hermes_home)
        attempts_allowed = max(1, int(config.get("max_retries") or 2) + 1)
        delay = float(config.get("retry_delay_seconds") or 0.25)
        with self._lock:
            job = self._jobs[job_id]
            job["status"] = "running"
            job["progress"] = "running"
            job["started_at"] = utc_now_iso()
        result: Any = None
        error: Optional[str] = None
        try:
            for attempt in range(1, attempts_allowed + 1):
                with self._lock:
                    job["attempts"] = attempt
                    job["updated_at"] = utc_now_iso()
                try:
                    call_params = dict(params)
                    call_params.setdefault("hermes_home", self.hermes_home)
                    if kind == "ingest":
                        result = run_ingest(core=job.get("core"), session_id=job.get("session_id"), **call_params)
                    elif kind == "fileback":
                        result = run_file_back(
                            title=str(call_params.pop("title", "")),
                            content=str(call_params.pop("content", "")),
                            core=job.get("core"),
                            session_id=job.get("session_id"),
                            **call_params,
                        )
                    elif kind == "lint":
                        result = run_lint(core=job.get("core"), **call_params)
                    elif kind == "evolve":
                        result = run_evolve(scope=job.get("core") or "all", **call_params)
                    elif kind == "delegate":
                        from atlas.delegate import run_guide_delegate

                        delegate_home = call_params.pop("hermes_home", self.hermes_home)
                        delegate_task = str(call_params.pop("task", "") or "")
                        delegate_title = str(call_params.pop("title", "") or "")
                        result = run_guide_delegate(
                            delegate_task,
                            delegate_title,
                            hermes_home=delegate_home,
                            vault=call_params.pop("vault", None),
                        )
                    elif kind == "ensure_core":
                        result = ensure_core_for_project(
                            call_params.pop("root_path", ""),
                            slug=call_params.pop("slug", job.get("core")),
                            **call_params,
                        )
                    else:
                        raise LibrarianError(f"unknown job kind: {kind}")
                except Exception as exc:  # transient -> retry
                    error = str(exc)
                    if attempt < attempts_allowed:
                        time.sleep(delay)
                        continue
                    break
                if result is None or (isinstance(result, dict) and result.get("ok") is False):
                    error = str((result or {}).get("error") if isinstance(result, dict) else "job failed")
                    if attempt < attempts_allowed and error:
                        time.sleep(delay)
                        continue
                    break
                error = None
                break
        finally:
            with self._lock:
                job["result"] = result
                if error:
                    job["status"] = "error"
                    job["error"] = error
                else:
                    job["status"] = "done"
                    job["error"] = None
                job["progress"] = job["status"]
                job["updated_at"] = utc_now_iso()
                job["finished_at"] = utc_now_iso()
                self._running.pop(key, None)

    def wait(self, job_id: str, timeout: float = 60.0) -> dict[str, Any]:
        deadline = time.monotonic() + max(0.1, float(timeout))
        while True:
            with self._lock:
                job = self._jobs.get(str(job_id))
                if job is None:
                    return {"ok": False, "error": f"librarian job not found: {job_id}"}
                if job.get("status") in {"done", "error"}:
                    return {"ok": job.get("status") == "done", **self._copy(job)}
            if time.monotonic() >= deadline:
                with self._lock:
                    return {"ok": True, **self._copy(self._jobs[str(job_id)]), "timeout": True}
            time.sleep(0.05)

    def status(self, *, core: Optional[str] = None) -> dict[str, Any]:
        with self._lock:
            jobs = [self._copy(job) for job in self._jobs.values()]
        jobs.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
        if core:
            jobs = [job for job in jobs if str(job.get("core") or "") == str(core)]
        active = [job["id"] for job in jobs if job.get("status") in {"queued", "running"}]
        last_ingest = next((job for job in jobs if job.get("kind") == "ingest"), None)
        last_lint = next((job for job in jobs if job.get("kind") == "lint"), None)
        report = last_lint_report(self.hermes_home)
        return {
            "ok": True,
            "jobs": jobs[:50],
            "active": active,
            "active_count": len(active),
            "last_ingest": last_ingest,
            "last_lint": last_lint,
            "last_report": report,
            "config": get_librarian_config(self.hermes_home),
        }


_RUNNERS: dict[str, LibrarianRunner] = {}
_RUNNERS_LOCK = threading.Lock()


def get_runner(hermes_home: Optional[str | Path] = None) -> LibrarianRunner:
    key = str(_home_path(hermes_home).resolve()) if False else str(_home_path(hermes_home))
    with _RUNNERS_LOCK:
        runner = _RUNNERS.get(key)
        if runner is None:
            runner = LibrarianRunner(hermes_home)
            _RUNNERS[key] = runner
        return runner


# ---------------------------------------------------------------------------
# Evolve / pending thin wrappers + background-review trigger
# ---------------------------------------------------------------------------

def run_evolve(scope: Optional[str] = "all", **kwargs: Any) -> dict[str, Any]:
    from atlas.evolve import run_evolve as _run_evolve

    return _run_evolve(scope, **kwargs)


def list_pending(*, include_all: bool = False, core: Optional[str] = None, hermes_home: Optional[str | Path] = None, vault: Optional[AtlasVault] = None) -> dict[str, Any]:
    from atlas.evolve import list_pending as _list_pending

    return _list_pending(_vault(hermes_home, vault), include_all=include_all, core=core)


def decide_pending(proposal_id: str, action: str, *, hermes_home: Optional[str | Path] = None, vault: Optional[AtlasVault] = None) -> dict[str, Any]:
    from atlas.evolve import decide_pending as _decide_pending

    return _decide_pending(proposal_id, action, hermes_home=hermes_home, vault=vault)


def approve_pending(proposal_id: str, *, hermes_home: Optional[str | Path] = None, vault: Optional[AtlasVault] = None) -> dict[str, Any]:
    return decide_pending(proposal_id, "approve", hermes_home=hermes_home, vault=vault)


def reject_pending(proposal_id: str, *, hermes_home: Optional[str | Path] = None, vault: Optional[AtlasVault] = None) -> dict[str, Any]:
    return decide_pending(proposal_id, "reject", hermes_home=hermes_home, vault=vault)


def schedule_after_review(
    *,
    messages: Optional[list[dict[str, Any]]] = None,
    session_id: str = "",
    explicit: bool = False,
    hermes_home: Optional[str | Path] = None,
    **_: Any,
) -> Optional[dict[str, Any]]:
    """Non-blocking background_review -> ingest hook (soft, config-gated)."""
    try:
        config = get_librarian_config(hermes_home)
        if not config.get("enabled", True):
            return None
        if not messages:
            return None
        from atlas.vault import atlas_root

        root = atlas_root(hermes_home)
        if not (root / "_core" / "INDEX.md").is_file() and not (root / "cores").is_dir():
            return None
        return get_runner(hermes_home).submit(
            "ingest",
            session_id=session_id or None,
            params={
                "messages": list(messages),
                "source": "refine" if explicit else "background_review",
                "respect_threshold": not explicit,
            },
        )
    except Exception as exc:
        logger.debug("librarian review trigger skipped: %s", exc)
        return None


# ---------------------------------------------------------------------------
# Cheap triggers (zero LLM tokens)
# ---------------------------------------------------------------------------

_TURN_COUNTS: dict[str, int] = {}
_TURN_LOCK = threading.Lock()
_STATE_LOCK = threading.Lock()


def _state_path(hermes_home: Optional[str | Path] = None) -> Path:
    try:
        instance = _vault(hermes_home)
        path = resolve_inside(instance.root, f"_core/{_STATE_NAME}")
        return path
    except Exception:
        return _home_path(hermes_home) / "atlas" / "_core" / _STATE_NAME


def _read_state(hermes_home: Optional[str | Path] = None) -> dict[str, Any]:
    try:
        path = _state_path(hermes_home)
        if path.is_file():
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                return loaded
    except Exception:
        pass
    return {}


def _update_state(hermes_home: Optional[str | Path], **updates: Any) -> None:
    with _STATE_LOCK:
        state = _read_state(hermes_home)
        state.update(updates)
        try:
            path = _state_path(hermes_home)
            path.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_text(path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
        except Exception as exc:
            logger.debug("librarian state write failed: %s", exc)


def post_llm_call_hook(
    *,
    session_id: str = "",
    conversation_history: Optional[list[dict[str, Any]]] = None,
    hermes_home: Optional[str | Path] = None,
    **_: Any,
) -> None:
    """Zero-token turn counter; every N turns schedules background ingest."""
    try:
        config = get_librarian_config(hermes_home)
        if not config.get("enabled", True):
            return
        sid = str(session_id or "default")
        with _TURN_LOCK:
            _TURN_COUNTS[sid] = _TURN_COUNTS.get(sid, 0) + 1
            turns = _TURN_COUNTS[sid]
        now = time.time()
        state = _read_state(hermes_home)
        last_touch = float(state.get("last_activity_at") or 0)
        if now - last_touch >= 30:
            _update_state(hermes_home, last_activity_at=now)
        every = max(1, int(config.get("review_every_turns") or 6))
        if turns % every != 0:
            return
        history = list(conversation_history or [])
        if not history or not is_substantive_conversation(history, config):
            return
        get_runner(hermes_home).submit(
            "ingest",
            session_id=session_id or None,
            params={"messages": history, "source": "background_review", "respect_threshold": True},
        )
    except Exception as exc:
        logger.debug("librarian post_llm_call hook failed: %s", exc)
    return


def on_session_end_hook(
    messages: list[dict[str, Any]],
    *,
    session_id: str = "",
    hermes_home: Optional[str | Path] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
) -> Optional[dict[str, Any]]:
    """Cheap session-end gate: schedule background ingest for contentful sessions."""
    try:
        config = get_librarian_config(hermes_home)
        if not config.get("enabled", True):
            return None
        if not messages or not is_substantive_conversation(messages, config):
            return None
        _update_state(hermes_home, last_activity_at=time.time())
        job = get_runner(hermes_home).submit(
            "ingest",
            session_id=session_id or None,
            params={
                "messages": list(messages),
                "source": "session_end",
                "respect_threshold": True,
                "cwd": cwd,
                "git_repo_root": git_repo_root,
            },
        )
        return job
    except Exception as exc:
        logger.debug("librarian on_session_end hook failed: %s", exc)
        return None


def maybe_lint_on_idle(
    hermes_home: Optional[str | Path] = None,
    *,
    now: Optional[float] = None,
    submit: bool = True,
    force: bool = False,
) -> Optional[dict[str, Any]]:
    """Submit a lint job when the profile was idle long enough and last lint is old."""
    config = get_librarian_config(hermes_home)
    if not config.get("enabled", True) and not force:
        return None
    current = float(now if now is not None else time.time())
    state = _read_state(hermes_home)
    last_activity = float(state.get("last_activity_at") or 0)
    idle_seconds = max(1, int(config.get("lint_after_idle_minutes") or 60)) * 60
    if last_activity and current - last_activity < idle_seconds and not force:
        return None
    last_lint = float(state.get("last_lint_at") or 0)
    if not last_lint:
        try:
            report = last_lint_report(hermes_home)
            if report and report.get("generated_at"):
                from datetime import datetime

                last_lint = datetime.fromisoformat(str(report["generated_at"])).timestamp()
        except Exception:
            last_lint = 0.0
    min_interval = max(1, int(config.get("lint_min_interval_hours") or 24)) * 3600
    if last_lint and current - last_lint < min_interval and not force:
        return None
    if not submit:
        return {"ok": True, "due": True}
    self_heal: dict[str, Any] = {}
    try:
        from atlas import onboard

        self_heal = onboard.self_heal_projects(hermes_home=hermes_home)
    except Exception as exc:
        self_heal = {"error": str(exc)}
    _update_state(hermes_home, last_lint_requested_at=current)
    job = get_runner(hermes_home).submit("lint", params={"all_cores": True, "use_llm": False})
    if isinstance(job, dict) and self_heal:
        job["self_heal"] = {
            slug: (item.get("status") if isinstance(item, dict) else None)
            for slug, item in self_heal.items()
        }
    return job


_WATCHDOGS: set[str] = set()


def start_idle_watchdog(hermes_home: Optional[str | Path] = None) -> None:
    """Lazily start one daemon idle-lint loop per profile."""
    home = str(_home_path(hermes_home))
    with _RUNNERS_LOCK:
        if home in _WATCHDOGS:
            return
        _WATCHDOGS.add(home)
    def _loop() -> None:
        while True:
            time.sleep(60)
            try:
                job = maybe_lint_on_idle(hermes_home)
                if job and job.get("job_id"):
                    _update_state(hermes_home, last_lint_requested_at=time.time())
            except Exception as exc:
                logger.debug("librarian idle watchdog error: %s", exc)

    threading.Thread(target=_loop, name="atlas-librarian-idle", daemon=True).start()
