#!/usr/bin/env python3
"""promote-stable: copy a GATED dev manifest to the stable feed and mark GitHub Latest.

No rebuild and no artifact regeneration: the manifest is fetched from
updates/dev/latest.json, checked for split-payload fields, then copied to
updates/latest.json (backup kept). GitHub Latest is moved with gh release edit.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path


def run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, text=True, encoding="utf-8", errors="replace", **kwargs)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", required=True)
    parser.add_argument("--ssh-host", default="root@176.97.77.50")
    parser.add_argument("--ssh-port", default="25666")
    parser.add_argument("--remote-dir", default="/var/www/savant-updates")
    parser.add_argument("--repo", default="Vanagandr111/savant-agent")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    ssh = ["ssh", "-o", "BatchMode=yes", "-p", args.ssh_port, args.ssh_host]
    remote_dev = f"{args.remote_dir}/dev/latest.json"
    fetched = run(ssh + [f"cat {remote_dev}"], capture_output=True)
    if fetched.returncode != 0 or not fetched.stdout.strip():
        print("promote-stable: cannot read dev/latest.json", file=sys.stderr)
        return 1
    try:
        manifest = json.loads(fetched.stdout)
    except ValueError as error:
        print(f"promote-stable: dev/latest.json is not JSON: {error}", file=sys.stderr)
        return 1
    if str(manifest.get("version")) != args.version:
        print(
            f"promote-stable: dev version {manifest.get('version')} != --version {args.version}",
            file=sys.stderr,
        )
        return 1
    for key in ("shellVersion", "payloadVersion", "shell", "payload"):
        if not manifest.get(key):
            print(f"promote-stable: dev manifest missing {key}; refusing to promote", file=sys.stderr)
            return 1
    payload = manifest["payload"]
    for key in ("appAsar", "appAsarUnpacked", "runtime"):
        part = payload.get(key)
        if not part or not part.get("sha256") or not part.get("url"):
            print(f"promote-stable: dev manifest payload.{key} incomplete", file=sys.stderr)
            return 1
    if "/updates/dev/" not in str(manifest.get("url", "")):
        print("promote-stable: dev manifest url does not target /updates/dev/", file=sys.stderr)
        return 1

    # Stable must reference the stable URLs, not dev ones.
    stable = json.loads(json.dumps(manifest))
    stable["url"] = str(manifest["url"]).replace("/updates/dev/", "/updates/")
    stable["shell"]["url"] = str(manifest["shell"]["url"]).replace("/updates/dev/", "/updates/")
    for key in ("appAsar", "appAsarUnpacked", "runtime"):
        stable["payload"][key]["url"] = str(stable["payload"][key]["url"]).replace(
            "/updates/dev/", "/updates/"
        )

    if args.dry_run:
        print(f"promote-stable DRY RUN: would promote {args.version} from dev/latest.json")
        print("  stable latest.json backup + replace; gh release edit v{} --latest".format(args.version))
        return 0

    stamp = time.strftime("%Y%m%d_%H%M%S")
    remote = f"{args.remote_dir}/latest.json"
    backup = f"{remote}.bak_promote_{stamp}"
    run(ssh + [f"cp -a {remote} {backup}"], check=True)
    payload_text = json.dumps(stable, ensure_ascii=False, indent=2) + "\n"
    upload = subprocess.run(ssh + [f"cat > {remote}"], input=payload_text, text=True, encoding="utf-8")
    if upload.returncode != 0:
        print("promote-stable: stable latest.json upload failed", file=sys.stderr)
        return 1

    release = run(
        ["gh", "release", "edit", f"v{args.version}", "--latest", "-R", args.repo],
        capture_output=True,
    )
    if release.returncode != 0:
        print(f"promote-stable: stable feed updated, but GitHub Latest failed: {release.stderr.strip()}", file=sys.stderr)
        return 1
    verify = run(
        ["gh", "api", f"repos/{args.repo}/releases/latest", "--jq", ".tag_name"],
        capture_output=True,
    )
    if verify.returncode != 0 or verify.stdout.strip() != f"v{args.version}":
        print(f"promote-stable: GitHub Latest verification failed: {verify.stdout!r} {verify.stderr.strip()}", file=sys.stderr)
        return 1
    print(f"promote-stable: stripped latest.json = {args.version}; GitHub Latest = v{args.version}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
