"""Native Atlas UI API (/api/atlas) for Savant Desktop.

Profile-isolated FastAPI routes over the local Atlas vault. Heavy disk/index
work runs in worker threads under ``_profile_scope`` via ``scoped_to_thread``.
Link-graph and vault safety patterns are adapted from brain-graph (MIT) and
the session overlay / memory audit from hermes-memory-wiki (MIT), native here.
"""

from __future__ import annotations

import logging
from typing import Any, Optional

from fastapi import APIRouter, Body, HTTPException, Query
from pydantic import BaseModel, ConfigDict

from atlas import guide, librarian, ops, session_overlay, translator
from atlas.ops import AtlasError
from atlas.resolve import resolve_active_core
from hermes_cli.web_routers._common import (
    config_scoped_to_thread,
    destructive_profile,
    scoped_to_thread,
)

_log = logging.getLogger("hermes_cli.web_server")
router = APIRouter()


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid")


class NoteSaveBody(_Body):
    path: str
    content: str
    expected_version: Optional[str] = None


class NoteReviewBody(_Body):
    path: str
    reviewed: bool
    expected_version: Optional[str] = None


class NoteCreateBody(_Body):
    core: str
    category: str
    slug: str
    title: str
    body: str
    tags: list[str] = []
    links: list[str] = []
    reviewed: bool = False


class NoteMoveBody(_Body):
    path: str
    new_path: str
    expected_version: Optional[str] = None
    rewrite_links: bool = True


class NoteDeleteBody(_Body):
    path: str
    confirmed: bool = False
    expected_version: Optional[str] = None


class TrashRestoreBody(_Body):
    id: Optional[str] = None
    trash_id: Optional[str] = None


class ScanBody(_Body):
    root_path: Optional[str] = None
    slug: Optional[str] = None
    force: bool = False


class LibrarianIngestBody(_Body):
    core: Optional[str] = None
    session_id: Optional[str] = None
    cwd: Optional[str] = None
    source: str = "api"
    use_raw: bool = True


class LibrarianLintBody(_Body):
    core: Optional[str] = None
    all_cores: bool = False
    fix_index: bool = False
    use_llm: bool = False


class LibrarianEvolveBody(_Body):
    core: Optional[str] = None
    use_llm: bool = False


class GuideBody(_Body):
    query: str
    history: list[dict[str, Any]] = []
    active_core: Optional[str] = None
    active_path: Optional[str] = None


class TranslateBody(_Body):
    path: str
    lang: str = "ru"
    force: bool = False


async def _run(profile: Optional[str], fn, *, unlocked: bool = False) -> Any:
    try:
        if unlocked:
            # Long Atlas calls (translation chunks, guide model turns) must not
            # hold the process-wide profile lock or every other API call stalls.
            return await config_scoped_to_thread(profile or None, fn)
        return await scoped_to_thread(profile or None, fn)
    except AtlasError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        _log.exception("atlas API request failed")
        raise HTTPException(status_code=500, detail=f"atlas request failed: {exc}") from exc


def _mut_profile(profile: Optional[str], route: str) -> Optional[str]:
    return destructive_profile(profile, route)


def _active_summary(instance, session_id: Optional[str] = None, cwd: Optional[str] = None) -> Optional[dict]:
    try:
        active = resolve_active_core(session_id=session_id, vault=instance, cwd=cwd)
    except Exception:
        return None
    if not active:
        return None
    return {
        "slug": active.get("slug"),
        "name": active.get("name"),
        "root": active.get("root"),
        "core_exists": bool(active.get("core_exists")),
        "hint": active.get("hint") or "",
        "architecture_status": active.get("architecture_status") or "missing",
    }


@router.post("/api/atlas/guide")
async def api_atlas_guide(body: GuideBody, profile: Optional[str] = None):
    """Answer a question about the knowledge base without touching chat state.db."""

    def _work():
        try:
            return guide.guide_answer(
                ops.open_atlas(),
                body.query,
                history=body.history,
                active_core=body.active_core,
                active_path=body.active_path,
                profile=profile,
            )
        except guide.GuideError as exc:
            raise AtlasError(502, str(exc)) from exc

    return await _run(profile, _work, unlocked=True)


