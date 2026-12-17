"""Surface-independent text for the ``/archive`` slash command."""

from __future__ import annotations

import os
import shlex
from pathlib import Path
from typing import Any, Optional

from archive import onboard
from archive.resolve import architecture_status, resolve_active_core
from archive.vault import ArchiveVault, validate_slug

HELP_TEXT = """Archive commands:
  /archive status [slug]              — cores, active core, architecture freshness, notes and links
  /archive scan [path|slug] [--force] — deterministic project onboarding (ARCHITECTURE.md + core cards)
  /archive ingest                     — Librarian ingest (available in Stage 4)
  /archive lint                       — Librarian lint (available in Stage 4)"""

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
    if subcommand in ("ingest", "lint"):
        return STAGE4_MESSAGE.format(subcommand=subcommand)
    return f"Unknown /archive subcommand: {subcommand}\n{HELP_TEXT}"
