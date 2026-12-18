"""Surface-independent text for the ``/archive`` slash command."""

from __future__ import annotations

import contextlib
import os
import shlex
from pathlib import Path
from typing import Any, Optional

from archive import librarian, onboard, session_overlay
from archive.resolve import architecture_status, resolve_active_core
from archive.vault import ArchiveVault, validate_slug

HELP_TEXT = """Archive commands:
  /archive status [slug]              — cores, active core, architecture freshness, notes/links, Librarian state
  /archive scan [path|slug] [--force] — deterministic project onboarding (ARCHITECTURE.md + core cards)
  /archive ingest [slug|session_id]   — Librarian ingest: compile session/raw into knowledge cards
  /archive lint [slug|--all] [--fix-index] [--llm] — graph review: broken links, orphans, duplicates, stale architecture
  /archive save <title>               — file back the last assistant answer into the active core
  /archive fileback <title>           — alias for /archive save
  /archive evolve [slug|--all]        — safe graph evolution (self-heal, orphan links, cross-core patterns) + pending proposals
  /archive pending [list | approve <id|all> | reject <id|all>] — review pending graph proposals"""

STAGE4_MESSAGE = "Archive {subcommand} is available in Stage 4 (Librarian)."


def _split_args(args: str) -> list[str]:
    """Split args while preserving Windows backslash paths."""
    tokens = shlex.split(args or "", posix=(os.name != "nt"))
    cleaned: list[str] = []
    for token in tokens:
        if len(token) >= 2 and token[0] == token[-1] and token[0] in {"'", '"'}:
            token = token[1:-1]
        cleaned.append(token)
    return cleaned


def _vault(hermes_home: Optional[str | Path], vault: Optional[ArchiveVault]) -> ArchiveVault:
    instance = vault or ArchiveVault(hermes_home=hermes_home)
    instance.init()
    return instance


def _core_names(instance: ArchiveVault, stats: dict[str, dict[str, int]]) -> list[str]:
    names = set(instance.registry_rows()) | set(stats)
    if (instance.root / "cores").is_dir():
        names.update(
            path.name for path in (instance.root / "cores").iterdir() if path.is_dir() and (path / "INDEX.md").exists()
        )
    names.discard("_core")
    return sorted(names)


def _librarian_status_line(hermes_home: Optional[str | Path]) -> str:
    try:
        status = librarian.get_runner(hermes_home).status()
        ingest_job = status.get("last_ingest") or {}
        lint_job = status.get("last_lint") or {}
        report = status.get("last_report") or {}
        ingest_text = (
            f"{ingest_job.get('status')} (created={((ingest_job.get('result') or {}).get('created', 0))}, "
            f"updated={((ingest_job.get('result') or {}).get('updated', 0))})"
            if ingest_job
            else "none"
        )
        lint_text = (
            f"{lint_job.get('status')} (issues={report.get('total_issues', '-')})"
            if lint_job
            else "none"
        )
        return f"Librarian: active={status.get('active_count', 0)}, last_ingest={ingest_text}, last_lint={lint_text}"
    except Exception:
        return "Librarian: idle"


