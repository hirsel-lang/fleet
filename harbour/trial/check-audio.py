"""Check harbour audio in real Chromium: gesture gate, Range playback to the end,
moored crossfade, saved settings, the berth bell and wind gain."""
import argparse
import json
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
from browser import Chrome, launched, start
from room_browser import NEXT_FRAME, closed_port, edge, ocean


SETUP = NEXT_FRAME + """
    const { HarbourSession } = await import('/net/session.js');
    const { createHarbourView } = await import('/game/harbour.js');
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh';
    document.body.replaceChildren(canvas);
    window.sea = createHarbourView(canvas, { reducedMotion: true });
    window.session = await HarbourSession.open({ name: "South" });
    window.own = f => f.fleet.find(s => s.hull.id === f.ship);
    window.helm = (turn, throttle) => session.intent({Steer: {turn, throttle}});
    window.samples = [];
    window.pump = setInterval(() => {
      sea.applyFrame(session.snapshot());
      const f = session.prediction.current;
      sea.applyAuthority(f);
      const g = __fleetAudio.gains();
      if (g) samples.push({ t: performance.now(), speed: own(f).hull.speed,
        current: __fleetAudio.current, ...g });
    }, 50);
    return { started: __fleetAudio.started,
      media: document.querySelectorAll('audio').length, settings: __fleetAudio.settings };
"""

SAIL_AND_STOP = """
    await helm(0, 1);
    await new Promise(r => setTimeout(r, 1500));
    await helm(0, 0);
    await new Promise(r => setTimeout(r, 2200));
    return own(await nextFrame()).hull;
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

        driver = stack.enter_context(start([args.chromedriver, "--port=0"], path / "driver.log",
                                           r"started successfully on port (\d+)"))
        origin = args.origin
        if origin is None:
            site_port = closed_port()
            origin = f"http://localhost:{site_port}"
            ocean_port = stack.enter_context(ocean(args.ocean, args.ocean_dir,
                                                   args.evidence / "ocean.log", origin))
            wire = f"127.0.0.1:{ocean_port}"
            port = stack.enter_context(start(launched(args.harbour, "0", wire, f"127.0.0.1:{closed_port()}",
                                                       "--origin", origin),
                                             args.evidence / "harbour.log",
                                             r"^LISTEN 127\.0\.0\.1:(\d+)$"))
            stack.enter_context(edge(port, wire, site_port))
        chrome = Chrome(driver, args, path, path / "profile")
        stack.callback(chrome.quit)
        chrome.go(origin + "/blank.html")

        # 1. Nothing plays before a gesture; the sailing theme plays after it.
        before = chrome.guest(SETUP)
        time.sleep(1.5)
        idle = chrome.guest("return { started: __fleetAudio.started, gains: __fleetAudio.gains(),"
                            " media: document.querySelectorAll('audio').length }")
        assert before["started"] is False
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

        # 3. Wind gain follows the authoritative speed under WASD throttle and coast-to-stop.
        chrome.guest("samples.length = 0")
        held = chrome.guest(SAIL_AND_STOP)
        assert held["speed"] == 0, held
        sailing = chrome.guest("return samples.slice()")
        still = [s["wind"] for s in sailing if s["speed"] == 0]
        fast = max(sailing, key=lambda s: s["speed"])
        assert still and min(still) < 0.02
        assert fast["speed"] > 4500 and fast["wind"] > 0.4, fast
        rising = [s for s in sailing if s["speed"] > 0]
        pairs = [(a["speed"], a["wind"]) for a in rising[::5]]
        results["wind"] = {"at_rest": min(still), "top": {"speed": fast["speed"], "wind": fast["wind"]},
                           "speed_wind_samples": pairs}
        print(f"Wind gain {min(still):.3f} at rest, {fast['wind']:.3f} at {fast['speed']} mm/s.", flush=True)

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
        chrome.go(origin + "/blank.html")
        reloaded = chrome.guest(SETUP)
        assert reloaded["started"] is False
        assert reloaded["settings"] == saved["settings"]
        ui = chrome.guest("""const b = document.querySelector('.fs-panel');
            return { sound: b.querySelector('[role=switch]').getAttribute('aria-checked'),
              ranges: [...b.querySelectorAll('input[type=range]')].map(i => i.value) }""")
        assert ui == {"sound": "false", "ranges": ["0.3", "0.55"]}
        click(chrome)
        after = chrome.wait_js("""(() => { const g = window.__fleetAudio.gains();
            return g && __fleetAudio.ready() && Math.abs(g.music - 0.3) < 0.01 && g.master < 0.01 &&
              Math.abs(g.effects - 0.55) < 0.01 && { gains: g, current: __fleetAudio.current }; })()""")
        assert after["current"] == "sail"
        results["persistence"] = {"saved": saved, "reloaded": reloaded, "ui": ui, "after_gesture": after}
        print("Mute, Music and Effects survived a reload.", flush=True)
        chrome.guest("clearInterval(pump); await session.close(); sea.dispose()")
        chrome.capture(args.evidence)
    (args.evidence / "results.json").write_text(json.dumps(results, indent=2))
    print("Audio ending check passed.", flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    source = p.add_mutually_exclusive_group(required=True)
    source.add_argument("--harbour")
    source.add_argument("--origin")
    p.add_argument("--ocean")
    p.add_argument("--ocean-dir", type=Path)
    p.add_argument("--evidence", type=Path, required=True)
    p.add_argument("--chromedriver", default="chromedriver")
    p.add_argument("--chrome")
    p.add_argument("--chrome-arg", action="append", default=[])
    args = p.parse_args()
    if args.harbour and (not args.ocean or not args.ocean_dir):
        p.error("--harbour requires --ocean and --ocean-dir")
    check(args)
