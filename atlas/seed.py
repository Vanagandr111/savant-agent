"""Seed the live Atlas vault from website/docs with the Savant Agent brand.

The script cleans the target vault (including .trash/), converts every
Markdown/MDX documentation page into an Atlas note with clean frontmatter,
turns internal relative links into wikilinks, rebrands Hermes prose to
Savant Agent while protecting code and technical identifiers, and rebuilds
INDEX.md plus the SQLite FTS5 index.
"""

from __future__ import annotations

import argparse
import json
import os
import posixpath
import threading
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from atlas.secrets import guard_secrets, mask_secrets
from atlas.service import UPSERT_CATEGORIES
from atlas.vault import AtlasVault, dump_frontmatter, parse_frontmatter, utc_now_iso

def _default_root() -> Path:
    """The vault root: ``$HERMES_HOME/atlas`` when the caller names a home, else the Savant install.

    Reading only ``LOCALAPPDATA`` made an isolated ``SAVANT_HOME`` seed the live install instead, so a
    smoke test that believed it was isolated rewrote the user's vault.
    """
    home = os.environ.get("HERMES_HOME", "").strip()
    if home:
        return Path(os.path.expandvars(os.path.expanduser(home))) / "atlas"
    base = os.environ.get("LOCALAPPDATA", "").strip() or str(Path.home() / "AppData" / "Local")
    return Path(base) / "Savant" / "home" / "atlas"


DEFAULT_ROOT = _default_root()
DEFAULT_DOCS = REPO_ROOT / "website" / "docs"

CORE_NAMES = {
    "_core": "Main core",
    "getting-started": "Getting started",
    "user-guide": "User guide",
    "skills": "Skills",
    "developer-guide": "Developer guide",
    "reference": "Reference",
}

# Pages that form the _core overview instead of staying in their sub-core.
CORE_OVERRIDES = {
    "getting-started/quickstart.md": ("_core", "patterns"),
    "developer-guide/architecture.md": ("_core", "patterns"),
    "developer-guide/agent-loop.md": ("_core", "patterns"),
}