def run_status(
    *,
    slug: Optional[str] = None,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> str:
    instance = _vault(hermes_home, vault)
    instance.index.ensure_current()
    registry = instance.registry_rows()
    stats = instance.index.core_stats()
    active = resolve_active_core(
        session_id=session_id,
        hermes_home=hermes_home,
        vault=instance,
        cwd=cwd,
        git_repo_root=git_repo_root,
    )
    names = _core_names(instance, stats)
    selected: Optional[str] = None
    if slug:
        try:
            selected = validate_slug(slug)
        except ValueError:
            return f"Invalid core slug: {slug}"
        if selected not in names:
            return f"Core not found: {selected}"
    lines = ["Archive status"]
    if active:
        active_name = next((item for item in names if item == active.get("slug")), None)
        if active_name:
            item_stats = stats.get(active_name, {})
            lines.append(
                f"Active core: {active_name} — architecture: {active.get('architecture_status', 'missing')}, "
                f"notes: {int(item_stats.get('notes') or 0)}, links: {int(item_stats.get('links') or 0)}"
            )
        else:
            lines.append(f"Active core: {active.get('slug')} (not onboarded yet)")
            if active.get("hint"):
                lines.append(active["hint"])
    else:
        lines.append("Active core: none")
    if not names:
        lines.append("No Archive cores yet. Run /archive scan <path> to create one.")
        lines.append(_librarian_status_line(hermes_home))
        return "\n".join(lines)
    lines.append("Cores:")
    for name in names:
        if selected and name != selected:
            continue
        row = registry.get(name, {})
        item_stats = stats.get(name, {})
        root = row.get("root") or ""
        if root:
            freshness = architecture_status(root, instance, name)
        else:
            arch = row.get("architecture") or ""
            freshness = "up to date" if arch and Path(arch).is_file() else "missing"
        marker = "*" if active and active.get("slug") == name else " "
        lines.append(
            f" {marker} {name}: notes={int(item_stats.get('notes') or 0)}, "
            f"links={int(item_stats.get('links') or 0)}, architecture={freshness}"
        )
    lines.append(_librarian_status_line(hermes_home))
    return "\n".join(lines)


def _scan_root_for_token(instance: ArchiveVault, token: str) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """Return ``(root_path, slug, error)`` for a path-or-slug scan argument."""
    candidate = Path(token).expanduser()
    if candidate.is_dir():
        return str(candidate), None, None
    registry = instance.registry_rows()
    slug = token.strip().lower()
    row = registry.get(slug)
    if row and row.get("root") and Path(row["root"]).expanduser().is_dir():
        return str(row["root"]), slug, None
    return None, None, f"Not a directory or known core slug: {token}"


def run_scan(
    tokens: list[str],
    *,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> str:
    instance = _vault(hermes_home, vault)
    force = False
    positionals: list[str] = []
    for token in tokens:
        if token == "--force":
            force = True
        elif token.startswith("--"):
            return f"Unknown option: {token}"
        else:
            positionals.append(token)
    if len(positionals) > 1:
        return "Usage: /archive scan [path|slug] [--force]"
    root_path: Optional[str] = None
    slug: Optional[str] = None
    if positionals:
        root_path, slug, error = _scan_root_for_token(instance, positionals[0])
        if error:
            return error
        if slug is None:
            slug = None
    result = onboard.scan_project(
        root_path,
        slug=slug,
        force=force,
        session_id=session_id,
        cwd=cwd,
        git_repo_root=git_repo_root,
        hermes_home=hermes_home,
        vault=instance,
    )
    if not result.get("ok"):
        return f"Archive scan failed: {result.get('error') or 'unknown error'}"
    lines = [
        f"Archive scan: {result.get('status')} — core {result.get('slug')}",
        f"ARCHITECTURE.md: {result.get('architecture_path')}",
        f"Core: {result.get('core_dir')}",
        f"Cards: {result.get('cards_created', 0)} created, {result.get('cards_updated', 0)} updated, "
        f"{result.get('cards_unchanged', 0)} unchanged, {result.get('cards_skipped', 0)} skipped",
        f"Notes: {result.get('notes_total', 0)}, links: {result.get('links_total', 0)}",
    ]
    if result.get("hint"):
        lines.append(f"Hint: {result['hint']}")
    return "\n".join(lines)


def _last_assistant_text(session_id: str, hermes_home: Optional[str | Path]) -> str:
    if not session_id:
        return ""
    db = session_overlay._open_db(hermes_home)
    if db is None:
        return ""
    try:
        messages = session_overlay._safe_messages(db, session_id)
    finally:
        with contextlib.suppress(Exception):
            db.close()
    for message in reversed(messages):
        if message.get("role") != "assistant":
            continue
        text = session_overlay._message_text(message)
        if text:
            return text
    return ""


def run_ingest_command(
    tokens: list[str],
    *,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> str:
    instance = _vault(hermes_home, vault)
    known = set(instance.registry_rows())
    if (instance.root / "cores").is_dir():
        known.update(path.name for path in (instance.root / "cores").iterdir() if path.is_dir() and (path / "INDEX.md").is_file())
    core: Optional[str] = None
    sid: Optional[str] = session_id
    use_raw = True
    for token in tokens:
        if token == "--no-raw":
            use_raw = False
            continue
        if token.startswith("--"):
            return f"Unknown option: {token}"
        if core is None and token in known:
            core = token
        elif sid == session_id and (core is not None or token not in known):
            sid = token
        else:
            return "Usage: /archive ingest [slug|session_id]"
    result = librarian.run_ingest(
        core=core,
        session_id=sid or None,
        cwd=cwd,
        git_repo_root=git_repo_root,
        hermes_home=hermes_home,
        vault=instance,
        source="slash",
        use_raw=use_raw,
    )
    if not result.get("ok"):
        return f"Archive ingest failed: {result.get('error') or 'unknown error'}"
    lines = [
        f"Archive ingest: core={result.get('core') or '-'} status={result.get('status')} "
        f"created={result.get('created', 0)} updated={result.get('updated', 0)} "
        f"skipped={result.get('skipped', 0)} blocked={result.get('blocked', 0)} raw={result.get('raw_files', 0)}"
    ]
    for card in (result.get("cards") or [])[:8]:
        path = card.get("path") or ""
        status = card.get("status") or "ok"
        title = card.get("title") or Path(path).stem or ""
        lines.append(f" - {status}: {title} -> {path}" if path else f" - {status}: {title}")
    return "\n".join(lines)


def run_lint_command(
    tokens: list[str],
    *,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> str:
    all_cores = False
    fix_index = False
    use_llm = False
    positionals: list[str] = []
    for token in tokens:
        if token == "--all":
            all_cores = True
        elif token == "--fix-index":
            fix_index = True
        elif token in ("--llm", "--use-llm"):
            use_llm = True
        elif token.startswith("--"):
            return f"Unknown option: {token}"
        else:
            positionals.append(token)
    if len(positionals) > 1:
        return "Usage: /archive lint [slug|--all] [--fix-index] [--llm]"
    core = None
    if positionals:
        try:
            core = validate_slug(positionals[0])
        except ValueError as exc:
            return f"Invalid core slug: {exc}"
        if all_cores:
            return "Use either a slug or --all, not both"
    result = librarian.run_lint(
        core=core,
        all_cores=all_cores,
        fix_index=fix_index,
        use_llm=use_llm,
        hermes_home=hermes_home,
        vault=vault,
    )
    if not result.get("ok"):
        return f"Archive lint failed: {result.get('error') or 'unknown error'}"
    lines = [
        f"Archive lint: scope={result.get('scope')} issues={result.get('total_issues', 0)} "
        f"fixed_index={result.get('fixed_index', False)} llm={result.get('llm_used', False)}"
    ]
    for core_slug, report in (result.get("cores") or {}).items():
        counts = report.get("counts") or {}
        summary = ", ".join(f"{key}={counts[key]}" for key in sorted(counts) if counts[key])
        lines.append(f" {core_slug}: {report.get('total_issues', 0)} issues" + (f" ({summary})" if summary else ""))
        shown = 0
        for issue in report.get("issues") or []:
            if shown >= 8:
                lines.append(f"   … +{len(report.get('issues') or []) - shown} more")
                break
            path = issue.get("target") or issue.get("path") or ""
            extra = issue.get("message") or issue.get("reason") or issue.get("target") or ""
            lines.append(f"   - {issue.get('type')}: {path}" + (f" ({extra})" if extra and extra != path else ""))
            shown += 1
    if result.get("report_path"):
        lines.append(f" Report: {result['report_path']}")
    return "\n".join(lines)


def run_save_command(
    tokens: list[str],
    *,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> str:
    raw = " ".join(str(token) for token in tokens).strip()
    if not raw:
        return "Usage: /archive save <title> [| <content>]"
    if "|" in raw:
        title_text, content_text = raw.split("|", 1)
        title_text = title_text.strip()
        content_text = content_text.strip()
    else:
        title_text = raw
        content_text = _last_assistant_text(str(session_id or ""), hermes_home)
    if not title_text:
        return "Usage: /archive save <title> [| <content>]"
    if not content_text:
        return "Archive save: no assistant answer in the current session and no inline content after '|'"
    result = librarian.run_file_back(
        title_text,
        content_text,
        category="concepts",
        source_session=session_id,
        session_id=session_id,
        cwd=cwd,
        hermes_home=hermes_home,
        vault=vault,
    )
    if not result.get("ok"):
        return f"Archive save failed: {result.get('error') or result.get('status') or 'unknown error'}"
    return (
        f"Archive save: {result.get('status')} core={result.get('core')} path={result.get('path')} "
        f"title={result.get('title')}"
    )


def run_evolve_command(
    tokens: list[str],
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> str:
    scope = "all"
    positionals: list[str] = []
    for token in tokens:
        if token == "--all":
            scope = "all"
        elif token.startswith("--"):
            return f"Unknown option: {token}"
        else:
            positionals.append(token)
    if len(positionals) > 1:
        return "Usage: /archive evolve [slug|--all]"
    if positionals:
        try:
            scope = validate_slug(positionals[0])
        except ValueError as exc:
            return f"Invalid core slug: {exc}"
    result = librarian.run_evolve(scope, hermes_home=hermes_home, vault=vault)
    if not result.get("ok"):
        return f"Archive evolve failed: {result.get('error') or 'unknown error'}"
    lines = [
        f"Archive evolve: scope={result.get('scope')} linked={len(result.get('linked') or [])} "
        f"promoted={len(result.get('promoted_patterns') or [])} "
        f"proposals_new={len(result.get('proposals_created') or [])} pending={result.get('pending_count', 0)}"
    ]
    healed = [
        f"{slug}:{item.get('status')}"
        for slug, item in (result.get("self_heal") or {}).items()
        if isinstance(item, dict) and item.get("changed")
    ]
    if healed:
        lines.append(" self-heal: " + ", ".join(healed))
    for item in (result.get("linked") or [])[:8]:
        lines.append(f" - linked: {item.get('path')} -> {item.get('target')}")
    for item in (result.get("promoted_patterns") or [])[:5]:
        lines.append(f" - promoted: {item.get('path')}")
    for proposal in (result.get("proposals_created") or [])[:8]:
        lines.append(f" - proposal {proposal.get('id')}: {proposal.get('kind')} ({proposal.get('reason')})")
    return "\n".join(lines)


def run_pending_command(
    tokens: list[str],
    *,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> str:
    args = [str(token) for token in tokens if str(token).strip()]
    action = args[0].lower() if args else "list"
    instance = _vault(hermes_home, vault)
    if action == "list":
        include_all = "--all" in args[1:]
        data = librarian.list_pending(include_all=include_all, hermes_home=hermes_home, vault=instance)
        proposals = data.get("proposals") or []
        lines = [f"Archive pending: {len(proposals)}" + (" (all)" if include_all else " pending")]
        if not proposals:
            lines.append("No pending proposals.")
        for item in proposals[:20]:
            paths = ", ".join(str(p) for p in (item.get("target_paths") or [])[:4])
            lines.append(
                f" - {item.get('id')} [{item.get('status')}] {item.get('kind')} core={item.get('core')} "
                f"targets={paths} reason={item.get('reason')}"
            )
        return "\n".join(lines)
    if action not in {"approve", "reject"}:
        return "Usage: /archive pending [list | approve <id|all> | reject <id|all>]"
    if len(args) < 2:
        return f"Usage: /archive pending {action} <id|all>"
    target_id = args[1]
    if target_id == "all":
        data = librarian.decide_pending("all", action, hermes_home=hermes_home, vault=instance)
        if not data.get("ok"):
            return f"Archive pending {action} failed: {data.get('error') or 'unknown error'}"
        results = data.get("results") or []
        lines = [f"Archive pending {action}: count={len(results)}"]
        for item in results:
            lines.append(f" - {item.get('id')}: {'ok' if item.get('ok') else 'error: ' + str(item.get('error'))}")
        return "\n".join(lines)
    data = librarian.decide_pending(target_id, action, hermes_home=hermes_home, vault=instance)
    if not data.get("ok"):
        return f"Archive pending {action} failed: {data.get('error') or data.get('status') or 'unknown error'}"
    return f"Archive pending {action}: {data.get('id')} -> {data.get('status')}"


def run_archive_command(
    args: str = "",
    *,
    session_id: Optional[str] = None,
    cwd: Optional[str] = None,
    git_repo_root: Optional[str] = None,
    hermes_home: Optional[str | Path] = None,
    vault: Optional[ArchiveVault] = None,
) -> str:
    """Entry point for CLI / gateway / desktop slash surfaces."""
    try:
        tokens = _split_args(args or "")
    except ValueError as exc:
        return f"Invalid /archive arguments: {exc}"
    if not tokens:
        return HELP_TEXT
    subcommand = tokens[0].lower()
    rest = tokens[1:]
    if subcommand in ("help", "--help", "-h"):
        return HELP_TEXT
    if subcommand == "status":
        if len(rest) > 1:
            return "Usage: /archive status [slug]"
        return run_status(
            slug=rest[0] if rest else None,
            session_id=session_id,
            cwd=cwd,
            git_repo_root=git_repo_root,
            hermes_home=hermes_home,
            vault=vault,
        )
    if subcommand == "scan":
        return run_scan(
            rest,
            session_id=session_id,
            cwd=cwd,
            git_repo_root=git_repo_root,
            hermes_home=hermes_home,
            vault=vault,
        )
    if subcommand == "ingest":
        return run_ingest_command(
            rest,
            session_id=session_id,
            cwd=cwd,
            git_repo_root=git_repo_root,
            hermes_home=hermes_home,
            vault=vault,
        )
    if subcommand == "lint":
        return run_lint_command(
            rest,
            session_id=session_id,
            cwd=cwd,
            git_repo_root=git_repo_root,
            hermes_home=hermes_home,
            vault=vault,
        )
    if subcommand in ("save", "fileback"):
        return run_save_command(
            rest,
            session_id=session_id,
            cwd=cwd,
            git_repo_root=git_repo_root,
            hermes_home=hermes_home,
            vault=vault,
        )
    if subcommand == "evolve":
        return run_evolve_command(rest, hermes_home=hermes_home, vault=vault)
    if subcommand == "pending":
        return run_pending_command(rest, hermes_home=hermes_home, vault=vault)
    return f"Unknown /archive subcommand: {subcommand}\n{HELP_TEXT}"
