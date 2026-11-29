"""Check the settings panel in real Chromium against a local harbour: layout at phone, tablet
and desktop widths, Esc and M, each music choice, Auto handing music back to the scene, and
volume and graphics quality applying at once and surviving a reload."""
import argparse
import json
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "vm"))
from check import Chrome, start

SIZES = [("phone", 360, 780, 2, True), ("tablet", 768, 1024, 2, True), ("desktop", 1440, 900, 1, False)]

# Every visible control must be the topmost element at its own centre (nothing covers it), and
# the gear and the open panel must not intersect any other visible HUD control. Intersections
# with the captain entry panel are recorded separately.
LAYOUT = """
    const root = document.querySelector('.fs-root');
    const panel = root.querySelector('.fs-panel');
    const mine = el => root.contains(el);
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const hit = el => { const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return 'offscreen';
      const top = document.elementFromPoint(x, y);
      return top === el || el.contains(top) || (el.tagName === 'INPUT' && top?.htmlFor === el.id) ? null
        : (top ? top.tagName + '.' + top.className : 'none'); };
    const ours = [...root.querySelectorAll('button, input, select, label')].filter(el =>
      visible(el) && !(el.tagName === 'INPUT' && el.type === 'radio'));
    const covered = ours.map(el => [el.textContent || el.getAttribute('aria-label') || el.id, hit(el)])
      .filter(([, h]) => h);
    const box = el => el.getBoundingClientRect();
    const meet = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const others = [...document.querySelectorAll('button, input, select, label, aside, .hv-touch, .hv-note')]
      .filter(el => !mine(el) && visible(el));
    const front = panel.hidden ? [root.querySelector('.fs-gear')] : [panel];
    const meets = list => list.filter(o => front.some(f => meet(box(f), box(o))))
      .map(o => o.tagName + '#' + o.id + '.' + o.className);
    const page = o => o.closest('aside');
    const clash = meets(others.filter(o => !page(o)));
    const page_clash = panel.hidden ? meets(others.filter(page)) : [];
    const r = box(front[0]);
    return { open: !panel.hidden, covered, clash, page_clash, scroll: document.documentElement.scrollWidth > innerWidth,
      rect: [r.left, r.top, r.right, r.bottom].map(Math.round), viewport: [innerWidth, innerHeight] };
"""

SCENE = """
    const { createHarbourView } = await import('/game/harbour.js');
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh';
    const hud = document.createElement('main');
    hud.style.cssText = 'position:fixed;inset:0';
    hud.append(canvas);
    document.body.replaceChildren(hud);
    window.sea = createHarbourView(canvas, { hudRoot: hud, reducedMotion: true });
    window.moor = moored => sea.applyFrame({ tick: Date.now(), timeOfDay: 0, wind: { dir: 0.4, speed: 6 },
      ships: [{ id: 7, x: 30, z: -20, heading: 0.4, heel: 0, trim: 0.5, anchored: moored, moored,
        isSelf: true, isAgent: false, owner: 'Marlinspike', lod: 'near' }] });
    moor(false);
    await new Promise(r => setTimeout(r, 300));
    return { settings: __fleetAudio.settings, quality: __fleetSettings.quality };
"""


def metrics(chrome, width, height, scale, mobile):
    chrome.call("POST", "/goog/cdp/execute", {"cmd": "Emulation.setDeviceMetricsOverride", "params": {
        "width": width, "height": height, "deviceScaleFactor": scale, "mobile": mobile}})


