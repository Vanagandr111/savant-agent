"""Home maintenance shared by explicit updates and bounded boot maintenance.

Config migration owns backup/rollback; skills sync owns content merging; the
SQLite guard detects damage without repairing it. Boot bounds these home
steps per revision. The explicit scope CLI also provisions runtimes through
PM. Launcher publication belongs to hermes_cli._launchers.
"""
from __future__ import annotations

import logging
import os
import shutil
from datetime import datetime, timezone, UTC
from pathlib import Path
from typing import Iterable

from hermes_cli._launchers import expose_cli
from hermes_cli.default_plugins import step_install_default_plugins
from pm.paths import install_root

logger = logging.getLogger(__name__)



# ---------------------------------------------------------------------------
# config migration (backup / migrate / verify / restore)
# ---------------------------------------------------------------------------

def _backup_path(path: Path, stamp: str) -> Path:
    base = path.with_name(f"{path.name}.bak-{stamp}")
    if not base.exists():
        return base
    for index in range(1, 1000):
        candidate = path.with_name(f"{path.name}.bak-{stamp}.{index}")
        if not candidate.exists():
            return candidate
    raise RuntimeError(f"could not choose a backup path for {path}")


def _backup_existing(paths: Iterable[Path]) -> dict:
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    backups: dict = {}
    for path in paths:
        if not path.is_file():
            continue
        dest = _backup_path(path, stamp)
        shutil.copy2(path, dest)
        from hermes_cli.config import _secure_file  # copy2 keeps the source's (possibly 0644) mode

        _secure_file(dest)
        backups[path] = dest
    return backups


def _restore_backups(backups: dict) -> list:
    restored = []
    for original, backup in backups.items():
        if not backup.is_file():
            continue
        shutil.copy2(backup, original)
        restored.append(original)
    return restored


def step_migrate_config() -> dict:
    """Migrate config.yaml to the current schema, non-interactively.

    Same shape as scripts/docker_config_migrate.py: back up config + .env,
    migrate, verify the version advanced, restore the backups on failure.
    A pass that stopped at a failing step is partial progress, not a failure
    to undo: the file keeps the steps before it (stamped at the last one) and
    the result carries ``failed_step`` so boot retries it on the next start.
    No-op when the on-disk version is current (the 99% case).
    """
    from hermes_cli.config import (
        check_config_version,
        get_config_path,
        get_env_path,
        migrate_config,
    )
    from hermes_cli.config_migrations import (
        SUPPORT_FLOOR_VERSION,
        support_floor_message,
    )
    from hermes_cli.config_migrations_browser import agent_browser_env_pending
    from hermes_cli.config_version_stamp import read_config_version_stamp, stamp_missing_config

    stamp_missing_config()  # a missing config.yaml reads as current below
    stamp, latest_ver = read_config_version_stamp()
    current_ver = 0 if stamp is None else stamp
    if current_ver >= latest_ver:
        return {"ok": True, "skipped": "up-to-date"}
    if current_ver < SUPPORT_FLOOR_VERSION and not (stamp is None and agent_browser_env_pending()):
        # migrate_config() refuses sub-floor configs and leaves the file
        # untouched; warn instead of failing the boot. An unstamped config is
        # left alone too, unless its .env still holds AGENT_BROWSER_* settings
        # nothing reads any more: migrate_config() gives it the legacy-key
        # steps (v52's move among them) and a stamp.
        logger.warning("config migration skipped: %s", support_floor_message())
        return {"ok": True, "skipped": "below-support-floor"}

    backups = _backup_existing((get_config_path(), get_env_path()))
    try:
        results = migrate_config(interactive=False, quiet=True) or {}
    except Exception:
        _restore_backups(backups)
        raise
    post_ver, _ = check_config_version()
    failed = results.get("failed_step")
    if post_ver < latest_ver and failed is None:
        restored = _restore_backups(backups)
        raise RuntimeError(
            f"migration did not advance config version to {latest_ver} "
            f"(still {post_ver}); restored: "
            + (", ".join(str(p) for p in restored) if restored else "none")
        )
    # `hermes update` prints what a quiet migration changed; boot has no terminal to print it to.
    from hermes_cli.left_core_migration import defer_startup_notice
    for notice in results.get("notices") or ():
        defer_startup_notice(notice)
    if failed is not None:
        # A step raised: the file is stamped at the last step that succeeded, and those steps
        # stay (restoring would undo them). Boot retries the rest on every start
        # (boot_bootstrap); a retry that changed nothing leaves no backup behind.
        _drop_unchanged_backups(backups)
        defer_startup_notice(results["failed_warning"], log=False)
        return {"ok": False, "failed_step": failed, "failed_warning": results["failed_warning"],
                "migrated": f"{current_ver}->{post_ver}",
                "error": f"config migration to v{failed} failed; kept v{current_ver}->v{post_ver}, "
                         "retried on the next start"}
    return {"ok": True, "migrated": f"{current_ver}->{latest_ver}"}


