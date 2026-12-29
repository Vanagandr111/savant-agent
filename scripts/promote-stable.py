#!/usr/bin/env python3
"""promote-stable: promote the verified dev release to stable without rebuilding.

All steps support --dry-run:
  1. read updates/dev/latest.json, validate split payload, rewrite URLs to /updates/;
  2. copy the 4 payload artifacts dev/ -> root on the server and verify SHA-256/size;
  3. write stable latest.json (no /dev/ refs), latest.yml/.blockmap, Savant-Setup.exe;
  4. sync origin dev/main/savant-release/tag vX.Y.Z to the dev HEAD;
  5. create/update GitHub Release vX.Y.Z (Latest) with the complete asset set,
     including latest.json byte-identical to the live stable manifest.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, text=True, encoding="utf-8", errors="replace", **kwargs)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--version", required=True)
    parser.add_argument("--ssh-host", default="root@176.97.77.50")
    parser.add_argument("--ssh-port", default="25666")
    parser.add_argument("--remote-dir", default="/var/www/savant-updates")
    parser.add_argument("--repo", default="Vanagandr111/savant-agent")
    parser.add_argument("--release-dir", default=str(REPO / "apps" / "desktop" / "release"))
    parser.add_argument("--site-base", default="https://savant.subagent.bond/updates")
    parser.add_argument(
        "--gate-log",
        required=False,
        default=None,
        help="mandatory full release-gate log (3/3 RELEASE GATE PASSED for this version/commit)",
    )
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    def fail(message: str) -> int:
        print(f"promote-stable: {message}", file=sys.stderr)
        return 1

    ssh = ["ssh", "-o", "BatchMode=yes", "-p", args.ssh_port, args.ssh_host]
    remote_root = args.remote_dir.rstrip("/")
    remote_dev_dir = f"{remote_root}/dev"

    fetched = run(ssh + [f"cat {remote_dev_dir}/latest.json"], capture_output=True)
    raw_manifest = fetched.stdout or ""
    brace = raw_manifest.find("{")
    if fetched.returncode != 0 or brace < 0:
        return fail("cannot read dev/latest.json")
    try:
        dev = json.loads(raw_manifest[brace:])
    except ValueError as error:
        return fail(f"dev/latest.json is not JSON: {error}")
    if str(dev.get("version")) != args.version:
        return fail(f"dev version {dev.get('version')} != --version {args.version}")
    for key in ("shellVersion", "payloadVersion", "shell", "payload"):
        if not dev.get(key):
            return fail(f"dev manifest missing {key}")
    shell = dev["shell"]
    payload = dev["payload"]
    for key in ("url", "sha256", "size"):
        if not shell.get(key):
            return fail(f"dev manifest shell.{key} missing")
    for key in ("appAsar", "appAsarUnpacked", "runtime"):
        part = payload.get(key)
        if not isinstance(part, dict) or not all(part.get(k) for k in ("url", "sha256", "size")):
            return fail(f"dev manifest payload.{key} incomplete")
    if "/updates/dev/" not in str(dev.get("url", "")):
        return fail("dev manifest url does not target /updates/dev/")

    artifacts: list[tuple[str, str, int]] = []
    for part in (shell, payload["appAsar"], payload["appAsarUnpacked"], payload["runtime"]):
        name = Path(str(part["url"]).split("?")[0]).name
        artifacts.append((name, str(part["sha256"]), int(part["size"])))

    # Legacy 1.0.62-1.0.69 silent-swap zip (Savant-<ver>-resources.zip).
    legacy_resources = None
    if dev.get("resourcesUrl") and dev.get("resourcesSha256"):
        legacy_resources = {
            "url": str(dev["resourcesUrl"]).replace("/updates/dev/", "/updates/"),
            "sha256": str(dev["resourcesSha256"]),
            "size": int(dev.get("resourcesSize") or 0),
        }
        if legacy_resources["size"]:
            artifacts.append(
                (Path(legacy_resources["url"]).name, legacy_resources["sha256"], legacy_resources["size"])
            )

    stable = json.loads(json.dumps(dev))

    def rewrite_stable(value):
        if isinstance(value, dict):
            return {k: rewrite_stable(v) for k, v in value.items()}
        if isinstance(value, list):
            return [rewrite_stable(v) for v in value]
        if isinstance(value, str):
            return value.replace("/updates/dev/", "/updates/")
        return value

    stable = rewrite_stable(stable)
    stable_text = json.dumps(stable, ensure_ascii=False, indent=2) + "\n"
    if "/dev/" in stable_text:
        return fail("stable manifest still contains /dev/ URL")
    stable_sha = sha256_bytes(stable_text.encode("utf-8"))

    release_dir = Path(args.release_dir)
    exe_path = release_dir / artifacts[0][0]
    unpacked_zip = release_dir / artifacts[2][0]
    runtime_zip = release_dir / artifacts[3][0]
    app_asar = release_dir / artifacts[1][0]
    legacy_zip = release_dir / Path(legacy_resources["url"]).name if legacy_resources else None
    latest_yml = release_dir / "latest.yml"
    blockmap = release_dir / f"{artifacts[0][0]}.blockmap"
    required_local = {
        "exe": exe_path,
        "app.asar": app_asar,
        "appAsarUnpacked": unpacked_zip,
        "runtime": runtime_zip,
        "latest.yml": latest_yml,
        "blockmap": blockmap,
    }
    if legacy_zip:
        required_local["legacyResources"] = legacy_zip
    missing = [name for name, path in required_local.items() if not path.is_file()]
    if missing:
        return fail("missing local release assets for GitHub: " + ", ".join(missing))

    target_commit = run(["git", "-C", str(REPO), "rev-parse", "dev"], capture_output=True).stdout.strip()
    if len(target_commit) != 40:
        return fail("cannot resolve local dev commit")

    # Hard guard: a stable promotion needs a full 3/3 gate log naming THIS
    # version and THIS exact dev commit. A contract-only log is rejected.
    if not args.gate_log:
        return fail("missing --gate-log: full 3/3 release-gate log is required")
    gate_path = Path(args.gate_log)
    if not gate_path.is_file():
        return fail(f"gate log not found: {gate_path}")
    gate_text = gate_path.read_text(encoding="utf-8", errors="replace")
    for marker in ("[1/3] artifact contract", "[2/3] clean start", "[3/3] dirty upgrade"):
        if marker not in gate_text:
            return fail(f"gate log missing section: {marker}")
    passed = re.search(r"^RELEASE GATE PASSED version=(\S+) commit=([0-9a-f]{40})\b", gate_text, re.MULTILINE)
    if not passed:
        return fail("gate log has no 'RELEASE GATE PASSED version=<v> commit=<sha>' line")
    if passed.group(1) != args.version or passed.group(2).lower() != target_commit.lower():
        return fail(
            f"gate log is for version {passed.group(1)} / commit {passed.group(2)}, "
            f"expected {args.version} / {target_commit}"
        )

    if args.dry_run:
        print(f"promote-stable DRY RUN: v{args.version}; stable sha256={stable_sha}; dev={target_commit}")
        print("  copy dev/* -> root and verify:")
        for name, digest, size in artifacts:
            print(f"    root/{name} ({size} bytes) sha256={digest[:12]}…")
        print("  write root/latest.json (no /dev/), root/latest.yml, blockmap")
        print(f"  root/Savant-Setup.exe -> {artifacts[0][0]}")
        print(f"  git: origin dev, main, savant-release, tag v{args.version} = {target_commit}")
        print("  GitHub Release (Latest) assets: " + ", ".join(
            [exe_path.name, "latest.json", latest_yml.name, blockmap.name, app_asar.name, unpacked_zip.name, runtime_zip.name]
            + ([legacy_zip.name] if legacy_zip else [])
        ))
        return 0

    # 1. Copy the four artifacts dev/ -> root and verify SHA-256 + size on server.
    for name, digest, size in artifacts:
        cp = run(ssh + [f"cp -a {remote_dev_dir}/{name} {remote_root}/{name}"], capture_output=True)
        if cp.returncode != 0:
            return fail(f"copy {name} failed: {cp.stderr.strip()}")
        check = run(ssh + [f"sha256sum {remote_root}/{name}; stat -c '%s' {remote_root}/{name}"], capture_output=True)
        hash_match = re.search(r"(?m)^([0-9a-f]{64})\s+\S+\s*$", check.stdout)
        size_lines = [line.strip() for line in check.stdout.splitlines() if line.strip().isdigit()]
        if check.returncode != 0 or not hash_match or hash_match.group(1).lower() != digest.lower():
            return fail(f"server sha256 mismatch after copy for {name}: {check.stdout} {check.stderr}")
        if not size_lines or size_lines[-1] != str(size):
            return fail(f"server size mismatch after copy for {name}: {check.stdout}")
        print(f"copied + verified root/{name} {size} bytes sha256={digest[:12]}…")

    # 2. Stable manifest (with backup) and electron-updater files.
    stamp = time.strftime("%Y%m%d_%H%M%S")
    remote_latest = f"{remote_root}/latest.json"
    run(ssh + [f"test -f {remote_latest} && cp -a {remote_latest} {remote_latest}.bak_promote_{stamp} || true"], check=True)
    stable_bytes = stable_text.encode("utf-8")
    for name, data in (
        ("latest.json", stable_bytes),
        ("latest.yml", latest_yml.read_bytes()),
        (blockmap.name, blockmap.read_bytes()),
    ):
        upload = subprocess.run(ssh + [f"cat > {remote_root}/{name}"], input=data)
        if upload.returncode != 0:
            return fail(f"upload {name} failed")

    # 3. Savant-Setup.exe repointed at the promoted installer.
    exe_name = artifacts[0][0]
    run(ssh + [f"cd {remote_root} && ln -sf {exe_name} Savant-Setup.exe"], check=True)
    setup_check = run(ssh + [f"readlink -f {remote_root}/Savant-Setup.exe; sha256sum {remote_root}/Savant-Setup.exe"], capture_output=True)
    if exe_name not in setup_check.stdout or artifacts[0][1] not in setup_check.stdout:
        return fail(f"Savant-Setup.exe verification failed: {setup_check.stdout} {setup_check.stderr}")
    print(f"stable latest.json sha256={stable_sha}; Savant-Setup.exe -> {exe_name}")

    # 4. Sync dev/main/savant-release/tag, push without force.
    for branch in ("savant-release", "main"):
        r = run(["git", "-C", str(REPO), "branch", "-f", branch, target_commit], capture_output=True)
        if r.returncode != 0:
            return fail(f"git branch -f {branch} failed: {r.stderr.strip()}")
    r = run(["git", "-C", str(REPO), "tag", "-f", f"v{args.version}", target_commit], capture_output=True)
    if r.returncode != 0:
        return fail(f"git tag -f v{args.version} failed: {r.stderr.strip()}")
    push = run(
        [
            "git", "-C", str(REPO), "push", "--no-verify", "origin",
            "dev", "savant-release", "main",
        ],
        capture_output=True,
    )
    if push.returncode != 0:
        return fail(f"git push branches failed: {push.stderr.strip() or push.stdout.strip()}")
    push_tag = run(
        ["git", "-C", str(REPO), "push", "--no-verify", "--force", "origin", f"refs/tags/v{args.version}"],
        capture_output=True,
    )
    if push_tag.returncode != 0:
        return fail(f"git push tag failed: {push_tag.stderr.strip() or push_tag.stdout.strip()}")
    ls_remote = run(
        [
            "git", "-C", str(REPO), "ls-remote", "origin",
            "refs/heads/dev", "refs/heads/savant-release", "refs/heads/main", f"refs/tags/v{args.version}",
        ],
        capture_output=True,
    )
    ref_hashes = {}
    for line in ls_remote.stdout.splitlines():
        if "\t" in line:
            sha, ref = line.split("\t", 1)
            ref_hashes[ref] = sha
    for ref in ("refs/heads/dev", "refs/heads/savant-release", "refs/heads/main", f"refs/tags/v{args.version}"):
        if ref_hashes.get(ref) != target_commit:
            return fail(f"remote ref {ref} = {ref_hashes.get(ref)}, expected {target_commit}")
    print(f"git synced dev/main/savant-release/tag v{args.version} = {target_commit}")

    # 5. GitHub Release with complete asset set, latest.json identical to stable.
    temp_dir = Path(tempfile.mkdtemp(prefix="savant-promote-"))
    release_manifest = temp_dir / "latest.json"
    release_manifest.write_bytes(stable_bytes)
    release_files = [
        exe_path, release_manifest, latest_yml, blockmap, app_asar, unpacked_zip, runtime_zip,
    ]
    if legacy_zip:
        release_files.append(legacy_zip)
    view = run(["gh", "release", "view", f"v{args.version}", "-R", args.repo], capture_output=True)
    if view.returncode != 0:
        created = run(
            [
                "gh", "release", "create", f"v{args.version}", "-R", args.repo,
                "--title", f"Savant {args.version}", "--notes", f"Savant {args.version}", "--latest",
            ],
            capture_output=True,
        )
        if created.returncode != 0:
            return fail(f"gh release create failed: {created.stderr.strip() or created.stdout.strip()}")
    upload = run(
        ["gh", "release", "upload", f"v{args.version}", *[str(p) for p in release_files], "--clobber", "-R", args.repo],
        capture_output=True,
    )
    if upload.returncode != 0:
        return fail(f"gh release upload failed: {upload.stderr.strip() or upload.stdout.strip()}")
    latest = run(["gh", "release", "edit", f"v{args.version}", "--latest", "-R", args.repo], capture_output=True)
    if latest.returncode != 0:
        return fail(f"gh release edit --latest failed: {latest.stderr.strip()}")
    verify_latest = run(["gh", "api", f"repos/{args.repo}/releases/latest", "--jq", ".tag_name"], capture_output=True)
    if verify_latest.returncode != 0 or verify_latest.stdout.strip() != f"v{args.version}":
        return fail(f"GitHub Latest verification failed: {verify_latest.stdout!r} {verify_latest.stderr.strip()}")
    asset_view = run(
        [
            "gh", "release", "view", f"v{args.version}", "-R", args.repo,
            "--json", "assets", "--jq", "[.assets[].name] | join(\",\")",
        ],
        capture_output=True,
    )
    asset_names = set(asset_view.stdout.strip().split(","))
    required_assets = {p.name for p in release_files}
    if not required_assets.issubset(asset_names):
        return fail(f"GitHub release assets incomplete: missing {sorted(required_assets - asset_names)}")
    print(f"GitHub Release v{args.version} Latest assets: {sorted(asset_names)}")

    # 6. Live verification: stable manifest has no /dev/ and GitHub latest.json matches.
    try:
        with urllib.request.urlopen(f"{args.site_base}/latest.json", timeout=20) as resp:
            live = resp.read()
            if resp.status != 200 or b"/dev/" in live or sha256_bytes(live) != stable_sha:
                return fail("live stable latest.json verification failed")
        dl = run(
            ["gh", "release", "download", f"v{args.version}", "-R", args.repo, "-p", "latest.json", "--clobber", "-D", str(temp_dir)],
            capture_output=True,
        )
        downloaded_manifest = temp_dir / "latest.json"
        if dl.returncode != 0 or not downloaded_manifest.is_file() or sha256_file(downloaded_manifest) != stable_sha:
            return fail("GitHub latest.json is not byte-identical to stable manifest")
        print("live stable latest.json and GitHub latest.json are byte-identical")
    except Exception as error:
        return fail(f"live verification error: {error}")

    print(f"promote-stable COMPLETE: v{args.version}; stable sha256={stable_sha}; commit={target_commit}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