@router.get("/api/atlas/guide/tasks")
async def api_atlas_guide_tasks(profile: Optional[str] = None):
    """Background guide delegation tasks (active + recently completed reports)."""

    def _work():
        from atlas import librarian

        status = librarian.get_runner().status()
        jobs = [job for job in status.get("jobs", []) if job.get("kind") == "delegate"]
        active = [
            {
                "job_id": job.get("job_id") or job.get("id"),
                "title": str(job.get("title") or "Фоновая задача"),
                "status": str(job.get("status") or ""),
                "created_at": job.get("created_at"),
            }
            for job in jobs
            if job.get("status") in {"queued", "running"}
        ]
        completed = []
        for job in jobs:
            if job.get("status") not in {"done", "error"}:
                continue
            result = job.get("result") if isinstance(job.get("result"), dict) else {}
            completed.append(
                {
                    "job_id": job.get("job_id") or job.get("id"),
                    "title": str(result.get("title") or job.get("title") or "Фоновая задача"),
                    "status": str(job.get("status") or ""),
                    "error": job.get("error"),
                    "report": str(result.get("report") or ""),
                    "mutations": result.get("mutations") or {"added": [], "updated": [], "deleted": []},
                    "finished_at": job.get("finished_at"),
                }
            )
        return {"ok": True, "active": active, "completed": completed[:10], "active_count": len(active)}

    return await _run(profile, _work, unlocked=True)


@router.post("/api/atlas/note/translate")
async def api_atlas_note_translate(body: TranslateBody, profile: Optional[str] = None):
    """Translate a note with the delta cache; the original Markdown stays untouched."""

    def _work():
        instance = ops.open_atlas()
        try:
            return translator.translate_note(instance, body.path, body.lang, force=bool(body.force))
        except FileNotFoundError as exc:
            raise AtlasError(404, str(exc)) from exc
        except translator.TranslationError as exc:
            raise AtlasError(502, str(exc)) from exc

    return await _run(profile, _work, unlocked=True)


@router.post("/api/atlas/note/translate/start")
async def api_atlas_note_translate_start(body: TranslateBody, profile: Optional[str] = None):
    """Start a chunked background translation and return its job id immediately."""

    def _work():
        instance = ops.open_atlas()
        try:
            return translator.start_translation_job(
                instance, body.path, body.lang, force=bool(body.force), profile=profile
            )
        except FileNotFoundError as exc:
            raise AtlasError(404, str(exc)) from exc
        except ValueError as exc:
            raise AtlasError(400, str(exc)) from exc

    return await _run(profile, _work, unlocked=True)


@router.get("/api/atlas/note/translate/job")
async def api_atlas_note_translate_job(job_id: str, profile: Optional[str] = None):
    """Poll live translation progress: done/total chunks and partial Markdown."""

    def _work():
        try:
            return translator.get_translation_job(job_id)
        except KeyError as exc:
            raise AtlasError(404, str(exc)) from exc

    return await _run(profile, _work, unlocked=True)


@router.get("/api/atlas/note/translate")
async def api_atlas_note_translate_get(
    path: str,
    lang: str = "ru",
    profile: Optional[str] = None,
):
    """Return a cached translation and whether the source file changed since."""

    def _work():
        instance = ops.open_atlas()
        try:
            return translator.get_cached_translation(instance, path, lang)
        except FileNotFoundError as exc:
            raise AtlasError(404, str(exc)) from exc

    return await _run(profile, _work)


@router.get("/api/atlas/unseen")
async def api_atlas_unseen(profile: Optional[str] = None):
    """Count agent-changed notes since last seen plus pending proposals."""

    def _work():
        import json as _json
        from datetime import datetime

        instance = ops.open_atlas()
        pending = librarian.list_pending(vault=instance)
        seen = instance.index.last_seen_at()
        deleted = 0
        trash = instance.root / ".trash"
        if trash.is_dir():
            for meta_path in trash.glob("*/meta.json"):
                try:
                    meta = _json.loads(meta_path.read_text(encoding="utf-8"))
                    stamp = str(meta.get("deleted_at") or "")
                    when = datetime.fromisoformat(stamp).timestamp()
                    if when > seen:
                        deleted += 1
                except (OSError, ValueError, TypeError):
                    continue
        return {
            "ok": True,
            "count": instance.index.unseen_count(),
            "new_paths": instance.index.unseen_paths(seen, limit=40),
            "deleted_count": deleted,
            "pending": int(pending.get("count") or 0),
            "last_seen_at": seen,
        }

    return await _run(profile, _work)


