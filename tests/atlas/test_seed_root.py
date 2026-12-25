"""The seed script must honour the home its caller names.

``atlas/seed.py`` used to read only ``LOCALAPPDATA``, so a smoke test running against an isolated
``SAVANT_HOME`` silently rewrote the live install's vault. These tests pin the root to the
environment the caller controls, and pin the legacy default so the fix cannot quietly move an
install that sets no ``HERMES_HOME``.

Each case imports the module in a fresh interpreter: ``DEFAULT_ROOT`` is computed at import time,
so reusing an imported module would assert against a value some earlier test already fixed.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def _module_default_root(overrides: dict[str, str], *, drop: tuple[str, ...] = ()) -> Path:
    """``atlas.seed.DEFAULT_ROOT`` as a fresh interpreter computes it under *overrides*."""
    env = {key: value for key, value in os.environ.items() if key not in drop}
    env.update(overrides)
    proc = subprocess.run(
        [sys.executable, "-c", "import atlas.seed as seed; print(seed.DEFAULT_ROOT)"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )
    assert proc.returncode == 0, f"stderr tail: {proc.stderr[-2000:]!r}"
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    assert lines, f"no stdout: {proc.stdout!r} stderr tail: {proc.stderr[-2000:]!r}"
    return Path(lines[-1].strip())


def test_default_root_follows_hermes_home(tmp_path: Path) -> None:
    """A caller that names a home seeds that home, never the live install."""
    home = tmp_path / "isolated-home"
    stray = tmp_path / "Local"

    root = _module_default_root({"HERMES_HOME": str(home), "LOCALAPPDATA": str(stray)})

    assert root == home / "atlas"
    assert str(stray) not in str(root)


def test_default_root_keeps_the_savant_install_without_hermes_home(tmp_path: Path) -> None:
    """With no ``HERMES_HOME`` the legacy ``%LOCALAPPDATA%\\Savant\\home`` default still holds."""
    local_appdata = tmp_path / "Local"

    root = _module_default_root({"LOCALAPPDATA": str(local_appdata)}, drop=("HERMES_HOME",))

    assert root == local_appdata / "Savant" / "home" / "atlas"
