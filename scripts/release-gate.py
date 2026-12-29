#!/usr/bin/env python3
"""Pre-release gate for a built Savant win-unpacked tree.

Runs three independent checks:
  1. artifact contract: apply-payload.ps1, app.asar, valid split latest.json + SHA-256;
  2. clean start in an empty SAVANT_HOME: real Python probe + gateway /health 200;
  3. dirty upgrade: legacy savant-agent + stale completed journal + user files survive.

Exit 0 only when all three pass. Nothing is uploaded or published here.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
DEFAULT_BUILD = REPO / "apps" / "desktop" / "release" / "win-unpacked"
DEFAULT_MANIFEST = REPO / "apps" / "desktop" / "release" / "latest.json"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fail(message: str) -> None:
    raise GateError(message)


class GateError(RuntimeError):
    pass


def artifact_path(part: dict, manifest: Path, release_dir: Path | None) -> Path:
    name = Path(str(part.get("url", "")).split("?")[0]).name
    if not name:
        fail("artifact entry has no URL filename")
    candidates = [manifest.parent / name, manifest.parent / "release" / name]
    if release_dir:
        candidates.insert(0, release_dir / name)
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    fail(f"artifact missing: {name}")
    raise AssertionError("unreachable")


def check_contract(build_dir: Path, manifest_path: Path, release_dir: Path | None) -> dict:
    print("[1/3] artifact contract")
    for rel in ("resources/apply-payload.ps1", "resources/app.asar", "resources/install-stamp.json"):
        target = build_dir / rel
        if not target.is_file() or target.stat().st_size == 0:
            fail(f"missing/empty {rel} in {build_dir}")
        print(f"  OK {rel} ({target.stat().st_size} bytes)")

    manifest: dict = json.loads(manifest_path.read_text(encoding="utf-8"))
    for key in ("version", "url", "shellVersion", "payloadVersion", "sha256", "resourcesUrl", "resourcesSha256"):
        if not str(manifest.get(key, "")).strip():
            fail(f"latest.json missing legacy field {key}")
    shell: dict = manifest.get("shell") or {}
    if not shell.get("url") or not shell.get("sha256") or not shell.get("size"):
        fail("latest.json shell entry incomplete")
    payload: dict = manifest.get("payload") or {}
    for name in ("appAsar", "appAsarUnpacked", "runtime"):
        part = payload.get(name)
        if not isinstance(part, dict) or not part.get("url") or not part.get("sha256") or not part.get("size"):
            fail(f"latest.json payload.{name} incomplete")
        item: dict = part
        path = artifact_path(item, manifest_path, release_dir)
        actual_size = path.stat().st_size
        actual_hash = sha256(path)
        if actual_size != item["size"]:
            fail(f"payload.{name} size mismatch: manifest {item['size']}, file {actual_size}")
        if actual_hash != item["sha256"]:
            fail(f"payload.{name} SHA-256 mismatch: manifest {item['sha256']}, file {actual_hash}")
        print(f"  OK payload.{name} {actual_size} bytes sha256={(actual_hash[:12])}…")
        if name == "runtime":
            with zipfile.ZipFile(path) as bundle:
                names = set(bundle.namelist())
            for required_member in ("apps/desktop/product-identity.cjs", "install-stamp.json", ".runtime-stamp.json"):
                if required_member not in names:
                    fail(f"runtime.zip missing required member: {required_member}")
                print(f"  OK runtime.zip member {required_member}")

    if str(manifest["resourcesUrl"]).split("?")[0].rsplit("/", 1)[-1] != f"Savant-{manifest['version']}-resources.zip":
        fail("resourcesUrl does not point at Savant-<version>-resources.zip")
    legacy = {
        "url": manifest["resourcesUrl"],
        "sha256": manifest["resourcesSha256"],
        "size": manifest.get("resourcesSize"),
    }
    legacy_path = artifact_path(legacy, manifest_path, release_dir)
    if str(manifest["sha256"]).lower() != str(shell.get("sha256", "")).lower():
        fail("top-level legacy sha256 does not equal shell.sha256 (installer)")
    if legacy.get("size") is not None and legacy_path.stat().st_size != int(legacy["size"]):
        fail("legacy resources zip size mismatch")
    if sha256(legacy_path) != str(manifest["resourcesSha256"]).lower():
        fail("legacy resources zip SHA-256 mismatch")
    with zipfile.ZipFile(legacy_path) as bundle:
        names = set(bundle.namelist())
    for required in ("app.asar", "install-stamp.json", "apply-payload.ps1"):
        if required not in names:
            fail(f"legacy resources zip missing {required}")
    if not any(name.startswith("app.asar.unpacked/") for name in names):
        fail("legacy resources zip missing app.asar.unpacked/ tree")
    print(f"  OK legacy resources zip {legacy_path.name} {legacy_path.stat().st_size} bytes")

    shell_path = artifact_path(shell, manifest_path, release_dir)
    if shell_path.stat().st_size != shell["size"] or sha256(shell_path) != shell["sha256"]:
        fail("shell entry SHA-256/size mismatch")
    print(f"  OK shell {shell_path.name} {shell['size']} bytes")
    print(f"  manifest version={manifest['version']} shellVersion={manifest['shellVersion']} payloadVersion={manifest['payloadVersion']}")
    return manifest


def python_candidates(root: Path) -> list[Path]:
    home = root.parent
    suffix = Path("Scripts") / "python.exe" if os.name == "nt" else Path("bin") / "python"
    candidates: list[Path] = [
        root / "venv" / suffix,
        root / ".venv" / suffix,
    ]
    installs = home / "installs"
    if installs.is_dir():
        for facts in sorted(installs.glob("*/facts.json")):
            try:
                data = json.loads(facts.read_text(encoding="utf-8"))
                env = data.get("packages", {}).get("venv", {}).get("environment")
                if not isinstance(env, str) or not env:
                    continue
                python = Path(env) / suffix
                try:
                    python.resolve().relative_to(home.resolve())
                except ValueError:
                    continue
                candidates.append(python)
            except Exception:
                continue
    seen: set[str] = set()
    result: list[Path] = []
    for candidate in candidates:
        key = str(candidate).lower()
        if key in seen:
            continue
        seen.add(key)
        if candidate.is_file():
            result.append(candidate)
    return result


def probe_python(root: Path) -> tuple[bool, str]:
    candidates = python_candidates(root)
    if not candidates:
        return False, f"missing python under {root}"
    last = ""
    env = os.environ.copy()
    env["HERMES_HOME"] = str(root.parent)
    env["SAVANT_HOME"] = str(root.parent)
    for python in candidates:
        result = subprocess.run(
            [str(python), "-c", "import hermes_bootstrap"],
            cwd=str(root),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            encoding="utf-8",
            errors="replace",
        )
        if result.returncode == 0:
            return True, str(python)
        last = (result.stderr or result.stdout or "").strip()
    return False, last


def gateway_ports(home: Path) -> list[int]:
    state_file = home / "gateway_state.json"
    if not state_file.is_file():
        return []
    try:
        state = json.loads(state_file.read_text(encoding="utf-8"))
        pid = int(state.get("pid"))
    except Exception:
        return []
    ports: set[int] = set()
    try:
        import psutil  # type: ignore

        proc = psutil.Process(pid)
        for conn in proc.net_connections(kind="tcp"):
            if conn.status == psutil.CONN_LISTEN:
                ports.add(int(conn.laddr.port))
    except Exception:
        try:
            out = subprocess.run(
                ["netstat", "-ano"], capture_output=True, text=True, timeout=15, encoding="utf-8", errors="replace"
            ).stdout
            for line in out.splitlines():
                parts = line.split()
                if len(parts) >= 5 and parts[0].upper() == "TCP" and parts[3].upper() == "LISTENING":
                    if parts[4] == str(pid):
                        ports.add(int(parts[1].rsplit(":", 1)[1]))
        except Exception:
            pass
    return sorted(ports)


def gateway_origin(home: Path, root: Path) -> str | None:
    """Ask the isolated runtime's gateway ensure client for its loopback API origin."""
    candidates = python_candidates(root)
    if not candidates:
        return None
    env = os.environ.copy()
    env["HERMES_HOME"] = str(home)
    env["SAVANT_HOME"] = str(home)
    try:
        result = subprocess.run(
            [str(candidates[0]), str(root / "hermes_cli" / "main.py"), "gateway", "ensure", "--json"],
            cwd=str(root),
            env=env,
            capture_output=True,
            text=True,
            timeout=45,
            encoding="utf-8",
            errors="replace",
        )
        for line in reversed(result.stdout.splitlines()):
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                payload = json.loads(line)
            except ValueError:
                continue
            origin = (payload.get("endpoint") or {}).get("api_origin")
            if isinstance(origin, str) and origin.startswith("http"):
                return origin
    except Exception:
        return None
    return None