@router.post("/api/atlas/mark-seen")
async def api_atlas_mark_seen(profile: Optional[str] = None):
    """Mark all current agent changes as seen."""

    def _work():
        instance = ops.open_atlas()
        stamp = instance.index.mark_seen()
        return {"ok": True, "count": 0, "last_seen_at": stamp}

    return await _run(profile, _work)


def _open_atlas_seeded():
    """Open the vault and, on the first visit of a fresh install, seed the shipped docs."""
    instance = ops.open_atlas()
    try:
        from atlas.seed import ensure_atlas_docs_seeded

        if ensure_atlas_docs_seeded(instance.root):
            instance = ops.open_atlas()
    except Exception:
        _log.exception("Atlas docs auto-seed failed; serving the existing vault")
    return instance


@router.get("/api/atlas/graph")
async def api_atlas_graph(
    scope: str = "all",
    core: Optional[str] = None,
    q: str = "",
    profile: Optional[str] = None,
):
    def _work():
        instance = _open_atlas_seeded()
        payload = ops.get_graph(instance, scope=scope, core=core, q=q)
        payload["active_core"] = _active_summary(instance)
        return payload

    return await _run(profile, _work)


@router.get("/api/atlas/tree")
async def api_atlas_tree(profile: Optional[str] = None):
    def _work():
        return ops.get_tree(_open_atlas_seeded())

    return await _run(profile, _work)


@router.get("/api/atlas/note")
async def api_atlas_get_note(path: str, profile: Optional[str] = None):
    def _work():
        return ops.get_note(ops.open_atlas(), path)

    return await _run(profile, _work)


@router.put("/api/atlas/note")
async def api_atlas_put_note(body: NoteSaveBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "PUT /api/atlas/note")

    def _work():
        return ops.save_note(ops.open_atlas(), body.path, body.content, body.expected_version or "")

    return await _run(effective, _work)


@router.patch("/api/atlas/note/reviewed")
async def api_atlas_toggle_reviewed(body: NoteReviewBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "PATCH /api/atlas/note/reviewed")

    def _work():
        return ops.toggle_reviewed(
            ops.open_atlas(), body.path, body.reviewed, body.expected_version
        )

    return await _run(effective, _work)


@router.post("/api/atlas/note")
async def api_atlas_create_note(body: NoteCreateBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "POST /api/atlas/note")

    def _work():
        return ops.create_note(
            ops.open_atlas(),
            core=body.core,
            category=body.category,
            slug=body.slug,
            title=body.title,
            body=body.body,
            tags=body.tags,
            links=body.links,
            reviewed=body.reviewed,
        )

    return await _run(effective, _work)


@router.post("/api/atlas/move")
async def api_atlas_move_note(body: NoteMoveBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "POST /api/atlas/move")

    def _work():
        return ops.move_note(
            ops.open_atlas(),
            body.path,
            body.new_path,
            body.expected_version or "",
            rewrite_links=bool(body.rewrite_links),
        )

    return await _run(effective, _work)


@router.post("/api/atlas/delete")
async def api_atlas_delete_note(body: NoteDeleteBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "POST /api/atlas/delete")

    def _work():
        return ops.delete_note(
            ops.open_atlas(),
            body.path,
            confirmed=bool(body.confirmed),
            expected_version=body.expected_version or "",
        )

    return await _run(effective, _work)


@router.get("/api/atlas/trash")
async def api_atlas_trash(profile: Optional[str] = None):
    def _work():
        return ops.list_trash(ops.open_atlas())

    return await _run(profile, _work)


@router.post("/api/atlas/restore")
async def api_atlas_restore(body: TrashRestoreBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "POST /api/atlas/restore")
    trash_id = (body.trash_id or body.id or "").strip()

    def _work():
        return ops.restore_trash(ops.open_atlas(), trash_id)

    return await _run(effective, _work)


@router.get("/api/atlas/search")
async def api_atlas_search(
    q: str,
    core: Optional[str] = None,
    mode: str = "hybrid",
    limit: int = 8,
    profile: Optional[str] = None,
):
    def _work():
        return ops.search_notes(ops.open_atlas(), q, core=core, mode=mode, limit=limit)

    return await _run(profile, _work)