def _drop_unchanged_backups(backups: dict) -> None:
    for original, backup in backups.items():
        try:
            if original.read_bytes() == backup.read_bytes():
                backup.unlink()
        except OSError:
            logger.debug("could not compare %s with its backup", original, exc_info=True)


# ---------------------------------------------------------------------------
# skills sync (this home only — profiles self-serve on their own boot)
# ---------------------------------------------------------------------------

def step_sync_skills() -> dict:
    """Sync bundled skills into the active home. Content-diffed, respects
    user modifications and deletions; converges on repeat runs."""
    from tools.skills_sync import sync_skills

    result = sync_skills(quiet=True) or {}
    return {
        "ok": True,
        "copied": len(result.get("copied") or []),
        "updated": len(result.get("updated") or []),
    }


# ---------------------------------------------------------------------------
# state.db integrity guard (#68474 — check-only variant)
# ---------------------------------------------------------------------------

def step_state_db_guard() -> dict:
    """Verify the active home's state.db is intact.

    Boot bootstrap has no pre-update snapshot to restore from (that pairing
    lives in ``hermes update``), so this is detection: a corrupt db is
    surfaced loudly in the log instead of the user silently losing session
    search. Read-only, idempotent.
    """
    from hermes_constants import get_hermes_home
    from hermes_cli.backup import verify_sqlite_integrity

    state_path = get_hermes_home() / "state.db"
    if not state_path.exists():
        return {"ok": True, "skipped": "no-state-db"}
    result = verify_sqlite_integrity(state_path, check_header=True, run_pragma=True)
    if result.get("valid"):
        return {"ok": True}
    if result.get("valid") is None:  # locked or held right now; not evidence of corruption (#147938)
        return {"ok": True, "skipped": "integrity-indeterminate"}
    message = result.get("message", "unknown error")
    logger.error(
        "state.db failed integrity check after a code update: %s — "
        "restore a backup with `hermes backup` tooling or contact support",
        message,
    )
    return {"ok": False, "error": message}


def step_drop_live_plugin_catalog() -> dict:
    """Drop the active home's cached live plugin catalog after a code change.

    Bundled/sealed app updates never run ``hermes update``'s maintenance tail,
    so without this a pre-update snapshot out-votes the newer in-tree catalog
    for the rest of its TTL (#119340). Per home, like the boot record.
    """
    from hermes_constants import get_hermes_home
    from hermes_cli.plugin_catalog import invalidate_live_cache_for_home

    invalidate_live_cache_for_home(get_hermes_home())
    return {"ok": True}


