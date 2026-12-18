"""Archive graph evolution: safe self-heal/links + pending risky proposals.

Safe deterministic actions (0 LLM tokens) run immediately and are logged in
LOG.md.  Risky actions (duplicate merge, contradiction resolution, reviewed
updates, trashing archived nodes, oversized-core split) are written to
``_core/.pending_proposals.json`` and applied only after explicit approval
through the validated Archive pipeline.
"""

from __future__ import annotations

import difflib
import hashlib
import json
import re
import time
import uuid
from pathlib import Path
from typing import Any, Optional

from archive import onboard, ops, service
from archive.secrets import guard_secrets
from archive.vault import (
    ArchiveVault,
    atomic_write_text,
    dump_frontmatter,
    parse_frontmatter,
    resolve_inside,
    slugify,
    utc_now_iso,
    validate_slug,
)

PENDING_PATH = "_core/.pending_proposals.json"
_SYSTEM_FILES = {"INDEX.md", "LOG.md", "SCHEMA.md"}


def _vault(hermes_home: Optional[str | Path] = None, vault: Optional[ArchiveVault] = None) -> ArchiveVault:
    instance = vault or ArchiveVault(hermes_home=hermes_home)
    instance.init()
    return instance


def _pending_file(vault: ArchiveVault) -> Path:
    return resolve_inside(vault.root, PENDING_PATH)


def load_proposals(vault: ArchiveVault) -> list[dict[str, Any]]:
    path = _pending_file(vault)
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if isinstance(data, dict):
        data = data.get("proposals")
    if not isinstance(data, list):
        return []
    return [item for item in data if isinstance(item, dict)]


def save_proposals(vault: ArchiveVault, proposals: list[dict[str, Any]]) -> None:
    path = _pending_file(vault)
    path.parent.mkdir(parents=True, exist_ok=True)
    with vault.lock():
        atomic_write_text(path, json.dumps({"proposals": proposals}, ensure_ascii=False, indent=2) + "\n")


def _proposal_id(kind: str, core: str, target_paths: list[str]) -> str:
    raw = json.dumps({"kind": kind, "core": core, "targets": sorted(str(p) for p in target_paths)}, ensure_ascii=False)
    return "p_" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]


