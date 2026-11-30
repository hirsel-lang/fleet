"""Shared trial plumbing: the run id, dev addresses and gateway fixtures."""
import json
import os
import re
import shutil
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def run_id():
    """This run's id. Its systemd units are `<id>.slice` and `<id>-*.scope`."""
    value = os.environ.get("FLEET_RUN_ID", "")
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,40}", value):
        raise SystemExit("Set FLEET_RUN_ID to this run's id (lowercase letters, digits and -); "
                         "its systemd units are <id>.slice and <id>-*.scope")
    return value


def dev_address(member, timeout=900):
    """The public address a live `hirsel dev` session bound for a workspace member."""
    record = ROOT / member / ".hirsel-dev/addresses.json"
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            address = json.loads(record.read_text())
        except (OSError, ValueError):
            address = None
        if address and Path(f"/proc/{address['pid']}").exists():
            return address["public"]
        time.sleep(0.2)
    raise RuntimeError(f"hirsel dev did not record {member}'s address")


def gateway_fixture(destination, *, capture=False):
    destination.mkdir()
    for name in ("hirsel.hcfg", "hirsel.lock"):
        shutil.copy2(ROOT / name, destination)
    for name in ("harbour", "sim", "launcher", "guest"):
        shutil.copytree(ROOT / name, destination / name,
                        ignore=shutil.ignore_patterns("*.py", "__pycache__", ".hirsel-core", ".hirsel-dev"))
    manifest = destination / "harbour/hirsel.hcfg"
    source = manifest.read_text()
    start = source.index("    program: Some(Program(")
    end = source.index("    dependencies:", start)
    source = source[:start] + source[end:]
    if capture:
        shutil.copy2(ROOT / "harbour/trial/boat_trial.hirsel", destination / "harbour/boat_trial.hirsel")
        anchor = 'sources: ['
        source = source.replace(anchor, anchor + '("boat_trial.hirsel", "main"), ', 1)
    manifest.write_text(source)
    return destination / "harbour"
