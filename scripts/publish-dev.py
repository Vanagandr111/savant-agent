#!/usr/bin/env python3
"""publish-dev: gate the built win-unpacked, then publish ONLY to the dev feed.

Order is strict: release-gate must pass before any upload. The production
updates/latest.json is never written by this script; promote-stable owns it.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
DEFAULT_BUILD = REPO / "apps" / "desktop" / "release" / "win-unpacked"
DEFAULT_MANIFEST = REPO / "apps" / "desktop" / "release" / "latest.json"


def run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, text=True, encoding="utf-8", errors="replace", **kwargs)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-dir", default=str(DEFAULT_BUILD))
    parser.add_argument("--manifest", default=str(DEFAULT_MANIFEST))
    parser.add_argument("--release-dir", default=str(REPO / "apps" / "desktop" / "release"))
    parser.add_argument("--version", required=True)
    parser.add_argument("--ssh-host", default="root@176.97.77.50")
    parser.add_argument("--ssh-port", default="25666")
    parser.add_argument("--remote-dir", default="/var/www/savant-updates")
    parser.add_argument("--repo-url", default=str(REPO))
    parser.add_argument(
        "--gate-log",
        default=None,
        help="reuse a just-finished release-gate.py log containing RELEASE GATE PASSED (default: run the gate)",
    )
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    if args.gate_log:
        log_path = Path(args.gate_log)
        text = log_path.read_text(encoding="utf-8", errors="replace") if log_path.is_file() else ""
        if "RELEASE GATE PASSED" not in text:
            print(f"publish-dev: gate log {log_path} has no RELEASE GATE PASSED; aborting", file=sys.stderr)
            return 1
        print(f"publish-dev: reusing verified gate log {log_path}")
    else:
        gate = [
            sys.executable,
            str(REPO / "scripts" / "release-gate.py"),
            "--build-dir",
            args.build_dir,
            "--manifest",
            args.manifest,
            "--release-dir",
            args.release_dir,
            "--repo-url",
            args.repo_url,
        ]
        result = run(gate)
        if result.returncode != 0:
            print("publish-dev: release-gate failed; nothing uploaded", file=sys.stderr)
            return 1

    manifest_path = Path(args.manifest)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if str(manifest.get("version")) != args.version:
        print(
            f"publish-dev: manifest version {manifest.get('version')} != --version {args.version}",
            file=sys.stderr,
        )
        return 1

    # Artifact URLs must target the dev feed; never point dev clients at stable paths.
    artifacts = []

    def add(part: dict) -> None:
        name = Path(str(part["url"]).split("?")[0]).name
        artifacts.append((name, part))

    add(manifest["shell"])
    for key in ("appAsar", "appAsarUnpacked", "runtime"):
        add(manifest["payload"][key])
    if manifest.get("resourcesUrl"):
        resources_name = Path(str(manifest["resourcesUrl"]).split("?")[0]).name
        artifacts.append((resources_name, {}))

    remote_base = f"https://savant.subagent.bond/updates/dev"
    dev_manifest = json.loads(json.dumps(manifest))

    def to_dev(value):
        if isinstance(value, dict):
            return {k: to_dev(v) for k, v in value.items()}
        if isinstance(value, list):
            return [to_dev(v) for v in value]
        if isinstance(value, str) and "/updates/" in value and not value.endswith("/updates/dev/latest.json"):
            name = Path(value.split("?")[0]).name
            return f"{remote_base}/{name}"
        return value

    dev_manifest = to_dev(dev_manifest)

    candidates: dict[str, Path] = {}
    for name, _ in artifacts:
        for folder in (Path(args.release_dir), manifest_path.parent):
            path = folder / name
            if path.is_file():
                candidates[name] = path
                break
        else:
            print(f"publish-dev: artifact not found for upload: {name}", file=sys.stderr)
            return 1

    if args.dry_run:
        print("publish-dev DRY RUN: gate passed; would upload:")
        for name in candidates:
            print(f"  dev/{name}")
        print("  dev/latest.json (stable latest.json untouched)")
        return 0

    ssh = ["ssh", "-o", "BatchMode=yes", "-p", args.ssh_port, args.ssh_host]
    remote_dev = f"{args.remote_dir}/dev"
    run(ssh + [f"mkdir -p {remote_dev}"], check=True)
    for name, local in candidates.items():
        remote = f"{remote_dev}/{name}"
        with local.open("rb") as handle:
            proc = subprocess.run(ssh + [f"cat > {remote}"], stdin=handle)
        if proc.returncode != 0:
            print(f"publish-dev: upload failed: {name}", file=sys.stderr)
            return 1
        print(f"uploaded dev/{name}")
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tmp:
        json.dump(dev_manifest, tmp, ensure_ascii=False, indent=2)
        tmp_path = tmp.name
    try:
        with Path(tmp_path).open("rb") as handle:
            proc = subprocess.run(ssh + [f"cat > {remote_dev}/latest.json"], stdin=handle)
        if proc.returncode != 0:
            print("publish-dev: dev/latest.json upload failed", file=sys.stderr)
            return 1
    finally:
        Path(tmp_path).unlink(missing_ok=True)
    print(f"publish-dev: updates/dev/latest.json = {args.version}; stable latest.json untouched")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