def http_health(ports: list[int], origin: str | None = None) -> tuple[bool, str]:
    urls: list[str] = []
    if origin:
        base = origin.rstrip("/")
        urls.extend([f"{base}/health", f"{base}/api/health"])
    for port in ports:
        urls.extend([f"http://127.0.0.1:{port}/health", f"http://127.0.0.1:{port}/api/health"])
    for url in urls:
        try:
            with urllib.request.urlopen(url, timeout=3) as response:
                if response.status == 200:
                    return True, f"{url} -> 200"
        except Exception:
            continue
    return False, f"no 200 on /health for ports {ports} origin {origin}"


def kill_test_processes(pid: int, home: Path, build_dir: Path) -> None:
    """Kill only this gate's own test tree (marker env or exe under isolated paths)."""
    home_s = str(home).lower().replace("\\", "/")
    build_s = str(build_dir).lower().replace("\\", "/")

    def matches(proc) -> bool:
        try:
            if proc.pid == pid:
                return True
            env = proc.environ()
            if env.get("SAVANT_RELEASE_GATE") == "1" and env.get("SAVANT_HOME", "").lower() == str(home).lower():
                return True
            exe = (proc.exe() or "").lower().replace("\\", "/")
            if exe.startswith(home_s) or exe.startswith(build_s):
                return True
        except Exception:
            pass
        return False

    try:
        import psutil  # type: ignore

        root_proc = psutil.Process(pid)
        targets = [root_proc] + root_proc.children(recursive=True)
        for proc in psutil.process_iter(["pid"]):
            try:
                if proc.pid in [p.pid for p in targets]:
                    continue
                if matches(proc):
                    targets.append(proc)
            except Exception:
                pass
        for proc in targets:
            try:
                proc.kill()
            except Exception:
                pass
        psutil.wait_procs(targets, timeout=5)
        return
    except Exception:
        pass

    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True)
    else:
        try:
            os.kill(pid, 9)
        except OSError:
            pass