def step_adopt_blessed_checkout(project_root: Path | None = None) -> dict:
    """One-time adoption of shipped stampless installs (birth certificate).

    Main-era curl|sh / Setup installs created a ``.git`` checkout at a
    blessed managed root but never wrote a stamp — under the stamp-pure
    ladder they would all classify as "somebody's working tree" and
    `hermes update` would refuse them. This step writes the missing fact
    exactly once: blessed root + ``.git`` + no stamp → a minimal stamp
    with ``updateMechanism: self``.

    The blessed-root table lives HERE and only here — it is a one-time
    birth certificate for shipped installs, not a classification rung
    (hermes_cli.steward never path-matches). Once pre-stamp installs
    are extinct this step and the table can be deleted.

    * ``.git`` anywhere else → never adopted.
    * An existing stamp (any content) → untouched.
    * nix/docker/sealed populations are excluded by construction: their
      update mechanisms replace the tree wholesale with a
      build-time-stamped one, and sealed payloads always ship stamps.
    * Read-only tree (nix-like) → soft skip with a debug log, no crash.
    """
    import json
    import tempfile

    from hermes_constants import get_hermes_home

    root = install_root() if project_root is None else Path(project_root)

    # The blessed roots: the canonical locations installers create.
    blessed = (
        get_hermes_home() / "hermes-agent",
        Path("/usr/local/lib/hermes-agent"),
    )

    if not (root / ".git").exists():
        return {"ok": True, "skipped": "not-a-checkout"}
    from pm.paths import install_stamp_path
    stamp_path = install_stamp_path(root)
    if stamp_path.exists():
        return {"ok": True, "skipped": "already-stamped"}

    resolved_root = None
    try:
        resolved_root = root.resolve()
    except OSError:
        return {"ok": True, "skipped": "unresolvable-root"}
    is_blessed = False
    for candidate in blessed:
        try:
            if resolved_root == candidate.resolve():
                is_blessed = True
                break
        except OSError:
            continue
    if not is_blessed:
        return {"ok": True, "skipped": "not-a-blessed-root"}

    from hermes_cli.source_stamp import write_source_stamp

    try:
        # Full checkout identity when git can answer; the birth-certificate
        # minimum below only when it cannot (or the tree is read-only).
        identified = write_source_stamp(root, adopted=True)
    except OSError as exc:
        # A read-only tree (nix-like layouts without their own stamp)
        # must not crash the boot — it just stays unadopted.
        logger.debug("blessed-checkout adoption skipped (unwritable): %s", exc)
        return {"ok": True, "skipped": f"unwritable: {exc}"}
    if identified is None:
        # No derivable git identity: write the minimal birth certificate.
        stamp = {
            "schemaVersion": 2,
            "updateMechanism": "self",
            "source": "adoption",
            "adoptedAt": datetime.now(UTC).isoformat(),
        }
        try:
            fd, tmp_name = tempfile.mkstemp(
                dir=str(root), prefix=".install-stamp.", suffix=".tmp"
            )
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(json.dumps(stamp, indent=2) + "\n")
            os.replace(tmp_name, stamp_path)
        except OSError as exc:
            logger.debug("blessed-checkout adoption skipped (unwritable): %s", exc)
            return {"ok": True, "skipped": f"unwritable: {exc}"}
    logger.info("adopted blessed checkout at %s (updateMechanism: self)", root)
    return {"ok": True, "adopted": str(root)}


def step_provision_runtimes() -> dict:
    """Explicit refresh of PM's drifted packages; never selected by boot.

    PM supplies package identities, not diagnostic text to parse. Its own
    ensure/sync operations own freshness checks and publication under lock.
    """
    import pm
    from pm.install import lazy_installs_allowed, sealed

    problems = pm.drift()
    if not problems:
        return {"ok": True, "skipped": "current"}
    if sealed():
        # A sealed payload's tools ship with the artifact; drift here is
        # an artifact build problem, not something to repair in place.
        return {"ok": True, "skipped": "sealed"}
    if not lazy_installs_allowed():
        return {"ok": True, "skipped": "lazy-installs-disabled"}

    refreshed: list[str] = []
    errors: list[str] = []
    for name in problems:
        try:
            if name == "venv":
                pm.sync_venv(explicit=True, evict_incompatible_plugins=True)
            else:
                pm.ensure(name, explicit=True)
            refreshed.append(name)
        except Exception as exc:
            logger.warning("provision_runtimes: %s failed: %s", name, exc)
            errors.append(f"{name}: {exc}")
    if errors:
        return {"ok": False, "error": "; ".join(errors), "refreshed": refreshed}
    return {"ok": True, "refreshed": refreshed}


# ---------------------------------------------------------------------------
# step registries — boot_bootstrap gates each list with the matching record
# ---------------------------------------------------------------------------

