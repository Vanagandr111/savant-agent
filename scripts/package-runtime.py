#!/usr/bin/env python3
"""Package the runtime payload: everything the backend needs, nothing else.

The desktop used to obtain the runtime by cloning the repository, which made a
first install depend on git, on GitHub reachability and on a 30k-file checkout
that a later reconcile could delete wholesale. This script builds the artifact
that replaces it -- a single zip, verified by SHA-256 before it is unpacked.

Deliberately NOT a release step: this only writes a local file. Publishing the
zip and the manifest is a separate, explicitly commanded action.

Selection is an EXCLUSION list rather than an inclusion one on purpose: a
runtime directory nobody remembered to add breaks the product at run time,
while a stray directory here only costs a few hundred KB. The big exclusions
(apps, tests, website non-docs) are the ones whose absence is provable.

Usage:
    python scripts/package-runtime.py [--version 1.0.67] [--out DIR]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

# Top-level directories the backend needs at run time.
#
# An allowlist, not an exclusion list: anything absent here never ships, so a
# directory that appears in the repo root for reasons the payload does not care
# about cannot reach a client. That is not hypothetical -- a stray PyManager
# install materialised `Python/` (162 MB, 2334 files) in the root during a test
# run, and an exclusion list shipped every byte of it.
INCLUDE_DIRS = frozenset(
    {
        "acp_adapter",
        "agent",
        "approval",
        "assets",
        "atlas",
        "bots",
        "browser",
        "cron",
        "gateway",
        "hermes_agent",
        "hermes_cli",
        "hermes_platform",
        "locales",
        "optional-skills",  # its catalog is scanned in-tree (plugins_install_scan_context)
        "persistence",
        "plugin-catalog",  # shared metrics read it in-tree (shared_metrics_catalog)
        "plugins",
        "pm",
        "providers",
        "scripts",
        "session_rules",
        "skills",
        "speech",
        "terminal_backends",
        "tools",
        "tui_gateway",
        "ui-tui",
        "utils",
        "web",
    }
)

# Trees under a parent that is NOT in the allowlist but IS runtime. `website`
# ships only its docs: atlas/seed.py reads DEFAULT_DOCS from website/docs and
# seeds nothing at all when it is absent.
INCLUDE_TREES = ("website/docs",)

# Root-level files the backend reads at import or start time.
INCLUDE_ROOT_FILES = frozenset(
    {
        "pyproject.toml",  # dependency declaration for pm
        "uv.lock",  # hash-verified dependency resolution
        "pm/lock.json",  # pinned tool downloads (lives under pm/, listed for clarity)
    }
)

# Root-level .py modules are all runtime code, except obvious scratch leftovers.
EXCLUDE_ROOT_FILES = frozenset(
    {
        "tmp-apache.py",
        "tmp-apache2.py",
        "tmp-descru.py",
        "tmp-tabs3.py",
        "test_durations.json",
        "flake.lock",
        "ruff.toml",
        "package.json",
    }
)


# Directories that are never runtime even when they sit inside an allowed tree:
# build output, test suites and caches a checkout carries but a payload does not.
NESTED_EXCLUDE = frozenset(
    {
        ".git",
        ".github",
        ".gitlab",
        ".lab-home",
        ".venv",
        "venv",
        "__pycache__",
        "node_modules",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        "hermes_agent.egg-info",
        "apps",  # the desktop shell: shipped as its own artifact
        "tests",
        "tests-js",
        "evals",
        "docker",
        "nix",
        "contributors",
    }
)


def _excluded_dir(name: str) -> bool:
    """Nested junk that can appear inside an allowed directory."""
    return name in NESTED_EXCLUDE or name.endswith((".egg-info", ".dist-info", ".dist-build"))


def collect(root: Path) -> list[tuple[Path, str]]:
    """Return (absolute path, arcname) pairs that belong in the payload."""
    picked: list[tuple[Path, str]] = []

    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(root)
        parts = rel.parts
        if any(p.startswith(".") for p in parts[:-1]):
            # Hidden directories anywhere below the root (.git, .venv, caches).
            continue
        if "__pycache__" in parts:
            continue

        if len(parts) == 1:
            if rel.name in EXCLUDE_ROOT_FILES:
                continue
            if rel.name not in INCLUDE_ROOT_FILES and rel.suffix != ".py":
                continue
        else:
            top = parts[0]
            allowed = top in INCLUDE_DIRS or any(rel.is_relative_to(tree) for tree in INCLUDE_TREES)
            if not allowed:
                continue
            if any(_excluded_dir(p) for p in parts[1:-1]):
                continue

        picked.append((path, rel.as_posix()))

    return picked


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", default=None, help="version stamped into the file name")
    parser.add_argument("--out", default=None, help="output directory (default: release/)")
    args = parser.parse_args()

    version = args.version or "dev"
    out_dir = Path(args.out) if args.out else REPO_ROOT / "release"
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"runtime-{version}.zip"

    started = time.time()
    files = collect(REPO_ROOT)
    if not files:
        print("nothing selected -- refusing to write an empty runtime", file=sys.stderr)
        return 1

    # Identity + runtime stamps are consumed by the desktop at startup after a
    # split-payload runtime swap: product-identity.cjs lets activeSavantRoot
    # recognize the checkout, and .runtime-stamp.json lets reconcile accept it
    # without re-cloning the whole repository.
    extra: list[tuple[str, bytes]] = []
    identity = REPO_ROOT / "apps" / "desktop" / "product-identity.cjs"
    if identity.is_file():
        extra.append(("apps/desktop/product-identity.cjs", identity.read_bytes()))
    stamp_path = REPO_ROOT / "apps" / "desktop" / "release" / "win-unpacked" / "resources" / "install-stamp.json"
    if not stamp_path.is_file():
        stamp_path = REPO_ROOT / "apps" / "desktop" / "build" / "install-stamp.json"
    if stamp_path.is_file():
        stamp_bytes = stamp_path.read_bytes()
        try:
            stamp_data = json.loads(stamp_bytes.decode("utf-8"))
        except ValueError:
            stamp_data = {}
        extra.append(("install-stamp.json", stamp_bytes))
        runtime_stamp = {
            "schemaVersion": 1,
            "commit": stamp_data.get("commit"),
            "branch": stamp_data.get("branch"),
            "version": version,
            "installedAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
        }
        extra.append((".runtime-stamp.json", (json.dumps(runtime_stamp, indent=2) + "\n").encode("utf-8")))

    total_bytes = 0
    digest = hashlib.sha256()
    # Level 6, not 9: deflate-9 spent ~10 minutes of a mostly already-compressed
    # payload for about a megabyte, and the packager sits on the critical path of
    # every release. Level 6 is what most tools default to, and the saving here
    # does not repay the wait.
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as bundle:
        for absolute, arcname in files:
            data = absolute.read_bytes()
            total_bytes += len(data)
            # Content digest over (arcname, bytes) pairs: identical to hashing
            # the file itself but bound to its place in the tree, so a renamed
            # or swapped file cannot present the same digest.
            digest.update(arcname.encode("utf-8"))
            digest.update(b"\0")
            digest.update(data)
            bundle.writestr(arcname, data)
        for arcname, data in extra:
            total_bytes += len(data)
            digest.update(arcname.encode("utf-8"))
            digest.update(b"\0")
            digest.update(data)
            bundle.writestr(arcname, data)

    size = target.stat().st_size
    report = {
        "version": version,
        "file": target.name,
        "files": len(files) + len(extra),
        "raw_bytes": total_bytes,
        "zip_bytes": size,
        "zip_sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
        "content_sha256": digest.hexdigest(),
        "seconds": round(time.time() - started, 2),
    }
    (out_dir / f"runtime-{version}.json").write_text(
        json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )

    print(f"{target}")
    print(f"  files     : {report['files']}")
    print(f"  raw       : {total_bytes / 1048576:.1f} MB")
    print(f"  zip       : {size / 1048576:.1f} MB")
    print(f"  sha256    : {report['zip_sha256']}")
    print(f"  manifest  : runtime-{version}.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
