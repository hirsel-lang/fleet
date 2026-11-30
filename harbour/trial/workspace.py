"""Stage package sources for tests that supply their own gateway grants."""
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def gateway_fixture(destination, *, capture=False):
    destination.mkdir()
    for name in ("hirsel.hcfg", "hirsel.lock"):
        shutil.copy2(ROOT / name, destination)
    for name in ("harbour", "sim", "launcher"):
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