@router.get("/api/atlas/complete-link")
async def api_atlas_complete_link(
    q: str = "",
    core: Optional[str] = None,
    limit: int = 20,
    profile: Optional[str] = None,
):
    def _work():
        return ops.complete_link(ops.open_atlas(), q, core=core, limit=limit)

    return await _run(profile, _work)


@router.get("/api/atlas/resolve-link")
async def api_atlas_resolve_link(
    target: str,
    from_: str = Query("", alias="from"),
    profile: Optional[str] = None,
):
    def _work():
        return ops.resolve_link(ops.open_atlas(), target, from_path=from_)

    return await _run(profile, _work)


@router.post("/api/atlas/scan")
async def api_atlas_scan(body: ScanBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "POST /api/atlas/scan")

    def _work():
        from hermes_constants import get_hermes_home

        return ops.start_scan_job(
            root_path=body.root_path,
            slug=body.slug,
            force=bool(body.force),
            hermes_home=str(get_hermes_home()),
        )

    return await _run(effective, _work)


@router.get("/api/atlas/scan/status")
async def api_atlas_scan_status(job_id: str, profile: Optional[str] = None):
    def _work():
        return ops.scan_job_status(job_id)

    return await _run(profile, _work)


@router.get("/api/atlas/logs")
async def api_atlas_logs(
    core: str = "_core",
    limit: int = 100,
    profile: Optional[str] = None,
):
    def _work():
        return ops.read_logs(ops.open_atlas(), core=core, limit=limit)

    return await _run(profile, _work)


def _filter_overlay_by_core(data: dict[str, Any], core: Optional[str]) -> dict[str, Any]:
    """Сузить виртуальный слой до субядра: сессии с cwd в корне проекта.

    ``_core`` и пустое значение — глобальный вид без фильтра.
    """
    slug = str(core or "").strip()
    if not slug or slug == "_core":
        return data
    needle = slug.lower()

    def _belongs(item: dict[str, Any]) -> bool:
        return needle in str(item.get("cwd") or "").lower()

    recent = [s for s in data.get("recent_sessions", []) if _belongs(s)]
    allowed = {str(s.get("id") or "") for s in recent}
    subjects = []
    for subject in data.get("subjects", []):
        ids = [sid for sid in subject.get("sessions", []) if sid in allowed]
        if ids:
            subjects.append({**subject, "sessions": ids})
    days = []
    for day in data.get("days", []):
        ids = [sid for sid in day.get("sessions", []) if sid in allowed]
        if ids:
            days.append({**day, "sessions": ids, "session_count": len(ids)})
    return {**data, "recent_sessions": recent, "subjects": subjects, "days": days}


@router.get("/api/atlas/sessions/overview")
async def api_atlas_sessions_overview(
    limit: int = 30,
    subject_limit: int = 24,
    day_limit: int = 30,
    core: Optional[str] = None,
    cwd: Optional[str] = None,
    profile: Optional[str] = None,
):
    """Сводка виртуального слоя: последние сессии, дни и темы (read-only)."""

    def _work():
        return session_overlay.build_overview(
            limit=limit,
            subject_limit=subject_limit,
            day_limit=day_limit,
            core=core,
            cwd=cwd,
        )

    return await _run(profile, _work)


@router.get("/api/atlas/sessions/days/{date}")
async def api_atlas_sessions_day(
    date: str,
    core: Optional[str] = None,
    cwd: Optional[str] = None,
    profile: Optional[str] = None,
):
    def _work():
        try:
            return session_overlay.get_day(date, core=core, cwd=cwd)
        except ValueError as exc:
            raise AtlasError(400, str(exc)) from exc
        except session_overlay.OverlayNotFound as exc:
            raise AtlasError(404, str(exc)) from exc

    return await _run(profile, _work)


@router.get("/api/atlas/sessions/subjects/{slug}")
async def api_atlas_sessions_subject(
    slug: str,
    core: Optional[str] = None,
    cwd: Optional[str] = None,
    profile: Optional[str] = None,
):
    def _work():
        try:
            return session_overlay.get_subject(slug, core=core, cwd=cwd)
        except ValueError as exc:
            raise AtlasError(400, str(exc)) from exc
        except session_overlay.OverlayNotFound as exc:
            raise AtlasError(404, str(exc)) from exc

    return await _run(profile, _work)


@router.get("/api/atlas/sessions")
async def api_atlas_sessions(
    limit: int = 30,
    subject_limit: int = 24,
    day_limit: int = 30,
    profile: Optional[str] = None,
):
    def _work():
        return session_overlay.build_overview(
            limit=limit, subject_limit=subject_limit, day_limit=day_limit
        )

    return await _run(profile, _work)