def propose(
    vault: ArchiveVault,
    kind: str,
    core: str,
    target_paths: list[str],
    reason: str,
    *,
    preview_diff: str = "",
    payload: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Create a pending proposal once; rejected/approved ids are never re-spammed."""
    paths = sorted({str(item) for item in target_paths if str(item).strip()})
    proposal_id = _proposal_id(kind, core, paths)
    existing = next((item for item in load_proposals(vault) if item.get("id") == proposal_id), None)
    if existing is not None:
        return {**existing, "created": False, "existing": True}
    proposal = {
        "id": proposal_id,
        "kind": str(kind),
        "core": str(core or "_core"),
        "target_paths": paths,
        "reason": str(reason or ""),
        "preview_diff": str(preview_diff or ""),
        "payload": payload or {},
        "created_at": utc_now_iso(),
        "status": "pending",
    }
    proposals = load_proposals(vault)
    proposals.append(proposal)
    save_proposals(vault, proposals)
    try:
        vault.append_log(
            "evolve_propose",
            f"id={proposal_id} kind={kind} core={core or '_core'} targets={','.join(paths[:4])}",
            core=None,
            actor="librarian",
        )
    except Exception:
        pass
    return {**proposal, "created": True, "existing": False}


def list_pending(
    vault: ArchiveVault,
    *,
    include_all: bool = False,
    core: Optional[str] = None,
) -> dict[str, Any]:
    proposals = load_proposals(vault)
    if not include_all:
        proposals = [item for item in proposals if str(item.get("status") or "pending") == "pending"]
    if core:
        proposals = [item for item in proposals if str(item.get("core") or "") == str(core)]
    proposals.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
    return {
        "ok": True,
        "proposals": proposals,
        "count": len(proposals),
        "pending_count": sum(1 for item in load_proposals(vault) if item.get("status") == "pending"),
        "path": PENDING_PATH,
    }


def _read_note(vault: ArchiveVault, rel: str) -> tuple[dict[str, Any], str, Path]:
    path = resolve_inside(vault.root, rel)
    meta, body = parse_frontmatter(path.read_text(encoding="utf-8", errors="replace"))
    return meta, body, path


def _is_reviewed(meta: dict[str, Any]) -> bool:
    value = meta.get("reviewed")
    return bool(value) if isinstance(value, bool) else str(value or "").strip().lower() in {"1", "true", "yes"}


def _write_preserved(
    vault: ArchiveVault,
    rel: str,
    meta: dict[str, Any],
    body: str,
    *,
    log_action: str,
    log_detail: str = "",
) -> dict[str, Any]:
    secret = guard_secrets(f"{meta.get('title') or ''}\n{body}")
    if not secret["ok"]:
        try:
            vault.append_log(
                "secret_blocked",
                detail=f"surface=evolve_approve path={rel} kinds={','.join(secret.get('kinds') or [])}",
                core=None,
                actor="librarian",
            )
        except Exception:
            pass
        return {"ok": False, "status": "secret_blocked", "error": secret["error"], "findings": secret.get("findings") or []}
    meta["updated"] = utc_now_iso()
    content = dump_frontmatter(meta) + body.rstrip() + "\n"
    vault.write_note(rel, content, log_action=log_action, log_detail=log_detail or rel)
    core = rel.split("/")[1] if rel.startswith("cores/") else "_core"
    if core != "_core":
        vault.refresh_core_index(core)
        stats = vault.index.core_stats().get(core, {})
        vault.update_core_registry(core, notes_count=int(stats.get("notes") or 0))
    return {"ok": True, "status": "applied", "path": rel}


def _apply_proposal(vault: ArchiveVault, proposal: dict[str, Any]) -> dict[str, Any]:
    kind = str(proposal.get("kind") or "")
    payload = proposal.get("payload") if isinstance(proposal.get("payload"), dict) else {}
    target_paths = [str(item) for item in (proposal.get("target_paths") or []) if str(item).strip()]
    try:
        if kind == "merge_duplicate":
            primary = str(payload.get("primary") or (target_paths[0] if target_paths else ""))
            duplicate = str(payload.get("duplicate") or (target_paths[1] if len(target_paths) > 1 else ""))
            if not primary or not duplicate or primary == duplicate:
                return {"ok": False, "error": "merge_duplicate needs primary and duplicate paths"}
            p_meta, p_body, _p_path = _read_note(vault, primary)
            d_meta, d_body, _d_path = _read_note(vault, duplicate)
            if _is_reviewed(d_meta):
                return {"ok": False, "status": "reviewed_protected", "error": "duplicate is reviewed: true; refusing automatic merge"}
            primary_reviewed = _is_reviewed(p_meta)
            p_title = str(p_meta.get("title") or Path(primary).stem)
            merged = p_body.rstrip()
            if d_body.strip() and d_body.strip() not in merged:
                merged = (merged + "\n\n## Merged duplicate\n\n" + d_body.strip()).strip()
            p_tags = p_meta.get("tags") if isinstance(p_meta.get("tags"), list) else []
            d_tags = d_meta.get("tags") if isinstance(d_meta.get("tags"), list) else []
            p_links = p_meta.get("links") if isinstance(p_meta.get("links"), list) else []
            d_links = d_meta.get("links") if isinstance(d_meta.get("links"), list) else []
            p_core, p_cat, p_slug = _rel_parts(primary)
            upserted = service.archive_upsert_note(
                core=p_core,
                category=p_cat,
                slug=p_slug,
                title=p_title,
                body=merged,
                tags=sorted({str(t) for t in [*p_tags, *d_tags] if str(t).strip()}),
                links=sorted({str(t) for t in [*p_links, *d_links] if str(t).strip()}),
                reviewed=primary_reviewed,
                force=primary_reviewed,
                vault=vault,
            )
            if not upserted.get("ok"):
                return upserted
            dup_abs = resolve_inside(vault.root, duplicate)
            deleted = ops.delete_note(
                vault,
                duplicate,
                confirmed=True,
                expected_version=ops.note_version(dup_abs),
            )
            try:
                vault.append_log(
                    "evolve_merge",
                    f"primary={primary} duplicate={duplicate} trash={deleted.get('trash_id')}",
                    core=None if p_core == "_core" else p_core,
                    actor="librarian",
                )
            except Exception:
                pass
            return {"ok": True, "status": "applied", "primary": primary, "duplicate": duplicate, "trash_id": deleted.get("trash_id")}

        if kind == "update_reviewed":
            target = str(payload.get("target") or (target_paths[0] if target_paths else ""))
            if not target:
                return {"ok": False, "error": "update_reviewed needs target"}
            meta, body, _file = _read_note(vault, target)
            if payload.get("title"):
                meta["title"] = str(payload["title"])
            if payload.get("body") is not None:
                body = str(payload["body"])
            if payload.get("refresh_auto"):
                if payload.get("commit") and not str(meta.get("commit") or "").strip():
                    meta["commit"] = str(payload["commit"])
                meta["updated"] = utc_now_iso()
            meta["reviewed"] = True
            applied = _write_preserved(vault, target, meta, body, log_action="evolve_update_reviewed", log_detail=target)
            if applied.get("ok"):
                vault.append_log(
                    "evolve_update_reviewed",
                    f"target={target} approved=true",
                    core=None if not target.startswith("cores/") else target.split("/")[1],
                    actor="librarian",
                )
            return applied

        if kind == "archive_to_trash":
            target = str(payload.get("target") or (target_paths[0] if target_paths else ""))
            if not target:
                return {"ok": False, "error": "archive_to_trash needs target"}
            meta, _body, _file = _read_note(vault, target)
            if _is_reviewed(meta):
                return {"ok": False, "status": "reviewed_protected", "error": "reviewed: true note cannot be trashed automatically"}
            target_abs = resolve_inside(vault.root, target)
            deleted = ops.delete_note(
                vault,
                target,
                confirmed=True,
                expected_version=ops.note_version(target_abs),
            )
            try:
                vault.append_log(
                    "evolve_archive_to_trash",
                    f"target={target} trash={deleted.get('trash_id')}",
                    core=None,
                    actor="librarian",
                )
            except Exception:
                pass
            return {"ok": True, "status": "applied", "path": target, "trash_id": deleted.get("trash_id")}

        if kind == "resolve_conflict":
            target = str(payload.get("target") or (target_paths[0] if target_paths else ""))
            if payload.get("body") is not None and target:
                meta, body, _file = _read_note(vault, target)
                if payload.get("title"):
                    meta["title"] = str(payload["title"])
                applied = _write_preserved(
                    vault, target, meta, str(payload["body"]), log_action="evolve_resolve_conflict", log_detail=target
                )
                return applied
            if payload.get("supersede") and target:
                from archive import librarian

                return librarian._mark_superseded(vault, str(payload["supersede"]), target)
            try:
                vault.append_log(
                    "evolve_resolve_conflict",
                    f"proposal={proposal.get('id')} approved_without_auto_edit",
                    core=None,
                    actor="librarian",
                )
            except Exception:
                pass
            return {"ok": True, "status": "applied", "note": "manual resolution acknowledged"}

        if kind == "split_core":
            try:
                vault.append_log(
                    "evolve_split_core",
                    f"core={proposal.get('core')} proposal={proposal.get('id')} acknowledged",
                    core=None,
                    actor="librarian",
                )
            except Exception:
                pass
            return {"ok": True, "status": "applied", "note": "oversized core split acknowledged"}

        return {"ok": False, "error": f"unknown proposal kind: {kind}"}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def decide_pending(
    proposal_id: str,
    action: str,
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> dict[str, Any]:
    instance = _vault(hermes_home, vault)
    act = str(action or "").strip().lower()
    if act not in {"approve", "reject"}:
        return {"ok": False, "error": "action must be approve or reject"}
    key = str(proposal_id or "").strip()
    if not key:
        return {"ok": False, "error": "proposal id is required"}
    proposals = load_proposals(instance)
    if key == "all":
        targets = [item for item in proposals if str(item.get("status") or "pending") == "pending"]
        if not targets:
            return {"ok": True, "results": [], "count": 0, "status": "empty"}
        results: list[dict[str, Any]] = []
        for item in targets:
            results.append(decide_pending(str(item["id"]), act, hermes_home=hermes_home, vault=instance))
        return {"ok": all(entry.get("ok") for entry in results), "results": results, "count": len(results)}
    target = next((item for item in proposals if item.get("id") == key), None)
    if target is None:
        return {"ok": False, "error": f"proposal not found: {key}"}
    if str(target.get("status") or "pending") != "pending":
        return {"ok": False, "status": str(target.get("status")), "error": f"proposal already {target.get('status')}", "id": key}
    if act == "reject":
        target["status"] = "rejected"
        target["decided_at"] = utc_now_iso()
        save_proposals(instance, proposals)
        try:
            instance.append_log(
                "evolve_reject",
                f"id={key} kind={target.get('kind')} core={target.get('core')}",
                core=None,
                actor="librarian",
            )
        except Exception:
            pass
        return {"ok": True, "id": key, "status": "rejected", "action": "reject", "kind": target.get("kind")}
    applied = _apply_proposal(instance, target)
    if not applied.get("ok"):
        return {"ok": False, "id": key, "status": target.get("status"), "action": "approve", "error": applied.get("error"), **{k: v for k, v in applied.items() if k != "ok"}}
    target["status"] = "approved"
    target["decided_at"] = utc_now_iso()
    save_proposals(instance, proposals)
    try:
        instance.append_log(
            "evolve_approve",
            f"id={key} kind={target.get('kind')} core={target.get('core')}",
            core=None,
            actor="librarian",
        )
    except Exception:
        pass
    return {"ok": True, "id": key, "status": "approved", "action": "approve", "kind": target.get("kind"), "result": applied}


def approve_pending(proposal_id: str, *, hermes_home: Optional[str | Path] = None, vault: Optional[ArchiveVault] = None) -> dict[str, Any]:
    return decide_pending(proposal_id, "approve", hermes_home=hermes_home, vault=vault)


def reject_pending(proposal_id: str, *, hermes_home: Optional[str | Path] = None, vault: Optional[ArchiveVault] = None) -> dict[str, Any]:
    return decide_pending(proposal_id, "reject", hermes_home=hermes_home, vault=vault)


# ---------------------------------------------------------------------------
# Evolve: safe auto actions + proposal generation
# ---------------------------------------------------------------------------

def _rel_parts(rel: str) -> tuple[str, str, str]:
    rel = str(rel).strip("/")
    parts = rel.split("/")
    if parts[0] == "cores" and len(parts) >= 5 and parts[2] == "wiki":
        return parts[1], parts[3], Path(parts[-1]).stem
    if parts[0] == "_core" and len(parts) >= 3:
        return "_core", parts[1], Path(parts[-1]).stem
    return "_core", "concepts", Path(rel).stem


def _append_link(body: str, target: str) -> str:
    link = f"[[{target}]]"
    if link in body or f"[[{target}|" in body:
        return body
    cleaned = body.rstrip()
    if re.search(r"(?m)^##\s+Links\s*$", cleaned):
        return cleaned + f"\n- {link}\n"
    return cleaned + f"\n\n## Links\n\n- {link}\n"


def _mentions_node(body: str, other_path: str, other_title: str) -> bool:
    text = body.lower()
    title = str(other_title or "").strip().lower()
    stem = Path(other_path).stem.lower()
    if len(title) >= 3 and re.search(rf"(?<![a-z0-9а-яё]){re.escape(title)}(?![a-z0-9а-яё])", text):
        return True
    if len(stem) >= 4 and re.search(rf"(?<![a-z0-9_-]){re.escape(stem)}(?![a-z0-9_-])", text):
        return True
    return False


def _auto_link_orphans(
    instance: ArchiveVault,
    targets: list[str],
    *,
    proposals_created: list[dict[str, Any]],
) -> dict[str, Any]:
    linked: list[dict[str, Any]] = []
    skipped_reviewed: list[dict[str, Any]] = []
    all_meta = instance.index.all_note_meta(include_system=False)
    by_core: dict[str, list[dict[str, Any]]] = {}
    for item in all_meta:
        path = str(item.get("path") or "")
        if Path(path).name in _SYSTEM_FILES or "/INDEX.md" in path:
            continue
        by_core.setdefault(str(item.get("core") or ""), []).append(item)
    for slug in targets:
        notes = by_core.get(slug, [])
        candidates = list(notes)
        if slug != "_core":
            candidates += [item for item in by_core.get("_core", []) if str(item.get("path", "")).startswith("_core/patterns/")]
        for note in notes:
            rel = str(note["path"])
            try:
                incoming = instance.index.incoming_links(rel)
                outgoing = instance.index.outgoing_links(rel)
            except Exception:
                continue
            if incoming or outgoing:
                continue
            try:
                meta, body, _file = _read_note(instance, rel)
            except Exception:
                continue
            if str(meta.get("status") or "").strip().lower() == "archived":
                continue
            match: Optional[dict[str, Any]] = None
            for other in candidates:
                if str(other["path"]) == rel:
                    continue
                if _mentions_node(body, str(other["path"]), str(other.get("title") or "")):
                    match = other
                    break
            if match is None:
                continue
            target_link = str(match["path"]).removesuffix(".md")
            new_body = _append_link(body, target_link)
            if new_body == body:
                continue
            if _is_reviewed(meta):
                proposal = propose(
                    instance,
                    "update_reviewed",
                    slug,
                    [rel],
                    "auto-link orphan would update a reviewed: true note",
                    preview_diff=f"+ [[{target_link}]]",
                    payload={"target": rel, "title": str(meta.get("title") or rel), "body": new_body},
                )
                proposals_created.append(proposal)
                skipped_reviewed.append({"path": rel, "target": target_link, "proposal_id": proposal.get("id")})
                continue
            applied = _write_preserved(
                instance,
                rel,
                meta,
                new_body,
                log_action="evolve_link",
                log_detail=f"{rel} -> {target_link}",
            )
            if applied.get("ok"):
                linked.append({"path": rel, "target": target_link})
                try:
                    instance.append_log(
                        "evolve_link",
                        f"path={rel} added=[[{target_link}]]",
                        core=None if slug == "_core" else slug,
                        actor="librarian",
                    )
                except Exception:
                    pass
    return {"linked": linked, "skipped_reviewed": skipped_reviewed}


def _promote_cross_core_gotchas(
    instance: ArchiveVault,
    proposals_created: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    all_meta = instance.index.all_note_meta(include_system=False)
    gotchas = [
        item
        for item in all_meta
        if str(item.get("type") or "").lower() == "gotcha"
        and "/wiki/gotchas/" in str(item.get("path") or "")
        and not item.get("reviewed")
    ]
    promoted: list[dict[str, Any]] = []
    used_slugs: set[str] = set()
    for i in range(len(gotchas)):
        for j in range(i + 1, len(gotchas)):
            a = gotchas[i]
            b = gotchas[j]
            if a.get("core") == b.get("core"):
                continue
            title_a = str(a.get("title") or Path(str(a["path"])).stem)
            title_b = str(b.get("title") or Path(str(b["path"])).stem)
            ratio = difflib.SequenceMatcher(None, title_a.lower(), title_b.lower()).ratio()
            if ratio < 0.72 and title_a.lower() not in title_b.lower() and title_b.lower() not in title_a.lower():
                continue
            pattern_slug = ("cross-core-" + slugify(title_a))[:70].strip("-") or "cross-core-gotcha"
            if pattern_slug in used_slugs:
                continue
            used_slugs.add(pattern_slug)
            rel = f"_core/patterns/{pattern_slug}.md"
            target = instance.root / rel
            if target.is_file():
                existing_meta, _ = parse_frontmatter(target.read_text(encoding="utf-8", errors="replace"))
                if _is_reviewed(existing_meta):
                    continue
            body_lines = [
                f"# Cross-project gotcha: {title_a}",
                "",
                "Shared pitfall observed in multiple sub-cores (draft, reviewed: false).",
                "",
                f"- [[{str(a['path'])[:-3]}|{a.get('core')}: {title_a}]]",
                f"- [[{str(b['path'])[:-3]}|{b.get('core')}: {title_b}]]",
                "",
                "## Sources",
                "",
                f"- `{a['path']}` — {title_a}",
                f"- `{b['path']}` — {title_b}",
            ]
            result = service.archive_upsert_note(
                core="_core",
                category="patterns",
                slug=pattern_slug,
                title=f"Cross-project gotcha: {title_a}",
                body="\n".join(body_lines),
                tags=["cross-project", "gotcha", "auto"],
                links=[str(a["path"])[:-3], str(b["path"])[:-3]],
                reviewed=False,
                force=False,
                vault=instance,
            )
            if result.get("ok"):
                promoted.append(
                    {
                        "path": result.get("path") or rel,
                        "sources": [a["path"], b["path"]],
                        "status": result.get("status"),
                    }
                )
                try:
                    instance.append_log(
                        "evolve_promote_gotcha",
                        f"pattern={result.get('path') or rel} sources={a['path']},{b['path']}",
                        core=None,
                        actor="librarian",
                    )
                except Exception:
                    pass
    return promoted


def _propose_risky(
    instance: ArchiveVault,
    targets: list[str],
    *,
    heal: dict[str, Any],
    use_llm: bool,
    aux_call: Any,
    proposals_created: list[dict[str, Any]],
) -> None:
    all_meta = instance.index.all_note_meta(include_system=False)
    by_core: dict[str, list[dict[str, Any]]] = {}
    for item in all_meta:
        path = str(item.get("path") or "")
        if Path(path).name in _SYSTEM_FILES or "/INDEX.md" in path:
            continue
        by_core.setdefault(str(item.get("core") or ""), []).append(item)

    for slug in targets:
        notes = by_core.get(slug, [])
        # Duplicate merge proposals (same normalized title / same slug).
        by_title: dict[str, list[dict[str, Any]]] = {}
        for note in notes:
            norm = re.sub(r"[^a-z0-9а-яё]+", "", str(note.get("title") or Path(note["path"]).stem).lower())
            if norm:
                by_title.setdefault(norm, []).append(note)
        for group in by_title.values():
            if len(group) < 2:
                continue
            paths = sorted(str(item["path"]) for item in group)
            for duplicate in paths[1:]:
                proposal = propose(
                    instance,
                    "merge_duplicate",
                    slug,
                    [paths[0], duplicate],
                    f"duplicate titles: {group[0].get('title') or ''}",
                    preview_diff=f"merge `{duplicate}` into `{paths[0]}` and trash duplicate",
                    payload={"primary": paths[0], "duplicate": duplicate},
                )
                proposals_created.append(proposal)
        by_slug: dict[str, list[dict[str, Any]]] = {}
        for note in notes:
            by_slug.setdefault(Path(str(note["path"])).stem, []).append(note)
        for stem_slug, group in by_slug.items():
            if len(group) < 2:
                continue
            paths = sorted(str(item["path"]) for item in group)
            for duplicate in paths[1:]:
                proposal = propose(
                    instance,
                    "merge_duplicate",
                    slug,
                    [paths[0], duplicate],
                    f"same slug: {stem_slug}",
                    preview_diff=f"merge `{duplicate}` into `{paths[0]}` and trash duplicate",
                    payload={"primary": paths[0], "duplicate": duplicate},
                )
                proposals_created.append(proposal)
        # Archived nodes -> propose trash (risky; never automatic).
        for note in notes:
            rel = str(note["path"])
            try:
                meta, _body, _file = _read_note(instance, rel)
            except Exception:
                continue
            if str(meta.get("status") or "").strip().lower() == "archived" and not _is_reviewed(meta):
                proposal = propose(
                    instance,
                    "archive_to_trash",
                    slug,
                    [rel],
                    "archived/dead node can be moved to .trash",
                    preview_diff=f"move `{rel}` to .trash",
                    payload={"target": rel},
                )
                proposals_created.append(proposal)
        # Reviewed auto-generated cards that skipped refresh during self-heal.
        heal_core = heal.get(slug) if isinstance(heal.get(slug), dict) else {}
        if heal_core.get("changed") and slug != "_core":
            for note in notes:
                rel = str(note["path"])
                if not note.get("reviewed") or not note.get("auto_generated"):
                    continue
                proposal = propose(
                    instance,
                    "update_reviewed",
                    slug,
                    [rel],
                    "auto-generated reviewed: true card needs refresh after project change",
                    preview_diff=f"refresh auto card metadata `{rel}` (reviewed stays true)",
                    payload={"target": rel, "refresh_auto": True, "commit": str(heal_core.get("commit") or "")},
                )
                proposals_created.append(proposal)
        # Oversized core recommendation.
        if len(notes) > 60:
            index_rel = f"{slug}/INDEX.md" if slug == "_core" else f"cores/{slug}/INDEX.md"
            proposal = propose(
                instance,
                "split_core",
                slug,
                [index_rel],
                f"core has {len(notes)} notes (> 60); consider splitting",
                preview_diff="recommend splitting into smaller sub-cores",
                payload={"notes": len(notes), "limit": 60},
            )
            proposals_created.append(proposal)
        # Optional LLM contradiction proposals.
        if use_llm:
            report = None
            try:
                from archive import librarian

                report = librarian.run_lint(core=slug, use_llm=True, hermes_home=None, vault=instance, aux_call=aux_call)
            except Exception:
                report = None
            if isinstance(report, dict):
                for core_report in (report.get("cores") or {}).values():
                    for issue in core_report.get("issues") or []:
                        if issue.get("type") != "contradiction":
                            continue
                        path_a = str(issue.get("path") or "")
                        path_b = str(issue.get("other") or "")
                        if not path_a or not path_b:
                            continue
                        proposal = propose(
                            instance,
                            "resolve_conflict",
                            slug,
                            [path_a, path_b],
                            str(issue.get("reason") or "possible contradiction between notes"),
                            preview_diff=f"resolve contradiction between `{path_a}` and `{path_b}`",
                            payload={"a": path_a, "b": path_b},
                        )
                        proposals_created.append(proposal)


def run_evolve(
    scope: Optional[str] = "all",
    *,
    use_llm: bool = False,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
    aux_call: Any = None,
) -> dict[str, Any]:
    """Run safe evolution actions immediately and queue risky proposals."""
    instance = _vault(hermes_home, vault)
    instance.index.ensure_current()
    raw_scope = str(scope or "all").strip()
    if raw_scope in {"", "all", "--all", "*"}:
        target_slugs: list[str] = ["_core"]
        for slug in sorted(instance.registry_rows()):
            if slug not in target_slugs:
                target_slugs.append(slug)
        all_scope = True
    else:
        try:
            slug = validate_slug(raw_scope)
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        if slug != "_core" and slug not in instance.registry_rows() and not instance.core_exists(slug):
            return {"ok": False, "error": f"core not found: {slug}"}
        target_slugs = [slug]
        all_scope = False

    # 1. Structural self-heal (git HEAD / files vs .scan_cache.json), 0 LLM tokens.
    heal: dict[str, Any] = {}
    try:
        if all_scope:
            heal = onboard.self_heal_projects(hermes_home=hermes_home, vault=instance)
        else:
            heal = {
                slug: onboard.self_heal_project(slug, hermes_home=hermes_home, vault=instance)
                for slug in target_slugs
                if slug != "_core"
            }
    except Exception as exc:
        heal = {"error": str(exc)}

    # 2. Safe deterministic orphan linking + cross-project gotcha promotion.
    proposals_created: list[dict[str, Any]] = []
    link_result = _auto_link_orphans(instance, target_slugs, proposals_created=proposals_created)
    promoted = _promote_cross_core_gotchas(instance, proposals_created)

    # 3. Sync INDEX.md for each existing project core.
    synced: list[str] = []
    for slug in target_slugs:
        if slug == "_core":
            continue
        try:
            instance.refresh_core_index(slug)
            stats = instance.index.core_stats().get(slug, {})
            instance.update_core_registry(slug, notes_count=int(stats.get("notes") or 0))
            synced.append(slug)
        except Exception:
            continue

    # 4. Risky actions -> pending proposal queue.
    _propose_risky(
        instance,
        target_slugs,
        heal=heal,
        use_llm=bool(use_llm),
        aux_call=aux_call,
        proposals_created=proposals_created,
    )
    created_count = sum(1 for item in proposals_created if item.get("created"))
    pending = list_pending(instance)
    try:
        instance.append_log(
            "evolve",
            detail=(
                f"scope={raw_scope} cores={','.join(target_slugs)} self_heal={sum(1 for v in heal.values() if isinstance(v, dict) and v.get('changed'))} "
                f"linked={len(link_result.get('linked') or [])} promoted={len(promoted)} "
                f"proposals_new={created_count} pending={pending.get('pending_count', 0)}"
            ),
            core=None,
            actor="librarian",
        )
    except Exception:
        pass
    return {
        "ok": True,
        "status": "done",
        "scope": "all" if all_scope else target_slugs[0],
        "cores": target_slugs,
        "self_heal": heal,
        "linked": link_result.get("linked") or [],
        "skipped_reviewed": link_result.get("skipped_reviewed") or [],
        "promoted_patterns": promoted,
        "synced_index": synced,
        "proposals_created": [item for item in proposals_created if item.get("created")],
        "proposals_reused": [item for item in proposals_created if not item.get("created")],
        "pending_count": pending.get("pending_count", 0),
        "pending": pending.get("proposals") or [],
    }
