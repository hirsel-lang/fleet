"""Check harbour audio in real Chromium: gesture gate, Range playback to the end,
moored crossfade, saved settings, cross-origin isolation, the berth bell and wind gain."""
import argparse
import json
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "vm"))
from check import Chrome, RELEASE, start
from room_browser import NEXT_FRAME, edge


@contextmanager
def ocean(args):
    with subprocess.Popen([args.ocean], cwd=args.ocean_dir) as process:
        try:
            yield
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait()


SETUP = NEXT_FRAME + """
    const { HarbourSession } = await import('/net/session.js');
    const { createHarbourView } = await import('/game/harbour.js');
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh';
    document.body.replaceChildren(canvas);
    window.sea = createHarbourView(canvas, { reducedMotion: true });
    window.session = await HarbourSession.open({ name: "South" });
    window.own = f => f.fleet.find(s => s.hull.id === f.ship);
    window.helm = (turn, anchored) => session.intent({Steer: {turn, sheet: -1, anchored}});
    window.samples = [];
    window.pump = setInterval(() => {
      sea.applyFrame(session.snapshot());
      const f = session.prediction.current;
      sea.applyAuthority(f);
      const g = __fleetAudio.gains();
      if (g) samples.push({ t: performance.now(), speed: own(f).hull.speed, berth: own(f).berth,
        current: __fleetAudio.current, bells: __fleetAudio.counts.bell, ...g });
    }, 50);
    return { isolated: self.crossOriginIsolated, started: __fleetAudio.started,
      media: document.querySelectorAll('audio').length, settings: __fleetAudio.settings };
"""

SAIL_TO_RING = """
    // The direct trip from spawn to the ring can stay at the paddling floor.
    // Sail an open-water leg first so the wind gain exercises a powered reach.
    const route = [{x: -45000, z: 17000}, {x: -23393, z: 7283}];
    let frame = await nextFrame();
    const start = BigInt(frame.tick);
    while (route.length) {
      const ship = own(frame), h = ship.hull;
      const dx = route[0].x - h.x, dz = route[0].z - h.z;
      if (Math.hypot(dx, dz) <= 3650) { route.shift(); continue; }
      if (BigInt(frame.tick) - start > 900n) throw Error('never reached ring 3');
      const course = Math.atan2(dz, dx) * 180 / Math.PI;
      const delta = (course - h.heading + 540) % 360 - 180;
      const turn = Math.abs(delta) < 6 ? 0 : Math.sign(delta);
      frame = ship.helm.anchored || ship.helm.turn !== turn ? await helm(turn, false)
        : await nextFrame();
    }
    return own(await helm(0, true)).hull;
"""


