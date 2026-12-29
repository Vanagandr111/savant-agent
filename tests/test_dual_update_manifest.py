from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_dual_manifest_supports_legacy_1069_and_split_1077(tmp_path: Path) -> None:
    release = tmp_path / "release"
    resources = tmp_path / "resources"
    (resources / "app.asar.unpacked").mkdir(parents=True)
    (resources / "app.asar").write_bytes(b"asar" + b"x" * 4096)
    (resources / "apply-payload.ps1").write_text("# apply\n", encoding="utf-8")
    (resources / "install-stamp.json").write_text(
        json.dumps({"commit": "a" * 40, "branch": "dev", "source": "local"}), encoding="utf-8"
    )
    (resources / "app.asar.unpacked" / "chunk.js").write_text("chunk", encoding="utf-8")
    release.mkdir()
    installer = release / "Savant-1.0.77-win-x64.exe"
    installer.write_bytes(b"installer" + b"y" * 4096)
    runtime = tmp_path / "runtime-1.0.77.zip"
    with zipfile.ZipFile(runtime, "w") as z:
        z.writestr("hermes_bootstrap.py", "x")

    proc = subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts" / "build-update-manifest.py"),
            "--version",
            "1.0.77",
            "--url-base",
            "https://savant.subagent.bond/updates",
            "--electron-version",
            "44.10.2",
            "--release-dir",
            str(release),
            "--resources-dir",
            str(resources),
            "--runtime-zip",
            str(runtime),
            "--out",
            str(release / "latest.json"),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    manifest = json.loads((release / "latest.json").read_text(encoding="utf-8"))
    produced_resources = release / "Savant-1.0.77-resources.zip"

    # 1.0.69 legacy parser contract: version/url/notes, exe sha256, derived resources URL.
    assert manifest["version"] == "1.0.77"
    assert manifest["url"].endswith("/Savant-1.0.77-win-x64.exe")
    assert manifest["sha256"] == hashlib.sha256(installer.read_bytes()).hexdigest()
    assert manifest["notes"] == "Savant 1.0.77"
    derived_1069 = "https://savant.subagent.bond/updates/Savant-1.0.77-resources.zip"
    assert manifest["resourcesUrl"] == derived_1069
    assert manifest["resourcesSha256"] == hashlib.sha256(produced_resources.read_bytes()).hexdigest()
    with zipfile.ZipFile(produced_resources) as bundle:
        names = set(bundle.namelist())
    assert {"app.asar", "install-stamp.json", "apply-payload.ps1", "app.asar.unpacked/chunk.js"} <= names

    # 1.0.77 split parser contract: shellVersion/payloadVersion + all three payload parts.
    assert manifest["shellVersion"] == "electron-44.10.2"
    assert manifest["payloadVersion"] == "1.0.77"
    assert set(manifest["payload"]) == {"appAsar", "appAsarUnpacked", "runtime"}
    for part in manifest["payload"].values():
        assert part["sha256"] and part["url"].startswith("https://savant.subagent.bond/updates/")
    assert "legacy fields version/url/sha256/notes/resourcesUrl/resourcesSha256 present" in proc.stdout