@router.get("/api/atlas/audit")
async def api_atlas_audit(profile: Optional[str] = None):
    def _work():
        return session_overlay.build_audit()

    return await _run(profile, _work)


@router.post("/api/atlas/librarian/ingest")
async def api_atlas_librarian_ingest(
    body: LibrarianIngestBody = Body(default_factory=LibrarianIngestBody),
    profile: Optional[str] = None,
):
    """Queue a background Librarian ingest job; returns its job_id immediately."""

    def _work():
        runner = librarian.get_runner()
        return runner.submit(
            "ingest",
            core=body.core,
            session_id=body.session_id,
            params={
                "cwd": body.cwd,
                "source": body.source or "api",
                "use_raw": bool(body.use_raw),
            },
        )

    return await _run(profile, _work)


@router.post("/api/atlas/librarian/lint")
async def api_atlas_librarian_lint(
    body: LibrarianLintBody = Body(default_factory=LibrarianLintBody),
    profile: Optional[str] = None,
):
    """Queue a background Librarian lint job; returns its job_id immediately."""

    def _work():
        runner = librarian.get_runner()
        return runner.submit(
            "lint",
            core=body.core,
            params={
                "all_cores": bool(body.all_cores),
                "fix_index": bool(body.fix_index),
                "use_llm": bool(body.use_llm),
            },
        )

    return await _run(profile, _work)


@router.get("/api/atlas/librarian/status")
async def api_atlas_librarian_status(
    core: Optional[str] = None,
    profile: Optional[str] = None,
):
    """Current/last Librarian jobs, active progress, errors and the latest lint report."""

    def _work():
        return librarian.get_runner().status(core=core)

    return await _run(profile, _work)


@router.post("/api/atlas/librarian/evolve")
async def api_atlas_librarian_evolve(
    body: LibrarianEvolveBody = Body(default_factory=LibrarianEvolveBody),
    profile: Optional[str] = None,
):
    """Queue a background graph-evolution job (safe actions + pending proposals)."""

    def _work():
        runner = librarian.get_runner()
        return runner.submit(
            "evolve",
            core=body.core,
            params={"use_llm": bool(body.use_llm)},
        )

    return await _run(profile, _work)


@router.get("/api/atlas/librarian/pending")
async def api_atlas_librarian_pending(
    include_all: bool = False,
    core: Optional[str] = None,
    profile: Optional[str] = None,
):
    """List pending risky graph proposals (_core/.pending_proposals.json)."""

    def _work():
        instance = ops.open_atlas()
        return librarian.list_pending(
            include_all=bool(include_all),
            core=core,
            vault=instance,
        )

    return await _run(profile, _work)


def _decide_pending_route(proposal_id: str, action: str, profile: Optional[str]) -> Any:
    def _work():
        instance = ops.open_atlas()
        result = librarian.decide_pending(proposal_id, action, vault=instance)
        if not result.get("ok"):
            detail = str(result.get("error") or result.get("status") or "proposal decision failed")
            code = 404 if "not found" in detail.lower() else 400
            raise AtlasError(code, detail)
        return result

    return _work


@router.post("/api/atlas/librarian/pending/{proposal_id}/approve")
async def api_atlas_librarian_pending_approve(
    proposal_id: str,
    profile: Optional[str] = None,
):
    def _work():
        instance = ops.open_atlas()
        result = librarian.decide_pending(proposal_id, "approve", vault=instance)
        if not result.get("ok"):
            detail = str(result.get("error") or result.get("status") or "proposal approval failed")
            code = 404 if "not found" in detail.lower() else 400
            raise AtlasError(code, detail)
        return result

    return await _run(profile, _work)


@router.post("/api/atlas/librarian/pending/{proposal_id}/reject")
async def api_atlas_librarian_pending_reject(
    proposal_id: str,
    profile: Optional[str] = None,
):
    def _work():
        instance = ops.open_atlas()
        result = librarian.decide_pending(proposal_id, "reject", vault=instance)
        if not result.get("ok"):
            detail = str(result.get("error") or result.get("status") or "proposal rejection failed")
            code = 404 if "not found" in detail.lower() else 400
            raise AtlasError(code, detail)
        return result

    return await _run(profile, _work)
