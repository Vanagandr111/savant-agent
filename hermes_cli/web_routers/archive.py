"""Native Archive UI API (/api/archive) for Savant Desktop.

Profile-isolated FastAPI routes over the local Archive vault. Heavy disk/index
work runs in worker threads under ``_profile_scope`` via ``scoped_to_thread``.
Link-graph and vault safety patterns are adapted from brain-graph (MIT) and
the session overlay / memory audit from hermes-memory-wiki (MIT), native here.
"""

from __future__ import annotations

import logging
from typing import Any, Optional

from fastapi import APIRouter, Body, HTTPException, Query
from pydantic import BaseModel, ConfigDict

from archive import librarian, ops, session_overlay
from archive.ops import ArchiveError
from archive.resolve import resolve_active_core
from hermes_cli.web_routers._common import destructive_profile, scoped_to_thread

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


async def _run(profile: Optional[str], fn) -> Any:
    try:
        return await scoped_to_thread(profile or None, fn)
    except ArchiveError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        _log.exception("archive API request failed")
        raise HTTPException(status_code=500, detail=f"archive request failed: {exc}") from exc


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


@router.get("/api/archive/graph")
async def api_archive_graph(
    scope: str = "all",
    core: Optional[str] = None,
    q: str = "",
    profile: Optional[str] = None,
):
    def _work():
        instance = ops.open_archive()
        payload = ops.get_graph(instance, scope=scope, core=core, q=q)
        payload["active_core"] = _active_summary(instance)
        return payload

    return await _run(profile, _work)


@router.get("/api/archive/tree")
async def api_archive_tree(profile: Optional[str] = None):
    def _work():
        return ops.get_tree(ops.open_archive())

    return await _run(profile, _work)


@router.get("/api/archive/note")
async def api_archive_get_note(path: str, profile: Optional[str] = None):
    def _work():
        return ops.get_note(ops.open_archive(), path)

    return await _run(profile, _work)


@router.put("/api/archive/note")
async def api_archive_put_note(body: NoteSaveBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "PUT /api/archive/note")

    def _work():
        return ops.save_note(ops.open_archive(), body.path, body.content, body.expected_version or "")

    return await _run(effective, _work)


@router.patch("/api/archive/note/reviewed")
async def api_archive_toggle_reviewed(body: NoteReviewBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "PATCH /api/archive/note/reviewed")

    def _work():
        return ops.toggle_reviewed(
            ops.open_archive(), body.path, body.reviewed, body.expected_version
        )

    return await _run(effective, _work)


