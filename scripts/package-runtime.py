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

# Directories never part of the payload.
EXCLUDE_DIRS = frozenset(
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
        ".dist-build-3Hp0k5",
        "hermes_agent.egg-info",
        "apps",  # the desktop shell: shipped as its own artifact
        "tests",  # test suite
        "tests-js",
        "evals",
        "docker",
        "nix",
        "contributors",
        "website",  # only website/docs is re-included below
    }
)

# Whole trees re-included despite an exclusion above (checked after EXCLUDE_DIRS).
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


def _excluded_dir(name: str) -> bool:
    return name in EXCLUDE_DIRS or name.endswith((".egg-info", ".dist-info", ".dist-build"))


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

        included_tree = any(
            rel.is_relative_to(tree) for tree in INCLUDE_TREES
        )
        if not included_tree and any(_excluded_dir(p) for p in parts[:-1]):
            continue

        if len(parts) == 1:
            if rel.name in EXCLUDE_ROOT_FILES:
                continue
            if rel.name not in INCLUDE_ROOT_FILES and not rel.suffix == ".py":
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

    total_bytes = 0
    digest = hashlib.sha256()
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as bundle:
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

    size = target.stat().st_size
    report = {
        "version": version,
        "file": target.name,
        "files": len(files),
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