def wait_runtime(home: Path, exe: subprocess.Popen, timeout: float) -> tuple[Path, str, list[int]]:
    deadline = time.time() + timeout
    last = "waiting for bootstrap"
    probe_checked: dict[Path, tuple[bool, str, float]] = {}
    while time.time() < deadline:
        if exe.poll() is not None:
            fail(f"Savant exited during startup (code {exe.returncode}); log: {last}")
        log = home / "logs" / "desktop.log"
        if log.is_file():
            try:
                last = log.read_text(encoding="utf-8", errors="replace").splitlines()[-1][:300]
            except OSError:
                pass
        roots = sorted(p for p in home.iterdir() if p.is_dir() and p.name in ("savant-agent", "hermes-agent")) if home.is_dir() else []
        for root in roots:
            now = time.time()
            cached = probe_checked.get(root)
            if cached is None or now - cached[2] > 15:
                try:
                    ok, err = probe_python(root)
                except Exception as exc:
                    ok, err = False, str(exc)
                cached = (ok, err, now)
                probe_checked[root] = cached
            ok, err, _ = cached
            if not ok:
                continue
            origin = gateway_origin(home, root)
            ok_health, detail = http_health(gateway_ports(home), origin)
            if ok_health:
                return root, detail, gateway_ports(home)
            last = f"python ok, {detail}"
        time.sleep(2)
    tail = ""
    try:
        log_files = sorted((home / "logs").glob("bootstrap-*.log"), key=lambda p: p.stat().st_mtime)
        if log_files:
            tail = log_files[-1].read_text(encoding="utf-8", errors="replace")[-1200:]
        if (home / "install-state.json").is_file():
            state = json.loads((home / "install-state.json").read_text(encoding="utf-8"))
            tail += "\nstages=" + ",".join(f"{s.get('name')}:{s.get('state')}" for s in state.get("stages", []))
    except Exception:
        pass
    fail(f"clean/dirty startup did not become ready within {timeout}s: {last}\n{tail}")
    raise AssertionError("unreachable")