@router.post("/api/archive/note")
async def api_archive_create_note(body: NoteCreateBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "POST /api/archive/note")

    def _work():
        return ops.create_note(
            ops.open_archive(),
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


@router.post("/api/archive/move")
async def api_archive_move_note(body: NoteMoveBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "POST /api/archive/move")

    def _work():
        return ops.move_note(
            ops.open_archive(),
            body.path,
            body.new_path,
            body.expected_version or "",
            rewrite_links=bool(body.rewrite_links),
        )

    return await _run(effective, _work)


@router.post("/api/archive/delete")
async def api_archive_delete_note(body: NoteDeleteBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "POST /api/archive/delete")

    def _work():
        return ops.delete_note(
            ops.open_archive(),
            body.path,
            confirmed=bool(body.confirmed),
            expected_version=body.expected_version or "",
        )

    return await _run(effective, _work)


@router.get("/api/archive/trash")
async def api_archive_trash(profile: Optional[str] = None):
    def _work():
        return ops.list_trash(ops.open_archive())

    return await _run(profile, _work)


@router.post("/api/archive/restore")
async def api_archive_restore(body: TrashRestoreBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "POST /api/archive/restore")
    trash_id = (body.trash_id or body.id or "").strip()

    def _work():
        return ops.restore_trash(ops.open_archive(), trash_id)

    return await _run(effective, _work)


@router.get("/api/archive/search")
async def api_archive_search(
    q: str,
    core: Optional[str] = None,
    mode: str = "hybrid",
    limit: int = 8,
    profile: Optional[str] = None,
):
    def _work():
        return ops.search_notes(ops.open_archive(), q, core=core, mode=mode, limit=limit)

    return await _run(profile, _work)


@router.get("/api/archive/complete-link")
async def api_archive_complete_link(
    q: str = "",
    core: Optional[str] = None,
    limit: int = 20,
    profile: Optional[str] = None,
):
    def _work():
        return ops.complete_link(ops.open_archive(), q, core=core, limit=limit)

    return await _run(profile, _work)


@router.get("/api/archive/resolve-link")
async def api_archive_resolve_link(
    target: str,
    from_: str = Query("", alias="from"),
    profile: Optional[str] = None,
):
    def _work():
        return ops.resolve_link(ops.open_archive(), target, from_path=from_)

    return await _run(profile, _work)


@router.post("/api/archive/scan")
async def api_archive_scan(body: ScanBody, profile: Optional[str] = None):
    effective = _mut_profile(profile, "POST /api/archive/scan")

    def _work():
        from hermes_constants import get_hermes_home

        return ops.start_scan_job(
            root_path=body.root_path,
            slug=body.slug,
            force=bool(body.force),
            hermes_home=str(get_hermes_home()),
        )

    return await _run(effective, _work)


@router.get("/api/archive/scan/status")
async def api_archive_scan_status(job_id: str, profile: Optional[str] = None):
    def _work():
        return ops.scan_job_status(job_id)

    return await _run(profile, _work)


@router.get("/api/archive/logs")
async def api_archive_logs(
    core: str = "_core",
    limit: int = 100,
    profile: Optional[str] = None,
):
    def _work():
        return ops.read_logs(ops.open_archive(), core=core, limit=limit)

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


@router.get("/api/archive/sessions/overview")
async def api_archive_sessions_overview(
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


@router.get("/api/archive/sessions/days/{date}")
async def api_archive_sessions_day(
    date: str,
    core: Optional[str] = None,
    cwd: Optional[str] = None,
    profile: Optional[str] = None,
):
    def _work():
        try:
            return session_overlay.get_day(date, core=core, cwd=cwd)
        except ValueError as exc:
            raise ArchiveError(400, str(exc)) from exc
        except session_overlay.OverlayNotFound as exc:
            raise ArchiveError(404, str(exc)) from exc

    return await _run(profile, _work)


@router.get("/api/archive/sessions/subjects/{slug}")
async def api_archive_sessions_subject(
    slug: str,
    core: Optional[str] = None,
    cwd: Optional[str] = None,
    profile: Optional[str] = None,
):
    def _work():
        try:
            return session_overlay.get_subject(slug, core=core, cwd=cwd)
        except ValueError as exc:
            raise ArchiveError(400, str(exc)) from exc
        except session_overlay.OverlayNotFound as exc:
            raise ArchiveError(404, str(exc)) from exc

    return await _run(profile, _work)


@router.get("/api/archive/sessions")
async def api_archive_sessions(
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


@router.get("/api/archive/audit")
async def api_archive_audit(profile: Optional[str] = None):
    def _work():
        return session_overlay.build_audit()

    return await _run(profile, _work)


@router.post("/api/archive/librarian/ingest")
async def api_archive_librarian_ingest(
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


@router.post("/api/archive/librarian/lint")
async def api_archive_librarian_lint(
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


@router.get("/api/archive/librarian/status")
async def api_archive_librarian_status(
    core: Optional[str] = None,
    profile: Optional[str] = None,
):
    """Current/last Librarian jobs, active progress, errors and the latest lint report."""

    def _work():
        return librarian.get_runner().status(core=core)

    return await _run(profile, _work)


@router.post("/api/archive/librarian/evolve")
async def api_archive_librarian_evolve(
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


@router.get("/api/archive/librarian/pending")
async def api_archive_librarian_pending(
    include_all: bool = False,
    core: Optional[str] = None,
    profile: Optional[str] = None,
):
    """List pending risky graph proposals (_core/.pending_proposals.json)."""

    def _work():
        instance = ops.open_archive()
        return librarian.list_pending(
            include_all=bool(include_all),
            core=core,
            vault=instance,
        )

    return await _run(profile, _work)


def _decide_pending_route(proposal_id: str, action: str, profile: Optional[str]) -> Any:
    def _work():
        instance = ops.open_archive()
        result = librarian.decide_pending(proposal_id, action, vault=instance)
        if not result.get("ok"):
            detail = str(result.get("error") or result.get("status") or "proposal decision failed")
            code = 404 if "not found" in detail.lower() else 400
            raise ArchiveError(code, detail)
        return result

    return _work


@router.post("/api/archive/librarian/pending/{proposal_id}/approve")
async def api_archive_librarian_pending_approve(
    proposal_id: str,
    profile: Optional[str] = None,
):
    def _work():
        instance = ops.open_archive()
        result = librarian.decide_pending(proposal_id, "approve", vault=instance)
        if not result.get("ok"):
            detail = str(result.get("error") or result.get("status") or "proposal approval failed")
            code = 404 if "not found" in detail.lower() else 400
            raise ArchiveError(code, detail)
        return result

    return await _run(profile, _work)


@router.post("/api/archive/librarian/pending/{proposal_id}/reject")
async def api_archive_librarian_pending_reject(
    proposal_id: str,
    profile: Optional[str] = None,
):
    def _work():
        instance = ops.open_archive()
        result = librarian.decide_pending(proposal_id, "reject", vault=instance)
        if not result.get("ok"):
            detail = str(result.get("error") or result.get("status") or "proposal rejection failed")
            code = 404 if "not found" in detail.lower() else 400
            raise ArchiveError(code, detail)
        return result

    return await _run(profile, _work)
