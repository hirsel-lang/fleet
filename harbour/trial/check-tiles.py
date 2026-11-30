"""Sail tile painter: the law, decode and upload timings, scene frame times and a shot.

Serves web/ on loopback and drives the one Chrome for Testing pair through WebDriver:
  law      web/game/tilelaw/law.html: readback equals the source frame (GUEST-SPEC §9 Browser)
  measure  per-frame apply and upload times at Full tier for typing, scroll and full redraw
  scene    the scene viewer with 0, 1 and 4 painted sails: frame-time p95, and a shot
Software GL numbers compare only with each other.
"""
import argparse
import base64
import json
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
import browser  # noqa: E402

CHROME = Path.home() / ".local/share/hirsel-browser/current"
GL = ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]


def fixture_cases(root):
    """Lane 8043's tile fixtures, base64 for the page."""
    def b64(path):
        return base64.b64encode(path.read_bytes()).decode()
    cases = []
    for case in sorted(p for p in root.iterdir() if (p / "case.json").is_file()):
        meta = json.loads((case / "case.json").read_text())
        cases.append({"name": case.name, "rw": meta["rw"], "rh": meta["rh"],
                      "last": b64(case / f"source-{meta['frames'] - 1}.rgba"),
                      "tiers": [{**t, "stream": b64(case / f"tier{t['t']}.stream"),
                                 "final": b64(case / f"tier{t['t']}-final.rgba")} for t in meta["tiers"]]})
    return cases


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument("--shots", type=Path)
    parser.add_argument("--part", action="append", choices=["law", "measure", "scene"])
    parser.add_argument("--seconds", type=float, default=10)
    args = parser.parse_args()
    parts = args.part or ["law", "measure", "scene"]
    evidence = args.evidence.resolve()
    evidence.mkdir(parents=True, exist_ok=True)
    report = {}
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        tmp = Path(tmp)
        port = stack.enter_context(browser.start(
            [sys.executable, "-u", "-m", "http.server", "0", "--bind", "127.0.0.1", "--directory", str(ROOT / "web")],
            evidence / "http.log", r"port (\d+)"))
        origin = f"http://127.0.0.1:{port}"
        driver = stack.enter_context(browser.start(
            [str(CHROME / "chromedriver"), "--port=0"], evidence / "driver.log", r"started successfully on port (\d+)"))
        c = browser.Chrome(driver, SimpleNamespace(chrome=str(CHROME / "chrome"), chrome_arg=GL), tmp, tmp / "profile", netlog=False)
        stack.callback(c.quit)
        c.call("POST", "/timeouts", {"script": 600000})
        if "law" in parts:
            c.go(origin + "/game/tilelaw/law.html")
            report["law"] = c.guest("return await window.__law")
            print(json.dumps(report["law"], indent=1))
            fixtures = ROOT / "guest/tiles/fixtures"
            if fixtures.is_dir():
                report["fixtures"] = c.guest("return await window.__fixtures(arguments[0])", fixture_cases(fixtures))
                print(json.dumps(report["fixtures"], indent=1))
        if "measure" in parts:
            c.go(origin + "/game/tilelaw/law.html?mode=measure")
            report["measure"] = c.guest("return await window.__law")
            print(json.dumps(report["measure"], indent=1))
        if "scene" in parts:
            c.call("POST", "/window/rect", {"width": 1280, "height": 800})
            report["scene"] = {}
            for n in (0, 1, 4):
                c.go(f"{origin}/game/scene/?tod=golden&t=8&tiles={n}")
                c.guest("""while (!window.__harbour || (arguments[0] && !window.__harbour.tiles?.painters.every(p => p.live)))
                             await new Promise(r => setTimeout(r, 50));
                           await new Promise(r => setTimeout(r, 2000));""", n)
                if n == 1 and args.shots:
                    args.shots.mkdir(parents=True, exist_ok=True)
                    c.screenshot(args.shots.resolve() / "tiles-sail.png")
                result = c.guest("""const h = window.__harbour;
                    h.perf.raf.length = 0; h.perf.cpu.length = 0;
                    await new Promise(r => setTimeout(r, arguments[0] * 1000));
                    const t = h.tiles ? h.tiles.painters.map(p => ({ ...p.stats, live: p.live, holding: p.holding })) : [];
                    const q = (a, f) => +([...a].sort((x, y) => x - y)[Math.floor(a.length * f)] ?? NaN).toFixed(1);
                    return { frames: h.perf.raf.length, rafP50: q(h.perf.raf, .5), rafP95: q(h.perf.raf, .95),
                             cpuP50: q(h.perf.cpu, .5), cpuP95: q(h.perf.cpu, .95), painters: t };""", args.seconds)
                report["scene"][f"sails{n}"] = result
                print(n, json.dumps(result))
    (evidence / "tiles.json").write_text(json.dumps(report, indent=1) + "\n")
    law = report.get("law")
    if law is not None and not law.get("ok"):
        sys.exit("tile law failed")
    if any(f["painterBytesOff"] or f["broken"] or f["gaps"] for f in report.get("fixtures", [])):
        sys.exit("painter disagrees with the guest/tiles fixtures")


if __name__ == "__main__":
    main()