def click(chrome):
    chrome.call("POST", "/actions", {"actions": [{"type": "pointer", "id": "mouse",
        "parameters": {"pointerType": "mouse"}, "actions": [
            {"type": "pointerMove", "x": 450, "y": 600, "duration": 0},
            {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]}]})
    chrome.call("DELETE", "/actions")


def check(args):
    results = {}
    args.evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as scratch, ExitStack() as stack:
        path = Path(scratch)
        port = stack.enter_context(start([args.harbour, "0"], args.evidence / "harbour.log",
                                         r"^LISTEN 127\.0\.0\.1:(\d+)$"))
        driver = stack.enter_context(start([args.chromedriver, "--port=0"], path / "driver.log",
                                           r"started successfully on port (\d+)"))
        origin = stack.enter_context(edge(port))
        (args.ocean_dir / "ocean-config/origin").write_text(origin)
        stack.enter_context(ocean(args))
        chrome = Chrome(driver, args, path, path / "profile")
        stack.callback(chrome.quit)
        chrome.go(origin + "/licenses")
        links = chrome.guest("return [...document.links].map(link => link.href)")
        assert links == [f"https://github.com/hirsel-lang/fleet/releases/tag/{RELEASE['release']}"]

        # 1. Nothing plays before a gesture; the sailing theme plays after it.
        before = chrome.guest(SETUP)
        time.sleep(1.5)
        idle = chrome.guest("return { started: __fleetAudio.started, gains: __fleetAudio.gains(),"
                            " media: document.querySelectorAll('audio').length }")
        assert before["isolated"] is True and before["started"] is False
        assert idle["started"] is False and idle["gains"] is None
        click(chrome)
        playing = chrome.wait_js("""(() => { const a = window.__fleetAudio, t = a.tracks().sail;
            return a.started && a.state === 'running' && t && !t.paused && t.time > 1 && a.ready()
              && { current: a.current, time: t.time, gains: a.gains() }; })()""")
        assert playing["current"] == "sail" and playing["gains"]["sail"] > 0.5
        results["gesture"] = {"before": before, "idle": idle, "after": playing}
        print("No audio before the gesture; the sailing theme plays after it.", flush=True)

        # 2. Seek near the end: the Range-loaded track plays to its last frame,
        # then the crew variant takes over.
        tail = chrome.guest("""
            const m = __fleetAudio.media('sail');
            const duration = m.duration;
            m.currentTime = duration - 4;
            const ended = await new Promise((ok, no) => {
              m.addEventListener('ended', () => ok(m.currentTime), { once: true });
              m.addEventListener('error', () => no(Error('media error ' + m.error?.code)), { once: true });
              setTimeout(() => no(Error('stalled at ' + m.currentTime)), 15000);
            });
            await new Promise(r => setTimeout(r, 1500));
            return { duration, ended, error: m.error, current: __fleetAudio.current,
              crew: __fleetAudio.tracks().crew };
        """)
        assert tail["error"] is None and tail["ended"] >= tail["duration"] - 0.1
        assert tail["current"] == "crew" and not tail["crew"]["paused"]
        results["seek_to_end"] = tail
        print(f"Seeked to {tail['duration'] - 4:.1f} s; played to {tail['ended']:.2f} of "
              f"{tail['duration']:.2f} s, then the crew variant.", flush=True)

        # 3. Wind gain follows the authoritative speed; 4. the bell sounds on a real berth grant;
        # 5. mooring crossfades to dusk.
        chrome.guest("samples.length = 0")
        held = chrome.guest(SAIL_TO_RING)
        assert held["speed"] == 0
        sailing = chrome.guest("return samples.slice()")
        moored = chrome.guest("""
            const bellsBefore = __fleetAudio.counts.bell;
            samples.length = 0;
            const frame = await session.intent({Moor: 3});
            const deadline = performance.now() + 4000;
            let bellPeak = 0;
            while (performance.now() < deadline) {
              bellPeak = Math.max(bellPeak, __fleetAudio.gains().bell);
              await new Promise(r => setTimeout(r, 20));
            }
            return { berth: own(frame).berth, bellsBefore, bells: __fleetAudio.counts.bell, bellPeak,
              samples: samples.slice(), current: __fleetAudio.current };
        """)
        assert moored["berth"] == 3
        assert moored["bellsBefore"] == 0 and moored["bells"] == 1 and moored["bellPeak"] > 0.5
        assert moored["current"] == "dusk"
        fade = [(s["crew"], s["dusk"]) for s in moored["samples"] if s["berth"] == 3]
        assert fade[0][1] < 0.5 and fade[-1][1] > 0.95 and fade[-1][0] < 0.05
        assert any(0.1 < d < 0.9 and 0.1 < c < 0.9 for c, d in fade)
        still = [s["wind"] for s in sailing if s["speed"] == 0]
        fast = max(sailing, key=lambda s: s["speed"])
        assert still and min(still) < 0.02
        assert fast["speed"] > 1500 and fast["wind"] > 0.15, fast
        rising = [s for s in sailing if s["speed"] > 0]
        pairs = [(a["speed"], a["wind"]) for a in rising[::10]]
        results["wind"] = {"at_anchor": min(still), "top": {"speed": fast["speed"], "wind": fast["wind"]},
                           "speed_wind_samples": pairs}
        results["bell"] = {k: moored[k] for k in ("berth", "bellsBefore", "bells", "bellPeak")}
        results["crossfade"] = {"crew_dusk": fade[::5], "current": moored["current"]}
        print(f"Wind gain {min(still):.3f} at anchor, {fast['wind']:.3f} at {fast['speed']} mm/s.", flush=True)
        print(f"Berth 3 granted by the harbour: bell fired once (gain peak {moored['bellPeak']:.2f}).",
              flush=True)
        print(f"Mooring crossfaded crew {fade[0][0]:.2f}->{fade[-1][0]:.2f}, "
              f"dusk {fade[0][1]:.2f}->{fade[-1][1]:.2f}.", flush=True)

        # 6. Horn on H, local only.
        chrome.key("h")
        horn = chrome.guest("await new Promise(r => setTimeout(r, 100));"
                            " return { horns: __fleetAudio.counts.horn, gain: __fleetAudio.gains().horn }")
        assert horn["horns"] == 1 and horn["gain"] > 0.5

        # 7. Mute and volumes survive a reload.
        chrome.key("m")
        chrome.guest("""
            const [music, fx] = document.querySelectorAll('.fs-panel input[type=range]');
            music.value = '0.3'; music.dispatchEvent(new Event('input', { bubbles: true }));
            fx.value = '0.55'; fx.dispatchEvent(new Event('input', { bubbles: true }));
            await new Promise(r => setTimeout(r, 300));
        """)
        saved = chrome.guest("return { settings: __fleetAudio.settings, gains: __fleetAudio.gains() }")
        assert saved["settings"] == {"muted": True, "music": 0.3, "effects": 0.55, "track": "auto"}
        assert saved["gains"]["master"] < 0.01
        chrome.guest("clearInterval(pump); await session.close(); sea.dispose()")
        chrome.go(origin + "/licenses")
        reloaded = chrome.guest(SETUP)
        assert reloaded["isolated"] is True and reloaded["started"] is False
        assert reloaded["settings"] == saved["settings"]
        ui = chrome.guest("""const b = document.querySelector('.fs-panel');
            return { sound: b.querySelector('[role=switch]').getAttribute('aria-checked'),
              ranges: [...b.querySelectorAll('input[type=range]')].map(i => i.value) }""")
        assert ui == {"sound": "false", "ranges": ["0.3", "0.55"]}
        click(chrome)
        after = chrome.wait_js("""(() => { const g = window.__fleetAudio.gains();
            return g && __fleetAudio.ready() && Math.abs(g.music - 0.3) < 0.01 && g.master < 0.01 &&
              Math.abs(g.effects - 0.55) < 0.01 && { gains: g, current: __fleetAudio.current,
              isolated: self.crossOriginIsolated }; })()""")
        assert after["isolated"] is True and after["current"] == "dusk"
        results["persistence"] = {"saved": saved, "reloaded": reloaded, "ui": ui, "after_gesture": after}
        print("Mute, Music and Effects survived a reload; crossOriginIsolated stayed true.", flush=True)
        chrome.guest("clearInterval(pump); await session.close(); sea.dispose()")
        chrome.capture(args.evidence)
    (args.evidence / "results.json").write_text(json.dumps(results, indent=2))
    print("Audio ending check passed.", flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--harbour", required=True)
    p.add_argument("--ocean", required=True)
    p.add_argument("--ocean-dir", type=Path, required=True)
    p.add_argument("--evidence", type=Path, required=True)
    p.add_argument("--chromedriver", default="chromedriver")
    p.add_argument("--chrome")
    p.add_argument("--chrome-arg", action="append", default=[])
    check(p.parse_args())