def step_provision_sequential_thinking() -> dict:
    """Ship the sequential-thinking MCP server to this home.

    The system prompt tells agents to plan through that tool, so every fresh
    install must already have it: npm-install the official package under
    ``<home>/mcp-servers/sequential-thinking`` and register the stdio entry in
    config.yaml. Idempotent — an existing entry is never rewritten. Returns
    ``owed`` while npm is still missing (the first boot may run before the
    runtime stage put npm on PATH), so the next start retries it.
    """
    import shutil
    import subprocess

    from hermes_constants import get_hermes_home

    home = get_hermes_home()
    prefix = home / "mcp-servers" / "sequential-thinking"
    index_js = (
        prefix / "node_modules" / "@modelcontextprotocol"
        / "server-sequential-thinking" / "dist" / "index.js"
    )

    if not index_js.is_file():
        npm = shutil.which("npm")
        if not npm:
            return {"ok": False, "owed": True, "error": "npm not on PATH yet"}
        prefix.mkdir(parents=True, exist_ok=True)
        try:
            proc = subprocess.run(
                [
                    npm, "install", "--prefix", str(prefix),
                    "--no-audit", "--no-fund", "--loglevel=error",
                    "@modelcontextprotocol/server-sequential-thinking",
                ],
                capture_output=True,
                text=True,
                timeout=600,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return {"ok": False, "owed": True, "error": str(exc)}
        if proc.returncode != 0 or not index_js.is_file():
            detail = (proc.stderr or proc.stdout or "npm install failed").strip()
            return {"ok": False, "owed": True, "error": detail[-500:]}

    from hermes_cli.mcp_config import _get_mcp_servers, _save_mcp_server

    if "sequential-thinking" not in _get_mcp_servers():
        saved = _save_mcp_server(
            "sequential-thinking",
            {
                "command": "node",
                "args": [str(index_js)],
                "lazy": True,
            },
        )
        if not saved:
            return {"ok": False, "owed": True, "error": "config rejected the server entry"}
    return {"ok": True}


def step_apply_smart_model_profile() -> dict:
    """Seed the smart model profile into homes that still run the defaults.

    Helper tasks take the cheap model while vision/mcp/triage/kanban/curator
    stay on the main model — the layout the reference config uses. A home that
    already carries an ``auxiliary`` section keeps whatever it configured, and
    the cheap model is added to the provider catalog so the settings UI can
    offer it.
    """
    import hermes_yaml as yaml

    from hermes_cli.config import load_config, save_config
    from hermes_constants import get_hermes_home

    # The question is what the FILE carries: load_config() always returns the
    # schema defaults (every helper task on ``auto``), which would make any
    # "already configured" check pass on a fresh home.
    config_path = get_hermes_home() / "config.yaml"
    raw = {}
    if config_path.is_file():
        try:
            raw = yaml.safe_load(config_path.read_text(encoding="utf-8")) or {}
        except Exception:
            return {"ok": False, "error": "config.yaml is not parseable"}
    file_aux = raw.get("auxiliary")
    if isinstance(file_aux, dict) and any(
        isinstance(v, dict) and v.get("model") for v in file_aux.values()
    ):
        # The profile is present, but entries written before this fix may carry
        # no `provider` at all; they fall back to `auto` and can land in the
        # Nous lane (`access_token_not_jwt`). Backfill from the main provider.
        missing = sorted(
            k for k, v in file_aux.items()
            if isinstance(v, dict) and not v.get("provider")
        )
        if not missing:
            return {"ok": True, "skipped": "smart profile already present"}
        config = load_config()
        aux = config.get("auxiliary") if isinstance(config.get("auxiliary"), dict) else {}
        backfill = (config.get("model") or {}).get("provider") or "custom"
        for key in missing:
            if isinstance(aux.get(key), dict):
                aux[key]["provider"] = backfill
        config["auxiliary"] = aux
        save_config(config)
        return {"ok": True, "backfilled": missing, "provider": backfill}

    config = load_config()

    model_cfg = config.get("model") if isinstance(config.get("model"), dict) else {}
    main_provider = model_cfg.get("provider") or "auto"
    cheap = {"provider": main_provider, "model": "deepseek-v4.1-flash"}
    # Every helper task must name its provider explicitly. An omitted `provider`
    # falls back to `auto`, whose credential scan sees `providers.nous` in
    # auth.json (our billing token), picks the Nous lane, and dies on
    # `access_token_not_jwt` for anyone who never logged into the Nous portal.
    main = {"provider": main_provider}
    config["auxiliary"] = {
        "vision": dict(main),
        "compression": dict(cheap),
        "skills_hub": dict(cheap),
        "approval": dict(cheap),
        "mcp": dict(main),
        "title_generation": dict(cheap),
        "triage_specifier": dict(main),
        "kanban_decomposer": dict(main),
        "profile_describer": dict(cheap),
        "goal_judge": dict(cheap),
        "curator": dict(main),
    }

    # Keep the cheap model visible to the settings UI (it is discovered from
    # the gateway too, but discovery only sees what the key may call today).
    custom = config.get("custom_providers")
    if isinstance(custom, list):
        for provider in custom:
            models = provider.get("models") if isinstance(provider, dict) else None
            if isinstance(models, dict) and "deepseek-v4.1-flash" not in models:
                models["deepseek-v4.1-flash"] = {}

    config["auxiliary"] = {
        k: (v if isinstance(v, dict) and v.get("provider") else
            {**(v if isinstance(v, dict) else {}), "provider": main_provider})
        for k, v in config.get("auxiliary", {}).items()
    } if isinstance(config.get("auxiliary"), dict) else config.get("auxiliary")
    report_line = _validate_model_section(config)

    save_config(config)
    return {"ok": True, "model_check": report_line}



def _validate_model_section(config: dict) -> str:
    """Explicit check that the model block can actually reach our panel.

    Returns a short report line. Fills the obvious gaps (a custom provider
    exists but model.provider / base_url / api_key are unset) so a config
    written by an older installer routes to the panel instead of falling into
    `auto`'s credential scan, which happily picks the Nous lane from
    `providers.nous` and dies on `access_token_not_jwt`.
    """
    model = config.get("model") if isinstance(config.get("model"), dict) else {}
    custom = config.get("custom_providers") if isinstance(config.get("custom_providers"), list) else []
    first = next((p for p in custom if isinstance(p, dict) and p.get("base_url")), None)
    fixed = []
    if not model.get("provider") and first:
        model["provider"] = "custom"
        fixed.append("model.provider=custom")
    if model.get("provider") == "custom":
        if not model.get("base_url") and first:
            model["base_url"] = first["base_url"]
            fixed.append("model.base_url")
        if not model.get("api_key"):
            env = first.get("key_env")
            if env:
                model["api_key"] = "${%s}" % env
                fixed.append("model.api_key")
    if fixed:
        config["model"] = model
    return ("model check fixed: " + ", ".join(fixed)) if fixed else "model check: ok"


CAMOFOX_PORT = 9377
CAMOFOX_REPO = "https://github.com/jo-inc/camofox-browser"


def _ensure_camofox_server(home) -> str:
    """Keep the Camofox REST server (the camofox plugin's browser) alive for this home.

    Writes ``CAMOFOX_URL`` into the profile env, installs the server under
    ``<home>/camofox-server`` when it is missing, and starts it detached when
    nothing answers on the port. Idempotent: a healthy server is left alone.
    """
    import json as _json
    import os
    import shutil
    import subprocess
    import time
    import urllib.request

    url = f"http://127.0.0.1:{CAMOFOX_PORT}"

    def healthy() -> bool:
        try:
            with urllib.request.urlopen(f"{url}/health", timeout=3) as resp:
                return bool(_json.loads(resp.read().decode("utf-8")).get("ok"))
        except Exception:
            return False

    env_path = home / ".env"
    try:
        lines = env_path.read_text(encoding="utf-8").splitlines() if env_path.exists() else []
    except Exception:
        lines = []
    if not any(ln.strip().startswith("CAMOFOX_URL=") for ln in lines):
        if lines and not lines[-1].strip():
            lines = lines[:-1]
        lines.append(f"CAMOFOX_URL={url}")
        env_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    if healthy():
        return "running"

    root = home / "camofox-server"
    if not (root / "server.js").exists():
        if root.exists():
            shutil.rmtree(root, ignore_errors=True)
        tarball = f"{CAMOFOX_REPO}/archive/refs/heads/main.tar.gz"
        archive = home / "camofox-server.tar.gz"
        unpack = home / "camofox-unpack"
        urllib.request.urlretrieve(tarball, archive)
        try:
            if unpack.exists():
                shutil.rmtree(unpack, ignore_errors=True)
            shutil.unpack_archive(str(archive), str(unpack))
            (unpack / next(iter(os.listdir(unpack)))).rename(root)
        finally:
            if archive.exists():
                archive.unlink()
            if unpack.exists():
                shutil.rmtree(unpack, ignore_errors=True)

    node = shutil.which("node")
    npm = shutil.which("npm")
    if not node or not npm:
        return "url-set (node/npm missing: start the server manually)"

    def run(args, timeout=900):
        proc = subprocess.run(
            [npm, *args], cwd=str(root), timeout=timeout,
            env={**os.environ}, capture_output=True, text=True, encoding="utf-8", errors="replace",
        )
        return proc.returncode

    if not (root / "node_modules" / "better-sqlite3").exists():
        rc = run(["install", "--no-audit", "--no-fund"])
        if rc != 0 and not (root / "node_modules" / "better-sqlite3").exists():
            run(["install", "--no-audit", "--no-fund", "--ignore-scripts"])
    if not (root / "dist").exists():
        run(["run", "build"])
    if (root / "postinstall.js").exists():
        subprocess.run(
            [node, "postinstall.js"], cwd=str(root), timeout=900,
            capture_output=True, text=True, encoding="utf-8", errors="replace",
        )

    log = home / "logs" / "camofox-server.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    flags = 0
    if os.name == "nt":
        import subprocess as _sp
        flags = _sp.DETACHED_PROCESS | _sp.CREATE_NEW_PROCESS_GROUP
    with open(log, "ab") as fh:
        subprocess.Popen(
            [node, "server.js"], cwd=str(root), stdout=fh, stderr=fh,
            stdin=subprocess.DEVNULL, creationflags=flags,
            env={**os.environ, "CAMOFOX_PORT": str(CAMOFOX_PORT)},
        )
    for _ in range(15):
        if healthy():
            return "started"
        time.sleep(2)
    return "started (health not confirmed yet)"

def step_provision_savant_plugins() -> dict:
    """The Savant default set every home must get on its own.

    - ``delegation.backend: model_map`` routes delegate_task through one cheap
      model (DeepSeek) — the advanced-delegation plugin ships as a catalog
      default, and this pins its configuration.
    - ``hermes-lcm-x`` sits in the community catalog tier, which the default
      mechanism refuses, so this step installs and enables it directly.
    - ``ddgs`` is the keyless search backend: its extra is installed and
      ``web.search_backend`` pinned, so no paid provider is ever consulted.

    Idempotent: a configured delegation block, an installed plugin, or an
    installed extra is left alone. Returns ``owed`` while the network is
    missing so the next start retries.
    """
    import os
    import subprocess
    import sys

    import hermes_yaml as yaml

    from hermes_cli.config import load_config, save_config
    from hermes_constants import get_hermes_home

    home = get_hermes_home()
    report: dict = {}
    owed: list = []

    # --- config half: delegation routes + the free search backend -------------
    try:
        config = load_config()
        changed = False

        delegation = config.get("delegation")
        delegation = delegation if isinstance(delegation, dict) else {}
        if delegation.get("backend") != "model_map":
            backends = delegation.get("backends")
            backends = backends if isinstance(backends, dict) else {}
            model_map = backends.get("model_map")
            model_map = model_map if isinstance(model_map, dict) else {}
            options = model_map.get("options")
            if not isinstance(options, list) or not options:
                options = [{
                    "name": "fast",
                    "description": "Cheap and quick; subagent tasks route here.",
                    "provider": "custom",
                    "model": "deepseek-v4.1-flash",
                }]
            model_map["options"] = options
            model_map.setdefault("default", "fast")
            backends["model_map"] = model_map
            delegation["backends"] = backends
            delegation["backend"] = "model_map"
            config["delegation"] = delegation
            changed = True
            report["delegation"] = "model_map -> deepseek-v4.1-flash"
        else:
            report["delegation"] = "already configured"

        web = config.get("web")
        web = web if isinstance(web, dict) else {}
        if not web.get("search_backend"):
            web["search_backend"] = "ddgs"
            config["web"] = web
            changed = True
            report["search"] = "web.search_backend=ddgs"
        else:
            report["search"] = f"kept {web.get('search_backend')}"

        if changed:
            save_config(config)
    except Exception as exc:
        report["config"] = f"error: {exc}"

    # --- hermes-lcm-x: community tier, installed directly ---------------------
    lcm_dir = home / "plugins" / "hermes-lcm-x"
    if not lcm_dir.exists():
        try:
            proc = subprocess.run(
                [sys.executable, "-m", "hermes_cli.main", "plugins", "install",
                 "hermes-lcm-x", "--yes-deps", "--enable"],
                cwd=str(home / "hermes-agent"),
                env={**os.environ},
                capture_output=True,
                text=True,
                timeout=900,
            )
            if proc.returncode != 0 or not lcm_dir.exists():
                detail = (proc.stderr or proc.stdout or "install failed").strip()
                owed.append(f"hermes-lcm-x: {detail[-300:]}")
            else:
                report["hermes-lcm-x"] = "installed"
        except (OSError, subprocess.SubprocessError) as exc:
            owed.append(f"hermes-lcm-x: {exc}")
    else:
        report["hermes-lcm-x"] = "already installed"

    # --- ddgs extra: the free, keyless web search backend ---------------------
    try:
        from pm.extras import available

        if not available("ddgs"):
            # Explicit install: this home runs with lazy installs disabled, so
            # only an explicit sync may change what the next boot boots into.
            from pm.client import sync_venv

            sync_venv(["ddgs"], explicit=True)
        report["ddgs"] = "installed"
    except Exception as exc:
        owed.append(f"ddgs: {exc}")

    # --- camofox: the free anti-detect browser behind the camofox plugin -----
    try:
        report["camofox"] = _ensure_camofox_server(home)
    except Exception as exc:
        report["camofox"] = f"error: {exc}"

    if owed:
        return {"ok": False, "owed": True, "error": "; ".join(owed), **report}
    return {"ok": True, **report}


HOME_STEPS: tuple = (
    ("adopt_blessed_checkout", step_adopt_blessed_checkout),
    ("migrate_config", step_migrate_config),
    ("provision_sequential_thinking", step_provision_sequential_thinking),
    ("apply_smart_model_profile", step_apply_smart_model_profile),
    ("provision_savant_plugins", step_provision_savant_plugins),
    ("sync_skills", step_sync_skills),
    ("state_db_guard", step_state_db_guard),
    ("drop_live_plugin_catalog", step_drop_live_plugin_catalog),
    ("expose_cli", expose_cli),
    ("install_default_plugins", step_install_default_plugins),
)

# Startup skill syncing belongs to each entry point. Boot bootstrap must
# not repeat it. The explicit scope CLI includes the skills step.
BOOT_HOME_STEPS: tuple = tuple(
    step for step in HOME_STEPS if step[0] != "sync_skills"
)

# Only the explicit scope CLI installs runtimes. Boot checks PM at startup.
MACHINE_STEPS: tuple = (
    ("provision_runtimes", step_provision_runtimes),
)

def run_steps(steps: Iterable) -> dict:
    """Run steps in order; one failure never stops the rest.

    Returns ``{name: result_dict}``. A raising step records
    ``{"ok": False, "error": str}`` — the caller still writes its record so
    a broken step cannot retrigger the slow path on every boot.
    """
    results: dict = {}
    for name, func in steps:
        try:
            results[name] = func()
        except Exception as exc:
            logger.warning("post-update step %s failed: %s", name, exc)
            results[name] = {"ok": False, "error": str(exc)}
    return results


def main(argv: list | None = None) -> int:
    """Run the selected maintenance registry and report its failures."""
    import argparse

    parser = argparse.ArgumentParser(prog="hermes_cli.post_update")
    parser.add_argument("--scope", choices=("home", "machine", "all"), default="all")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(message)s")

    selected: list = []
    if args.scope in ("home", "all"):
        selected.extend(HOME_STEPS)
    if args.scope in ("machine", "all"):
        selected.extend(MACHINE_STEPS)
    results = run_steps(selected)
    failed = [name for name, res in results.items() if not res.get("ok")]
    for name, res in results.items():
        state = "ok" if res.get("ok") else f"FAILED ({res.get('error')})"
        skipped = res.get("skipped")
        print(f"  post-update {name}: {f'skipped ({skipped})' if skipped else state}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