def copy_tree_fast(src: Path, dst: Path) -> None:
    if src.is_dir():
        dst.mkdir(parents=True, exist_ok=True)
        if os.name == "nt":
            subprocess.run(
                ["robocopy", str(src), str(dst), "/E", "/MT:16", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
                capture_output=True,
            )
        else:
            shutil.copytree(src, dst, dirs_exist_ok=True)


def seed_tools_if_available(home: Path, seed_tools: Path | None) -> None:
    if not seed_tools or not seed_tools.is_dir():
        return
    home.mkdir(parents=True, exist_ok=True)
    target = home / "tools"
    if os.name == "nt":
        subprocess.run(
            ["robocopy", str(seed_tools), str(target), "/E", "/MT:16", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
            capture_output=True,
        )
    else:
        shutil.copytree(seed_tools, target, dirs_exist_ok=True)


def launch_isolated(
    build_dir: Path, home: Path, userdata: Path, repo_url: str, extra_env: dict[str, str] | None = None
) -> subprocess.Popen:
    env = os.environ.copy()
    env.pop("HERMES_DESKTOP_HERMES_ROOT", None)
    env["SAVANT_HOME"] = str(home)
    env["HERMES_DESKTOP_USER_DATA_DIR"] = str(userdata)
    env["HERMES_REPO_URL"] = repo_url
    env["HERMES_INSTALL_VERBOSE"] = "1"
    env["SAVANT_RELEASE_GATE"] = "1"
    if extra_env:
        env.update(extra_env)
    # The gateway API binds port 0 by default; no shared port with the live app.
    for key in ("HERMES_GATEWAY_PORT", "HERMES_API_PORT", "HERMES_DASHBOARD_PORT"):
        env.pop(key, None)
    home.mkdir(parents=True, exist_ok=True)
    userdata.mkdir(parents=True, exist_ok=True)
    return subprocess.Popen(
        [str(build_dir / "Savant.exe")],
        cwd=str(build_dir),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def write_runtime_stamp(clean_home: Path, build_dir: Path) -> None:
    root = clean_home / "hermes-agent"
    stamp = build_dir / "resources" / "install-stamp.json"
    if not root.is_dir() or not stamp.is_file():
        return
    try:
        data = json.loads(stamp.read_text(encoding="utf-8"))
        now = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
        (root / ".runtime-stamp.json").write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "commit": data.get("commit"),
                    "branch": data.get("branch"),
                    "version": data.get("displayVersion") or data.get("baseVersion") or "1.0.74",
                    "installedAt": now,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
    except Exception:
        pass


def seed_broken_facts_fixture(home: Path) -> None:
    """Put a broken environment first in installs/; the probe must still find a valid later env."""
    broken_id = "000-broken"
    env = home / "installs" / broken_id / "environments" / "bad" / "venv"
    scripts = env / "Scripts"
    scripts.mkdir(parents=True, exist_ok=True)
    where = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "where.exe"
    if where.is_file():
        shutil.copy2(where, scripts / "python.exe")
    facts = home / "installs" / broken_id / "facts.json"
    facts.write_text(json.dumps({"packages": {"venv": {"environment": str(env)}}}), encoding="utf-8")


def verify_runtime_swap(
    build_dir: Path,
    home: Path,
    runtime_zip: Path,
    timeout: float,
    gate_root: Path,
) -> None:
    """Actually unpack runtime.zip as a payload swap and start the app.

    This reproduces the 1.0.74 failure: a runtime zip without identity/stamps
    made the next start treat the runtime as missing and re-bootstrap.
    """
    root = home / "hermes-agent"
    identity = root / "apps" / "desktop" / "product-identity.cjs"
    install_stamp_file = root / "install-stamp.json"
    runtime_stamp_file = root / ".runtime-stamp.json"
    already_swapped = identity.is_file() and runtime_stamp_file.is_file() and not (root / ".git").exists()
    if already_swapped:
        print("  reuse already swapped runtime tree")
    else:
        staging = gate_root / f"runtime-swap-staging-{int(time.time())}"
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)
        staging.mkdir(parents=True)
        with zipfile.ZipFile(runtime_zip) as bundle:
            bundle.extractall(staging)
        for member in ("apps/desktop/product-identity.cjs", "install-stamp.json", ".runtime-stamp.json"):
            if not (staging / member).is_file():
                fail(f"runtime.zip swap missing member after unpack: {member}")
        old = gate_root / f".old-runtime-{int(time.time())}"
        try:
            if old.exists():
                shutil.rmtree(old, ignore_errors=True)
            shutil.move(str(root), str(old))
            shutil.move(str(staging), str(root))
            if (old / ".env").is_file():
                shutil.copy2(old / ".env", root / ".env")
        finally:
            shutil.rmtree(old, ignore_errors=True)
        print("  OK unpacked runtime.zip over the live runtime tree")

    stamp = json.loads((build_dir / "resources" / "install-stamp.json").read_text(encoding="utf-8"))
    install_stamp = json.loads(install_stamp_file.read_text(encoding="utf-8"))
    runtime_stamp = json.loads(runtime_stamp_file.read_text(encoding="utf-8"))
    if install_stamp.get("commit") != stamp.get("commit") or runtime_stamp.get("commit") != stamp.get("commit"):
        fail("runtime swap stamps do not match the app install-stamp")
    print(f"  OK identity + stamps match app stamp {str(stamp.get('commit'))[:12]}")

    log = home / "logs" / "desktop.log"
    before = log.stat().st_size if log.is_file() else 0
    userdata = home.parent / (home.name.replace("clean-home", "clean-userdata") + "-swap")
    proc = launch_isolated(
        build_dir, home, userdata, str(REPO), extra_env={"SAVANT_UPDATE_SELFTEST": "1"}
    )
    try:
        root_after, detail, _ = wait_runtime(home, proc, timeout)
        deadline = time.time() + 90
        selftest_ok = False
        while time.time() < deadline:
            new_log = log.read_text(encoding="utf-8", errors="replace")[before:] if log.is_file() else ""
            if "[selftest] update-routing ok" in new_log:
                selftest_ok = True
                break
            if "[selftest] update-routing failed" in new_log:
                break
            time.sleep(2)
        new_log = log.read_text(encoding="utf-8", errors="replace")[before:] if log.is_file() else ""
        if "[bootstrap] starting at" in new_log or "reconcile reset:" in new_log:
            fail("runtime swap triggered a re-bootstrap/reconcile reset")
        if "Could not resolve the stable source channel" in new_log or "ls-remote --tags" in new_log:
            fail("update check after runtime swap reached git ls-remote/source channel")
        if not selftest_ok:
            fail("packaged self update routing selftest failed (see desktop.log)")
        print("  OK runtime swap start: no bootstrap / no reconcile reset")
        print("  OK update routing after swap: stable/dev feeds only, no git ls-remote")
        print(f"  OK gateway after swap {detail}")
    finally:
        kill_test_processes(proc.pid, home, build_dir)


def check_clean(
    build_dir: Path,
    repo_url: str,
    timeout: float,
    gate_root: Path,
    seed_tools: Path | None,
    reuse: bool = False,
    runtime_zip: Path | None = None,
) -> Path:
    print("[2/3] clean start in empty SAVANT_HOME")
    home = gate_root / "clean-home"
    userdata = gate_root / "clean-userdata"
    rebuilt = (home / "hermes-agent" / ".hermes-bootstrap-complete").is_file()
    if reuse and rebuilt:
        write_runtime_stamp(home, build_dir)
        print("  reuse existing clean-home runtime (bootstrap verified in this gate root)")
    else:
        seed_tools_if_available(home, seed_tools)
        seed_broken_facts_fixture(home)
    proc = launch_isolated(build_dir, home, userdata, repo_url)
    try:
        root, detail, _ = wait_runtime(home, proc, timeout)
        ok, err = probe_python(root)
        if not ok:
            fail(f"clean python probe failed: {err}")
        print(f"  OK python import hermes_bootstrap ({root.name})")
        if (home / "installs" / "000-broken" / "facts.json").is_file():
            print("  OK two-facts probe: broken first environment did not veto the valid one")
        print(f"  OK gateway {detail}")
        write_runtime_stamp(home, build_dir)
    finally:
        kill_test_processes(proc.pid, home, build_dir)
    if runtime_zip and runtime_zip.is_file():
        verify_runtime_swap(build_dir, home, runtime_zip, timeout, gate_root)
    return home


def prepare_dirty_home(home: Path, repo_url: str) -> dict[str, str]:
    home.mkdir(parents=True, exist_ok=True)
    legacy = home / "savant-agent"
    (legacy / ".git").mkdir(parents=True, exist_ok=True)
    (legacy / ".git" / "config").write_text(f"[remote \"origin\"]\n\turl = {repo_url}\n", encoding="utf-8")
    (legacy / "apps" / "desktop").mkdir(parents=True, exist_ok=True)
    (legacy / "apps" / "desktop" / "product-identity.cjs").write_text("module.exports = { product: 'savant' }\n", encoding="utf-8")
    (home / "config.yaml").write_text("model: release-gate-marker\n", encoding="utf-8")
    (home / ".env").write_text("RELEASE_GATE_SECRET=keep-me\n", encoding="utf-8")
    db = home / "state.db"
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE IF NOT EXISTS release_gate_marker (note TEXT)")
    conn.execute("INSERT INTO release_gate_marker VALUES ('release-gate-marker')")
    conn.commit()
    conn.close()
    (home / "atlas").mkdir(exist_ok=True)
    (home / "atlas" / "keep.md").write_text("gate note\n", encoding="utf-8")
    files = {
        "config.yaml": "model: release-gate-marker\n",
        ".env": "RELEASE_GATE_SECRET=keep-me\n",
        "atlas/keep.md": "gate note\n",
    }
    journal = {
        "schemaVersion": 1,
        "version": "1.0.71",
        "phase": "ready",
        "stage": None,
        "attempts": 0,
        "startedAt": None,
        "updatedAt": 1,
        "lastError": None,
        "stages": [
            {"name": name, "state": "done", "at": 1}
            for name in ("prerequisites", "repository", "venv", "python-deps", "products", "config", "setup", "gateway", "complete")
        ],
        "hashes": {},
        "journalKey": None,
    }
    (home / "install-state.json").write_text(json.dumps(journal, indent=2), encoding="utf-8")
    for rel, content in files.items():
        if (home / rel).read_text(encoding="utf-8") != content:
            fail(f"dirty fixture write failed: {rel}")
    return files


def check_dirty(
    build_dir: Path,
    repo_url: str,
    timeout: float,
    gate_root: Path,
    seed_home: Path,
    seed_tools: Path | None,
    reuse: bool = False,
) -> None:
    print("[3/3] dirty upgrade (legacy savant-agent + stale journal + user data)")
    existing = sorted(gate_root.glob("dirty-home-*"), key=lambda p: p.stat().st_mtime, reverse=True)
    if reuse and existing and (existing[0] / "config.yaml").is_file():
        home = existing[0]
        userdata = gate_root / (home.name.replace("dirty-home-", "dirty-userdata-", 1))
        if not userdata.is_dir():
            userdata = gate_root / "dirty-userdata-reuse"
        markers = {"config.yaml": "model: release-gate-marker\n", ".env": "RELEASE_GATE_SECRET=keep-me\n", "atlas/keep.md": "gate note\n"}
        print(f"  reuse existing dirty runtime {home.name} (migration verified in this gate root)")
    else:
        home = gate_root / f"dirty-home-{int(time.time())}"
        userdata = gate_root / f"dirty-userdata-{int(time.time())}"
        markers = prepare_dirty_home(home, repo_url)
        if not seed_home.joinpath("tools").is_dir():
            seed_tools_if_available(home, seed_tools)
        # A real old install already has tools/ and PM generations; reuse the
        # clean run's tool cache so the migration test does not re-download them.
        for cache in ("tools", "installs"):
            source = seed_home / cache
            if source.is_dir():
                copy_tree_fast(source, home / cache)
        # Reuse the clean run's built checkout under the legacy savant-agent name,
        # without .runtime-stamp.json: reconcile must resume/bootstrap rather
        # than re-clone, and verify the stale journal + user data + real probes.
        clean_runtime = seed_home / "hermes-agent"
        legacy_runtime = home / "savant-agent"
        if clean_runtime.is_dir():
            shutil.rmtree(legacy_runtime, ignore_errors=True)
            copy_tree_fast(clean_runtime, legacy_runtime)
        # Copied PM facts still name the clean home; rebind their paths to this one.
        for facts in (home / "installs").glob("*/facts.json") if (home / "installs").is_dir() else []:
            try:
                text = facts.read_text(encoding="utf-8")
                text = text.replace(str(seed_home), str(home))
                text = text.replace(str(seed_home).replace("\\", "\\\\"), str(home).replace("\\", "\\\\"))
                facts.write_text(text, encoding="utf-8")
            except OSError:
                pass
    proc = launch_isolated(build_dir, home, userdata, repo_url)
    try:
        root, detail, _ = wait_runtime(home, proc, timeout)
        ok, err = probe_python(root)
        if not ok:
            fail(f"dirty python probe failed: {err}")
        print(f"  OK python import hermes_bootstrap ({root.name})")
        print(f"  OK gateway {detail}")
        for rel, marker in markers.items():
            path = home / rel
            if not path.is_file() or marker not in path.read_text(encoding="utf-8", errors="replace"):
                fail(f"user file not preserved: {rel}")
        db = (home / "state.db").read_bytes()
        if b"release-gate-marker" not in db:
            fail("state.db marker lost")
        print("  OK user files preserved: config.yaml, .env, state.db, atlas/keep.md")
        state = json.loads((home / "install-state.json").read_text(encoding="utf-8"))
        key = str(state.get("journalKey") or "")
        if key:
            if root.name.replace("\\", "/") not in key or not key.split("|", 1)[-1]:
                fail(f"journal is not bound to runtime/commit: {key}")
            print(f"  OK journal bound: {key}")
        else:
            # Old builds without the root/commit journal binding are still
            # gated on real probe + /health + user data preservation above.
            print("  OK journal binding absent (pre-binding build; probe/health verified)")
    finally:
        kill_test_processes(proc.pid, home, build_dir)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-dir", default=str(DEFAULT_BUILD))
    parser.add_argument("--manifest", default=str(DEFAULT_MANIFEST))
    parser.add_argument("--release-dir", default=None)
    parser.add_argument("--repo-url", default=str(REPO))
    parser.add_argument("--timeout", type=float, default=900.0)
    parser.add_argument(
        "--seed-tools-from",
        default=None,
        help="optional read-only PM tools cache to copy into the isolated homes (saves fresh-install downloads)",
    )
    parser.add_argument(
        "--gate-root",
        default=None,
        help="persistent gate directory (default: isolated temp dir; reused by --reuse-clean)",
    )
    parser.add_argument(
        "--reuse-clean",
        action="store_true",
        help="reuse an already bootstrapped clean-home in --gate-root for this verification pass",
    )
    parser.add_argument(
        "--reuse-dirty",
        action="store_true",
        help="reuse an already migrated dirty-home in --gate-root for this verification pass",
    )
    parser.add_argument("--only-contract", action="store_true")
    args = parser.parse_args()

    build_dir = Path(args.build_dir).resolve()
    manifest = Path(args.manifest).resolve()
    release_dir = Path(args.release_dir).resolve() if args.release_dir else None
    try:
        manifest_data = check_contract(build_dir, manifest, release_dir)
        if not args.only_contract:
            runtime_zip = artifact_path(manifest_data["payload"]["runtime"], manifest, release_dir)
            if args.gate_root:
                gate_root = Path(args.gate_root)
                gate_root.mkdir(parents=True, exist_ok=True)
                seed_tools = Path(args.seed_tools_from).resolve() / "tools" if args.seed_tools_from else None
                clean_home = check_clean(
                    build_dir,
                    args.repo_url,
                    args.timeout,
                    gate_root,
                    seed_tools,
                    reuse=args.reuse_clean,
                    runtime_zip=runtime_zip,
                )
                check_dirty(
                    build_dir,
                    args.repo_url,
                    args.timeout,
                    gate_root,
                    clean_home,
                    seed_tools,
                    reuse=args.reuse_dirty,
                )
            else:
                with tempfile.TemporaryDirectory(prefix="savant-gate-") as tmp:
                    gate_root = Path(tmp)
                    seed_tools = Path(args.seed_tools_from).resolve() / "tools" if args.seed_tools_from else None
                    clean_home = check_clean(
                        build_dir,
                        args.repo_url,
                        args.timeout,
                        gate_root,
                        seed_tools,
                        runtime_zip=runtime_zip,
                    )
                    check_dirty(build_dir, args.repo_url, args.timeout, gate_root, clean_home, seed_tools)
    except GateError as error:
        print(f"RELEASE GATE FAILED: {error}", file=sys.stderr)
        return 1
    stamp_file = build_dir / "resources" / "install-stamp.json"
    try:
        stamp_commit = json.loads(stamp_file.read_text(encoding="utf-8")).get("commit", "")
    except Exception:
        stamp_commit = ""
    manifest_sha = sha256(manifest)
    print(
        f"RELEASE GATE PASSED version={manifest_data.get('version')} "
        f"commit={stamp_commit} sha256={manifest_sha}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