PROTECT_RE = re.compile(
    r"```.*?```|~~~.*?~~~|`[^`\n]+`|https?://[^\s)\]>\"']+|\bHERMES_[A-Z0-9_]+\b|\bhermes_[a-z0-9_]+\b",
    re.DOTALL,
)
TAG_RE = re.compile(r"</?[A-Za-z][^>]*>", re.DOTALL)
LINK_RE = re.compile(r"(?<!!)\[([^\]]+)\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
WIKILINK_RE = re.compile(r"\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]")


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug or "note"


def core_for(rel: str) -> tuple[str, str]:
    """Return (core slug, category) for one documentation path."""
    if rel in CORE_OVERRIDES:
        return CORE_OVERRIDES[rel]
    if rel in {"index.mdx", "user-stories.mdx"}:
        return "_core", "patterns"
    first = rel.split("/", 1)[0]
    if first in {"getting-started", "guides", "integrations"}:
        return "getting-started", category_for(rel)
    if first == "developer-guide":
        return "developer-guide", category_for(rel)
    if first == "reference":
        return "reference", category_for(rel)
    if rel.startswith("user-guide/skills/"):
        return "skills", category_for(rel)
    return "user-guide", category_for(rel)


def category_for(rel: str) -> str:
    lowered = rel.lower()
    if any(word in lowered for word in ("troubleshoot", "faq", "recovery", "gotcha", "error", "migrate")):
        return "gotchas"
    if any(word in lowered for word in ("architecture", "internals", "contract", "design", "plugin", "provider")):
        return "decisions"
    if rel.startswith("reference/"):
        return "entities"
    return "concepts"


def strip_mdx(text: str) -> str:
    text = text.replace("\r\n", "\n")
    text = re.sub(r"^---\s*\n.*?\n---+\s*\n?", "", text, count=1, flags=re.DOTALL)
    text = re.sub(r"<!--.*?-->", "", text, flags=re.DOTALL)
    text = re.sub(r"<head>.*?</head>", "", text, flags=re.DOTALL)
    text = re.sub(r"^\s*(?:import|export)\s+.*$", "", text, flags=re.MULTILINE)
    text = re.sub(r"\{/\*.*?\*/\}", "", text, flags=re.DOTALL)

    def drop_tag(match: re.Match[str]) -> str:
        tag = match.group(0)
        if re.match(r"<(?:https?://|mailto:)", tag):
            return tag
        return ""

    text = TAG_RE.sub(drop_tag, text)
    text = re.sub(r"^\s*:::.*$", "", text, flags=re.MULTILINE)
    text = re.sub(r"^\s*\{%.*?%\}\s*$", "", text, flags=re.MULTILINE)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip() + "\n"


def rebrand(text: str) -> str:
    saved: list[str] = []

    def protect(match: re.Match[str]) -> str:
        saved.append(match.group(0))
        return f"\x00{len(saved) - 1}\x00"

    protected = PROTECT_RE.sub(protect, text)
    protected = re.sub(r"Hermes\s+Agent", "Savant Agent", protected)
    protected = re.sub(r"Hermes\s+agent", "Savant Agent", protected)
    protected = protected.replace("Hermes", "Savant Agent")
    protected = protected.replace("Гермес", "Савант Агент")
    protected = protected.replace("ГЕРМЕС", "САВАНТ АГЕНТ")

    def restore(match: re.Match[str]) -> str:
        return saved[int(match.group(1))]

    return re.sub(r"\x00(\d+)\x00", restore, protected)


def existing_title(raw: str, fallback: str) -> str:
    if raw.startswith("---"):
        end = raw.find("\n---", 3)
        if end != -1:
            fm, _ = parse_frontmatter(raw)
            title = str(fm.get("title") or "").strip()
            if title:
                return title
    heading = re.search(r"^#\s+(.+)$", raw, flags=re.MULTILINE)
    if heading:
        return re.sub(r"[`*_]", "", heading.group(1)).strip()
    return fallback.replace("-", " ").title()


def resolve_target(src_rel: str, href: str, known: set[str]) -> str | None:
    target = href.split("#", 1)[0].strip()
    if not target or target.startswith(("http://", "https://", "mailto:", "tel:")):
        return None
    if target.startswith("/"):
        base = target.lstrip("/")
    else:
        base = posixpath.normpath(posixpath.join(posixpath.dirname(src_rel), target))
    candidates = [base]
    if not posixpath.splitext(base)[1]:
        candidates.extend([f"{base}.md", f"{base}.mdx", f"{base}/index.md", f"{base}/index.mdx"])
    for candidate in candidates:
        if candidate in known:
            return candidate
    return None


def convert_links(text: str, src_rel: str, source_to_atlas: dict[str, str], known: set[str]) -> str:
    def replace(match: re.Match[str]) -> str:
        label, href = match.group(1), match.group(2)
        target = resolve_target(src_rel, href, known)
        if target is None:
            return match.group(0)
        atlas_rel = source_to_atlas[target]
        return f"[[{atlas_rel.removesuffix('.md')}|{label}]]"

    return LINK_RE.sub(replace, text)


def git_commit() -> str:
    try:
        return subprocess.check_output(
            ["git", "-C", str(REPO_ROOT), "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL
        ).strip()
    except Exception:
        return ""


def clean_root(root: Path) -> None:
    if root.exists():
        shutil.rmtree(root)
    root.mkdir(parents=True, exist_ok=True)


def build_entries(docs_root: Path) -> tuple[dict[str, dict[str, Any]], dict[str, list[str]]]:
    files = sorted(path for path in docs_root.rglob("*") if path.suffix in {".md", ".mdx"})
    entries: dict[str, dict[str, Any]] = {}
    used_paths: set[str] = set()
    by_core: dict[str, list[str]] = {}

    for path in files:
        rel = path.relative_to(docs_root).as_posix()
        raw = path.read_text(encoding="utf-8", errors="replace")
        title = rebrand(existing_title(raw, path.stem))
        core, category = core_for(rel)
        base_slug = slugify(rel.rsplit(".", 1)[0])
        slug = base_slug
        counter = 2
        while True:
            atlas_rel = (
                f"_core/{category}/{slug}.md"
                if core == "_core"
                else f"cores/{core}/wiki/{category}/{slug}.md"
            )
            if atlas_rel not in used_paths:
                break
            counter += 1
            slug = f"{base_slug}-{counter}"
        used_paths.add(atlas_rel)
        entries[rel] = {
            "source": rel,
            "core": core,
            "category": category,
            "slug": slug,
            "atlas_rel": atlas_rel,
            "title": title,
            "raw": raw,
        }
        by_core.setdefault(core, []).append(atlas_rel)
    return entries, by_core


def seed(docs_root: Path, root: Path, clean: bool) -> dict[str, Any]:
    if clean:
        clean_root(root)
    else:
        root.mkdir(parents=True, exist_ok=True)
    vault = AtlasVault(root=root)
    vault.init()

    entries, by_core = build_entries(docs_root)
    source_to_atlas = {rel: entry["atlas_rel"] for rel, entry in entries.items()}
    known = set(entries)

    # Register every non-system core before writing its notes.
    for core in sorted({entry["core"] for entry in entries.values()} - {"_core"}):
        vault.ensure_core(core, name=CORE_NAMES.get(core, core.title()), root="", register=True)

    written = 0
    blocked: list[str] = []
    redacted: list[str] = []
    wikilinks_total = 0
    commit = git_commit()
    now = utc_now_iso()

    for rel, entry in entries.items():
        body = strip_mdx(entry["raw"])
        body = convert_links(body, rel, source_to_atlas, known)
        body = rebrand(body)
        title = entry["title"]
        guard = guard_secrets(f"{title}\n{body}")
        if not guard["ok"]:
            body, findings = mask_secrets(body)
            if findings:
                redacted.append(rel)
            guard = guard_secrets(f"{title}\n{body}")
        if not guard["ok"]:
            blocked.append(rel)
            continue

        core = entry["core"]
        category = entry["category"]
        slug = entry["slug"]
        tags = [core, category, "savant-docs"]
        parent = posixpath.dirname(rel)
        if parent:
            tags.append(slugify(parent.split("/")[0]))
        links = sorted({target.strip() for target in WIKILINK_RE.findall(body)})
        wikilinks_total += len(links)
        meta = {
            "id": f"{core}/{category}/{slug}",
            "title": title,
            "type": UPSERT_CATEGORIES[category],
            "core": core,
            "category": category,
            "tags": list(dict.fromkeys(tags)),
            "links": links,
            "reviewed": False,
            "auto_generated": True,
            "source_session": "seed_atlas_docs",
            "commit": commit,
            "updated": now,
        }
        content = dump_frontmatter(meta) + body.rstrip() + "\n"
        vault.write_note(entry["atlas_rel"], content, log_action=None, update_index=False)
        written += 1

    # A compact overview note in _core ties the overview pages and all sub-cores together.
    overview_lines = [
        "## Key concepts",
        "",
        "Savant Agent is a self-improving AI agent with persistent memory, skills, tools and multi-platform messaging.",
        "This Atlas is the living documentation map for the product.",
        "",
        "## Overview",
        "",
        "- [[_core/patterns/index|Savant Agent Documentation]] — the full documentation entry point.",
        "- [[_core/patterns/user-stories|User stories]] — what people build with Savant Agent.",
        "- [[_core/patterns/getting-started-quickstart|Quickstart]] — install and run in minutes.",
        "- [[_core/patterns/developer-guide-architecture|Architecture]] — how the agent loop is assembled.",
        "- [[_core/patterns/developer-guide-agent-loop|Agent loop]] — turns, tools, context and memory.",
        "",
        "## Documentation systems",
        "",
    ]
    for core in sorted(c for c in CORE_NAMES if c != "_core" and c in by_core):
        overview_lines.append(f"- **{CORE_NAMES[core]}** — {len(by_core[core])} pages in `cores/{core}/`.")
    overview_body = "\n".join(overview_lines) + "\n"
    overview_meta = {
        "id": "_core/patterns/key-concepts",
        "title": "Key concepts",
        "type": "pattern",
        "core": "_core",
        "category": "patterns",
        "tags": ["_core", "patterns", "savant-docs"],
        "links": [
            "_core/patterns/index",
            "_core/patterns/user-stories",
            "_core/patterns/getting-started-quickstart",
            "_core/patterns/developer-guide-architecture",
            "_core/patterns/developer-guide-agent-loop",
        ],
        "reviewed": False,
        "auto_generated": True,
        "source_session": "seed_atlas_docs",
        "commit": commit,
        "updated": now,
    }
    overview_rel = "_core/patterns/key-concepts.md"
    vault.write_note(overview_rel, dump_frontmatter(overview_meta) + overview_body, log_action=None, update_index=False)
    written += 1
    by_core.setdefault("_core", []).append(overview_rel)

    for core in sorted(CORE_NAMES):
        count = len(by_core.get(core, []))
        if core == "_core":
            continue
        vault.refresh_core_index(core, name=CORE_NAMES[core], notes_count=count)
        vault.update_core_registry(core, name=CORE_NAMES[core], notes_count=count)

    # rebuild_index() rebuilds every note in one transaction; a preceding sync()
    # would re-index every note one by one (and rescan all links each time).
    vault.index.rebuild_index()
    counts = {core: len(by_core.get(core, [])) for core in sorted(by_core)}
    return {
        "root": str(root),
        "source_docs": len(entries),
        "notes_written": written,
        "cores": counts,
        "wikilinks": wikilinks_total,
        "secret_blocked": blocked,
        "secret_redacted": len(redacted),
        "commit": commit,
    }



# ── Automatic docs seeding for every Savant install ─────────────────────────
_SEED_LOCK = threading.Lock()
_SEED_MARKER = ".docs-seed.json"
_SEED_DONE_MIN_NOTES = 50
_PREEXISTING_DOCS_MIN_NOTES = 120


def _count_seeded_notes(root: Path) -> int:
    cores = root / "cores"
    if not cores.is_dir():
        return 0
    return sum(1 for path in cores.rglob("*.md") if path.name not in {"INDEX.md", "LOG.md"})


def ensure_atlas_docs_seeded(vault_root: Path | str, docs_root: Path | None = None) -> dict[str, Any] | None:
    """Seed the shipped documentation into the Atlas vault once.

    Runs lazily from the Atlas API so every fresh install and every existing
    install whose vault contains only the empty MAIN CORE receives the full
    galaxy (6 cores, ~441 notes). Never deletes an existing vault and never
    re-seeds one that already carries the documentation cores.
    """
    root = Path(vault_root)
    docs = Path(docs_root) if docs_root is not None else DEFAULT_DOCS
    if not docs.is_dir():
        return None
    marker = root / _SEED_MARKER
    if marker.is_file() and _count_seeded_notes(root) >= _SEED_DONE_MIN_NOTES:
        return None
    if _count_seeded_notes(root) >= _PREEXISTING_DOCS_MIN_NOTES:
        return None
    with _SEED_LOCK:
        if marker.is_file() and _count_seeded_notes(root) >= _SEED_DONE_MIN_NOTES:
            return None
        if _count_seeded_notes(root) >= _PREEXISTING_DOCS_MIN_NOTES:
            return None
        result = seed(docs, root, clean=False)
        try:
            root.mkdir(parents=True, exist_ok=True)
            marker.write_text(json.dumps({
                "schemaVersion": 1,
                "source_docs": result.get("source_docs"),
                "notes_written": result.get("notes_written"),
                "cores": result.get("cores"),
                "commit": result.get("commit"),
                "seeded_at": utc_now_iso(),
            }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        except OSError:
            pass
        return result

def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--docs", type=Path, default=DEFAULT_DOCS)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--clean", action="store_true", help="remove the existing vault (including .trash/) first")
    args = parser.parse_args()
    result = seed(args.docs.resolve(), args.root.resolve(), args.clean)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
