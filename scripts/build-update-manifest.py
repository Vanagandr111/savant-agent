#!/usr/bin/env python3
"""Build the update manifest: shell and payload ship independently.

A release used to be one number and one URL, so a two-line change re-served the
whole 135 MB installer. The manifest below splits it: `shell` is the Electron
runtime (rarely changes) and `payload` is app.asar + app.asar.unpacked +
runtime.zip (changes every release). A client whose shellVersion matches skips
the .exe entirely and downloads only the parts whose SHA-256 it does not already
have.

Backward compatible on purpose: `version`, `url` and `notes` stay exactly as
1.0.64-1.0.66 clients read them, pointing at the full installer. Old clients
ignore the rest, new clients prefer it.

Local generation only -- publishing is a separate, explicitly commanded step.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def entry(path: Path, url_base: str) -> dict:
    if not path.is_file():
        raise SystemExit(f"missing artifact: {path}")
    return {
        "url": f"{url_base.rstrip('/')}/{path.name}",
        "sha256": sha256_of(path),
        "size": path.stat().st_size,
    }


def read_electron_version() -> str:
    """The Electron runtime the desktop is built against."""
    pkg = REPO_ROOT / "apps" / "desktop" / "node_modules" / "electron" / "package.json"
    if pkg.is_file():
        try:
            version = json.loads(pkg.read_text(encoding="utf-8")).get("version")
            if isinstance(version, str) and version:
                return version
        except (OSError, ValueError):
            pass
    # Fall back to the declared dependency, which is what the build resolves.
    desktop_pkg = REPO_ROOT / "apps" / "desktop" / "package.json"
    if desktop_pkg.is_file():
        try:
            declared = json.loads(desktop_pkg.read_text(encoding="utf-8")).get("devDependencies", {}).get("electron")
            if isinstance(declared, str) and declared:
                return declared.lstrip("^~")
        except (OSError, ValueError, AttributeError):
            pass
    raise SystemExit("cannot determine the Electron version; pass --electron-version")


def pack_tree(source: Path, target: Path, url_base: str) -> dict:
    """Zip a directory (app.asar.unpacked) so it can ship on its own."""
    if not source.is_dir():
        raise SystemExit(f"missing payload tree: {source}")
    if target.exists():
        target.unlink()
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as bundle:
        for path in sorted(source.rglob("*")):
            if path.is_file() and "__pycache__" not in path.parts:
                bundle.write(path, path.relative_to(source).as_posix())
    return entry(target, url_base)


def pack_legacy_resources(resources: Path, target: Path, url_base: str) -> dict:
    """Pack the 1.0.62-1.0.69 silent-swap zip: app.asar + app.asar.unpacked + stamp + apply script at zip root."""
    asar = resources / "app.asar"
    stamp = resources / "install-stamp.json"
    unpacked = resources / "app.asar.unpacked"
    apply_script = resources / "apply-payload.ps1"
    for needed in (asar, stamp, apply_script):
        if not needed.is_file():
            raise SystemExit(f"missing legacy resources input: {needed}")
    if not unpacked.is_dir():
        raise SystemExit(f"missing legacy resources tree: {unpacked}")
    if target.exists():
        target.unlink()
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as bundle:
        bundle.write(asar, "app.asar")
        bundle.write(stamp, "install-stamp.json")
        bundle.write(apply_script, "apply-payload.ps1")
        for path in sorted(unpacked.rglob("*")):
            if path.is_file() and "__pycache__" not in path.parts:
                bundle.write(path, "app.asar.unpacked/" + path.relative_to(unpacked).as_posix())
    return entry(target, url_base)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", required=True, help="release version, e.g. 1.0.67")
    parser.add_argument("--url-base", required=True, help="public base URL of the update feed")
    parser.add_argument(
        "--electron-version",
        default=None,
        help="Electron runtime the shell wraps (default: read from apps/desktop/node_modules/electron)",
    )
    parser.add_argument("--release-dir", default=str(REPO_ROOT / "release"))
    parser.add_argument("--resources-dir", default=None, help="win-unpacked/resources")
    parser.add_argument("--runtime-zip", default=None, help="already built runtime zip")
    parser.add_argument("--out", default=None, help="where to write latest.json")
    args = parser.parse_args()

    release = Path(args.release_dir)
    resources = Path(args.resources_dir) if args.resources_dir else release / "win-unpacked" / "resources"
    runtime_zip = Path(args.runtime_zip) if args.runtime_zip else release / f"runtime-{args.version}.zip"
    out = Path(args.out) if args.out else release / "latest.json"

    installer = release / f"Savant-{args.version}-win-x64.exe"
    if not installer.is_file():
        raise SystemExit(f"missing installer: {installer}")

    # app.asar ships alone; app.asar.unpacked needs its own archive because a
    # client may have to replace it without touching app.asar.
    asar = resources / "app.asar"
    # The payload manifest addresses app.asar by basename; keep a copy next to
    # the other release artifacts so the gate and uploader can resolve it.
    target_asar = release / "app.asar"
    if asar.resolve() != target_asar.resolve():
        target_asar.parent.mkdir(parents=True, exist_ok=True)
        target_asar.write_bytes(asar.read_bytes())
        asar = target_asar
    unpacked_zip = release / f"app-asar-unpacked-{args.version}.zip"
    unpacked = pack_tree(resources / "app.asar.unpacked", unpacked_zip, args.url_base)
    resources_zip = release / f"Savant-{args.version}-resources.zip"
    legacy_resources = pack_legacy_resources(resources, resources_zip, args.url_base)
    shell_entry = entry(installer, args.url_base)

    payload = {
        "appAsar": entry(asar, args.url_base),
        "appAsarUnpacked": unpacked,
        "runtime": entry(runtime_zip, args.url_base),
    }

    # The shell is the Electron runtime, NOT the app version: the executable
    # embeds a file version and (until the asar-integrity fuse is off) an asar
    # digest, so its bytes change every build while the runtime underneath
    # usually does not. Naming the shell by Electron version is what lets a
    # client conclude "my shell is still current" and fetch payload only.
    electron_version = args.electron_version or read_electron_version()
    shell_version = f"electron-{electron_version}"

    manifest = {
        # --- read by 1.0.62-1.0.69 legacy clients; do not rename or drop ---
        "version": args.version,
        "url": f"{args.url_base.rstrip('/')}/{installer.name}",
        "sha256": shell_entry["sha256"],
        "notes": f"Savant {args.version}",
        "resourcesUrl": legacy_resources["url"],
        "resourcesSha256": legacy_resources["sha256"],
        "resourcesSize": legacy_resources["size"],
        # --- read by the split-aware updater ---
        "shellVersion": shell_version,
        "payloadVersion": args.version,
        "shell": shell_entry,
        "payload": payload,
    }

    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(manifest, indent=2, sort_keys=False) + "\n", encoding="utf-8")

    print(out)
    print(f"  shell   {shell_version}: {manifest['shell']['size'] / 1048576:.1f} MB")
    for name, item in payload.items():
        print(f"  payload {name}: {item['size'] / 1048576:.1f} MB  sha256={item['sha256'][:12]}…")
    print(f"  resources {legacy_resources['size'] / 1048576:.1f} MB  sha256={legacy_resources['sha256'][:12]}…")
    print("  legacy fields version/url/sha256/notes/resourcesUrl/resourcesSha256 present")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