def press(chrome, x, y):
    chrome.call("POST", "/actions", {"actions": [{"type": "pointer", "id": "mouse",
        "parameters": {"pointerType": "mouse"}, "actions": [
            {"type": "pointerMove", "x": x, "y": y, "duration": 0},
            {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]}]})
    chrome.call("DELETE", "/actions")


def playing(chrome, key):
    """Wait until `key` is the audible track: playing, advancing and faded fully in."""
    return chrome.wait_js(f"""(() => {{ const a = window.__fleetAudio, g = a.gains(), t = a.tracks()['{key}'];
        if (!a.ready() || a.current !== '{key}' || !t || t.paused || g['{key}'] < 0.95) return false;
        window.__mark ??= {{}};
        const m = window.__mark['{key}'] ??= {{ at: t.time }};
        return t.time > m.at + 0.5 && {{ current: a.current, time: t.time, gain: g['{key}'],
          others: Object.entries(a.tracks()).filter(([k, v]) => k !== '{key}' && !v.paused).map(([k]) => k) }};
      }})()""")


def check(args):
    results = {"layout": {}}
    args.evidence.mkdir(parents=True, exist_ok=True)
    shots = args.evidence / "shots"
    shots.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as scratch, ExitStack() as stack:
        path = Path(scratch)
        port = stack.enter_context(start([args.harbour, "0"], args.evidence / "harbour.log",
                                         r"^LISTEN 127\.0\.0\.1:(\d+)$"))
        driver = stack.enter_context(start([args.chromedriver, "--port=0"], path / "driver.log",
                                           r"started successfully on port (\d+)"))
        origin = f"http://127.0.0.1:{port}"
        chrome = Chrome(driver, args, path, path / "profile", netlog=False)
        stack.callback(chrome.quit)

        # 1. Layout on the shipped page: closed and open at each width, nothing covered or clashing.
        for name, width, height, scale, mobile in SIZES:
            metrics(chrome, width, height, scale, mobile)
            chrome.go(origin + "/")
            chrome.wait_js("document.querySelector('.fs-gear')")
            time.sleep(1.5)
            closed = chrome.guest(LAYOUT)
            chrome.screenshot(shots / f"{name}-closed.png")
            chrome.guest("document.querySelector('.fs-gear').click()")
            time.sleep(0.4)
            opened = chrome.guest(LAYOUT)
            chrome.screenshot(shots / f"{name}-open.png")
            results["layout"][name] = {"closed": closed, "open": opened}
            for state in (closed, opened):
                assert not state["page_clash"] and not state["covered"] and not state["clash"] and not state["scroll"], (name, state)
            assert opened["open"] and not closed["open"]
            print(f"{name} {width}px: gear {closed['rect']}, panel {opened['rect']}, nothing covered."
                  + (f" Gear meets the start flow's entry panel: {closed['page_clash']}" if closed["page_clash"] else ""),
                  flush=True)

        # 2. Esc opens and closes; M mutes from the helm.
        metrics(chrome, 1280, 800, 1, False)
        chrome.go(origin + "/licenses")
        chrome.guest(SCENE)
        press(chrome, 640, 600)  # first gesture starts audio
        playing(chrome, "sail")
        chrome.key("")
        esc_open = chrome.guest("return __fleetSettings.open && document.activeElement.className")
        chrome.key("")
        esc_shut = chrome.guest("return { open: __fleetSettings.open, focus: document.activeElement.className }")
        assert esc_open == "fs-close" and esc_shut == {"open": False, "focus": "fs-gear"}, (esc_open, esc_shut)
        chrome.guest("document.activeElement.blur()")
        chrome.key("m")
        muted = chrome.wait_js("__fleetAudio.settings.muted && __fleetAudio.gains().master < 0.01"
                               " && document.querySelector('.fs-switch').getAttribute('aria-checked')")
        chrome.key("m")
        unmuted = chrome.wait_js("!__fleetAudio.settings.muted && __fleetAudio.gains().master > 0.99")
        assert muted == "false" and unmuted
        results["keys"] = {"esc": [esc_open, esc_shut], "m": [muted, unmuted]}
        print("Esc opened the panel (focus on Close) and closed it (focus back on the gear); M muted.",
              flush=True)

        # 3. Each fixed choice plays that track; Next steps the choice; Auto hands music back to the scene.
        chrome.key("")
        picks = {}
        for key in ("sail", "crew", "dusk", "sea"):
            chrome.guest(f"const s = document.querySelector('.fs-panel select'); s.value = '{key}';"
                         " s.dispatchEvent(new Event('change', { bubbles: true }))")
            picks[key] = playing(chrome, key)
            assert picks[key]["others"] == [] or all(
                chrome.guest(f"return __fleetAudio.gains()['{o}']") < 0.05 for o in picks[key]["others"])
            chrome.screenshot(shots / f"track-{key}.png") if key == "sea" else None
        chrome.guest("[...document.querySelectorAll('.fs-panel .fs-btn')].find(b => b.textContent === 'Next track').click()")
        nxt = playing(chrome, "sail")
        assert chrome.guest("return __fleetAudio.settings.track") == "sail"
        chrome.guest("moor(true)")
        time.sleep(1)
        fixed_moored = chrome.guest("return __fleetAudio.current")
        assert fixed_moored == "sail"
        chrome.guest("const s = document.querySelector('.fs-panel select'); s.value = 'auto';"
                     " s.dispatchEvent(new Event('change', { bubbles: true }))")
        auto_moored = playing(chrome, "dusk")
        chrome.guest("moor(false)")
        auto_sailing = chrome.wait_js("""(() => { const a = __fleetAudio;
            return ['sail', 'crew'].includes(a.current) && a.gains()[a.current] > 0.95 && a.current; })()""")
        results["music"] = {"picks": picks, "next": nxt, "fixed_while_moored": fixed_moored,
                            "auto_moored": auto_moored, "auto_sailing": auto_sailing}
        print("Sailing theme, Crew shanty, Harbour dusk and Open sea each played; Next moved to the "
              f"Sailing theme; Auto played dusk while moored and {auto_sailing} under way.", flush=True)

        # 4. Volume and quality apply at once and survive a reload.
        before = chrome.guest("return { w: document.querySelector('canvas').width, dpr: devicePixelRatio }")
        metrics(chrome, 1280, 800, 2, False)
        # The automatic default can be Low on a two-core device.
        chrome.evaluate("document.querySelector('.fs-seg input[value=high]').click()")
        high = chrome.wait_js("devicePixelRatio === 2 && document.querySelector('canvas').width === 2560 && 2560")
        chrome.guest("""
            const [music, fx] = document.querySelectorAll('.fs-panel input[type=range]');
            music.value = '0.25'; music.dispatchEvent(new Event('input', { bubbles: true }));
            fx.value = '0.6'; fx.dispatchEvent(new Event('input', { bubbles: true }));
            document.querySelector('.fs-seg input[value=low]').click();
            await new Promise(r => setTimeout(r, 400));
        """)
        applied = chrome.wait_js("""(() => { const g = __fleetAudio.gains();
            return Math.abs(g.music - 0.25) < 0.01 && Math.abs(g.effects - 0.6) < 0.01 && {
              gains: { music: g.music, effects: g.effects }, canvas: document.querySelector('canvas').width,
              quality: __fleetSettings.quality }; })()""")
        assert high == 2560 and applied["canvas"] == 1280 and applied["quality"] == "low", (high, applied)
        chrome.guest("sea.dispose()")
        chrome.go(origin + "/licenses")
        reloaded = chrome.guest(SCENE)
        assert reloaded == {"settings": {"muted": False, "music": 0.25, "effects": 0.6, "track": "auto"},
                            "quality": "low"}, reloaded
        ui = chrome.guest("""const p = document.querySelector('.fs-panel');
            return { ranges: [...p.querySelectorAll('input[type=range]')].map(i => i.value),
              quality: p.querySelector('.fs-seg input:checked').value, canvas: document.querySelector('canvas').width }""")
        assert ui == {"ranges": ["0.25", "0.6"], "quality": "low", "canvas": 1280}, ui
        press(chrome, 640, 600)
        after = chrome.wait_js("""(() => { const g = __fleetAudio.gains();
            return g && __fleetAudio.ready() && Math.abs(g.music - 0.25) < 0.01 && Math.abs(g.effects - 0.6) < 0.01
              && { music: g.music, effects: g.effects }; })()""")
        results["persistence"] = {"before": before, "high_canvas": high, "applied": applied,
                                  "reloaded": reloaded, "ui": ui, "after_gesture": after}
        print(f"Low quality dropped the canvas from {high} to {applied['canvas']} px at DPR 2; volumes "
              "and quality applied at once and survived a reload.", flush=True)
        chrome.guest("sea.dispose()")
        chrome.capture(args.evidence)
    (args.evidence / "results.json").write_text(json.dumps(results, indent=2))
    print("Settings ending check passed.", flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--harbour", required=True)
    p.add_argument("--evidence", type=Path, required=True)
    p.add_argument("--chromedriver", default="chromedriver")
    p.add_argument("--chrome")
    p.add_argument("--chrome-arg", action="append", default=[])
    check(p.parse_args())
