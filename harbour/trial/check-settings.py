"""Check the settings panel in real Chromium against a local harbour: layout at phone, tablet
and desktop widths, Esc and M, each music choice, Auto handing music back to the scene, and
volume and graphics quality applying at once and surviving a reload; and the minimap: clear of
every other control at each width (touch on for phone and tablet), oriented like the camera,
naming ships on hover and tap, N and its Settings switches persisting, and its frame cost; and the
hotbar: every button on screen, uncovered, unclipped, at least 44 px tall and answering a tap at 320, 360 and 390 px."""
import argparse
import json
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
from browser import Chrome, start
from room_browser import closed_port

# The minimap's half-width in metres (web/game/minimap.js SPAN).
SPAN = 80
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
    // The phone bottom sheet is modal (a backdrop covers the scene), so it may cover the hotbar.
    const modal = !panel.hidden && getComputedStyle(panel).position === 'fixed';
    const others = [...document.querySelectorAll('button, input, select, label, aside, .hv-hotbar, .hv-note')]
      .filter(el => !mine(el) && visible(el) && !(modal && el.closest('.hv-hotbar')));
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


# Phone widths the hotbar must fit at.
PHONES = [320, 360, 390]

# Every hotbar button a finger can see lies inside the viewport, is the topmost element at its
# centre (nothing covers it), shows its whole label, and is at least 44 px tall; the page has no
# sideways scroll. Returns the centre of the main action so the check can tap it for real.
TOUCH_FIT = """
    const bar = document.querySelector('.hv-hotbar');
    if (!bar) return { bar: false };
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const buttons = [...bar.querySelectorAll('button')].filter(el => visible(el) && !el.closest('.hb-narrow'));
    const name = el => el.getAttribute('aria-label') || el.textContent.trim();
    const out = buttons.map(el => { const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const label = el.querySelector('.hb-label');
      return { el: name(el), rect: [r.left, r.top, r.right, r.bottom].map(Math.round),
        inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
        covered: !(top === el || el.contains(top)),
        // A screen-reader-only label is a 1 px box; only a label drawn at size can be cut off.
        clipped: !!label && visible(label) && label.clientWidth > 1 && label.scrollWidth > label.clientWidth + 1,
        short: r.height < 44 }; });
    const main = bar.querySelector('[data-slot="anchor"]');
    const m = main && visible(main) ? main.getBoundingClientRect() : null;
    const r = bar.getBoundingClientRect();
    return { bar: true, count: out.length, bad: out.filter(o => !o.inside || o.covered || o.clipped || o.short),
      rect: [r.left, r.top, r.right, r.bottom].map(Math.round), scroll: document.documentElement.scrollWidth > innerWidth,
      main: m && [m.left + m.width / 2, m.top + m.height / 2],
      state: bar.querySelector('.hb-state')?.dataset.state };
"""


# The minimap is shown, inside the viewport, topmost at its centre, and meets no other visible
# control, the hotbar, the status note, the name bar of the focus view or the captain's log.
MAP_LAYOUT = """
    const root = document.querySelector('.mm-root');
    const chart = root.querySelector('.mm-chart');
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const box = el => el.getBoundingClientRect();
    const meet = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const r = box(chart);
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const others = [...document.querySelectorAll('button, input, select, label, aside, .hv-hotbar, .hv-note, .fs-gear')]
      .filter(el => !root.contains(el) && visible(el));
    return { shown: visible(chart), covered: top === chart ? null : (top ? top.tagName + '.' + top.className : 'none'),
      clash: others.filter(o => meet(r, box(o))).map(o => o.tagName + '#' + o.id + '.' + o.className),
      inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      rect: [r.left, r.top, r.right, r.bottom].map(Math.round) };
"""

# Three named captains around the harbour. The chart is centred on your ship, and `place` puts the
# other two where it has a known answer: north up, Bram 70 m along +x (right of you) and Tove 70 m
# along -z (above you). Heading up, Tove is 60 m dead ahead (straight up) and Bram 60 m to the
# camera's right, which lookAt puts along forward x up = (-cos h, sin h) for heading h (right of you).
MAP_SCENE = """
    const { createHarbourView } = await import('/game/harbour.js');
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh';
    const hud = document.createElement('main');
    hud.style.cssText = 'position:fixed;inset:0;margin:0;padding:0;max-width:none;width:auto;height:auto';
    hud.append(canvas);
    document.body.replaceChildren(hud);
    window.__ft = [];
    window.sea = createHarbourView(canvas, { hudRoot: hud, reducedMotion: true,
      onFrame: ms => __ft.push([performance.now(), ms, !document.querySelector('.mm-root').hidden]) });
    const self = { x: 30, z: -20, h: 0.4 };
    const ship = (id, owner, x, z, heading, isSelf) => ({ id, x, z, heading, heel: 0, trim: 0.5,
      anchored: false, moored: false, isSelf, isAgent: false, owner, lod: isSelf ? 'near' : 'mid' });
    window.place = mode => {
      const f = Math.sin(self.h), g = Math.cos(self.h);
      const [bram, tove] = mode === 'heading'
        ? [[self.x - 60 * g, self.z + 60 * f], [self.x + 60 * f, self.z + 60 * g]]
        : [[self.x + 70, self.z], [self.x, self.z - 70]];
      sea.applyFrame({ tick: Date.now(), timeOfDay: 0.2, wind: { dir: 2.2, speed: 6 }, ships: [
        ship(7, 'Marlinspike', self.x, self.z, self.h, true),
        ship(8, 'Bram', bram[0], bram[1], 1.9, false),
        ship(9, 'Tove', tove[0], tove[1], -2.4, false)] });
      return { bram, tove };
    };
    place('north');
    await new Promise(r => setTimeout(r, 800));
"""

# Where the chart should draw a world-frame offset from your ship (dx right, dy down, in metres at
# `span` half-width).
CHART_AT = """
    const c = document.querySelector('.mm-chart'), r = c.getBoundingClientRect();
    const s = c.clientWidth / (2 * arguments[2]);
    return [r.left + c.clientLeft + c.clientWidth / 2 + arguments[0] * s,
            r.top + c.clientTop + c.clientWidth / 2 + arguments[1] * s];
"""


def metrics(chrome, width, height, scale, mobile):
    chrome.call("POST", "/goog/cdp/execute", {"cmd": "Emulation.setDeviceMetricsOverride", "params": {
        "width": width, "height": height, "deviceScaleFactor": scale, "mobile": mobile}})
    chrome.call("POST", "/goog/cdp/execute", {"cmd": "Emulation.setTouchEmulationEnabled", "params": {
        "enabled": mobile, "maxTouchPoints": 5 if mobile else 1}})


def point(chrome, x, y, touch):
    """Hover with the mouse, or tap with a finger, at viewport point (x, y)."""
    kind = "touch" if touch else "mouse"
    steps = [{"type": "pointerMove", "x": round(x), "y": round(y), "duration": 0}]
    if touch:
        steps += [{"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]
    chrome.call("POST", "/actions", {"actions": [{"type": "pointer", "id": kind,
        "parameters": {"pointerType": kind}, "actions": steps}]})
    chrome.call("DELETE", "/actions")


def named(chrome, dx, dy, span, touch):
    x, y = chrome.evaluate(CHART_AT, dx, dy, span)
    point(chrome, x, y, touch)
    return chrome.wait_js("(() => { const t = document.querySelector('.mm-tip');"
                          " return !t.hidden && t.textContent; })()")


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
        origin = args.origin
        if origin is None:
            # The settings page needs no ocean or SFU; both peers are closed ports.
            port = stack.enter_context(start([args.harbour, "0", f"127.0.0.1:{closed_port()}",
                                              f"127.0.0.1:{closed_port()}"],
                                             args.evidence / "harbour.log",
                                             r"^LISTEN 127\.0\.0\.1:(\d+)$"))
            origin = f"http://localhost:{port}"
        driver = stack.enter_context(start([args.chromedriver, "--port=0"], path / "driver.log",
                                           r"started successfully on port (\d+)"))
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
            chrome.guest("document.querySelector('.fs-close').click()")
            chart = chrome.guest(MAP_LAYOUT)
            results["layout"][name] = {"closed": closed, "open": opened, "minimap": chart}
            assert chart["shown"] and chart["inside"] and not chart["covered"] and not chart["clash"], (name, chart)
            for state in (closed, opened):
                assert not state["page_clash"] and not state["covered"] and not state["clash"] and not state["scroll"], (name, state)
            assert opened["open"] and not closed["open"]
            print(f"{name} {width}px: gear {closed['rect']}, panel {opened['rect']}, nothing covered."
                  + (f" Gear meets the start flow's entry panel: {closed['page_clash']}" if closed["page_clash"] else "")
                  + f" Minimap {chart['rect']} clear{' of the hotbar' if mobile else ''}.",
                  flush=True)

        # 1b. The hotbar fits whole and answers a finger at each phone width, and the minimap still clears it.
        for width in PHONES:
            metrics(chrome, width, 780, 2, True)
            chrome.go(origin + "/")
            # The page ignores the helm until it has joined. Joining names the captain and paints
            # the ship's own helm on the hotbar in one step.
            chrome.wait_js("document.querySelector('.fs-gear') && document.getElementById('name').value")
            fit = chrome.guest(TOUCH_FIT)
            chart = chrome.guest(MAP_LAYOUT)
            chrome.screenshot(shots / f"touch-{width}.png")
            results["layout"][f"touch-{width}"] = {"bar": fit, "minimap": chart}
            assert fit["bar"] and fit["main"] and not fit["bad"] and not fit["scroll"], (width, fit)
            assert chart["shown"] and chart["inside"] and not chart["clash"], (width, chart)
            # A finger tap on the main action drops or weighs the anchor, and a second tap undoes it.
            before = fit["state"]
            for _ in range(2):
                point(chrome, *fit["main"], True)
                after = chrome.wait_js(f"(() => {{ const s = document.querySelector('.hb-state').dataset.state;"
                                       f" return s !== {json.dumps(before)} && s; }})()")
                assert (before == "anchored") != (after == "anchored"), (width, before, after)
                before = after
            print(f"Hotbar {width}px: {fit['rect']}, {fit['count']} buttons on screen, uncovered, whole and"
                  f" 44 px tall; a tap on the main action toggled the anchor twice;"
                  f" minimap {chart['rect']} clear of it.", flush=True)

        # 2. Esc opens and closes; M mutes from the helm.
        metrics(chrome, 1280, 800, 1, False)
        chrome.go(origin + "/blank.html")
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
            // The canvas resizes on the next frame, which software GL at 2560 px can take a while to draw.
            return Math.abs(g.music - 0.25) < 0.01 && Math.abs(g.effects - 0.6) < 0.01
              && document.querySelector('canvas').width === 1280 && {
              gains: { music: g.music, effects: g.effects }, canvas: document.querySelector('canvas').width,
              quality: __fleetSettings.quality }; })()""")
        assert high == 2560 and applied["canvas"] == 1280 and applied["quality"] == "low", (high, applied)
        chrome.guest("sea.dispose()")
        chrome.go(origin + "/blank.html")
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
        results["minimap"] = check_minimap(chrome, origin, shots)
        chrome.capture(args.evidence)
    (args.evidence / "results.json").write_text(json.dumps(results, indent=2))
    print("Settings ending check passed.", flush=True)


def check_minimap(chrome, origin, shots):
    out = {"widths": {}}
    # 5. Three captains at each width: layout, names on hover (desktop) or tap (touch), north up.
    for name, width, height, scale, mobile in SIZES:
        metrics(chrome, width, height, scale, mobile)
        chrome.go(origin + "/blank.html")
        chrome.guest("localStorage.removeItem('fleet.minimap')")
        chrome.guest(MAP_SCENE)
        chart = chrome.guest(MAP_LAYOUT)
        assert chart["shown"] and chart["inside"] and not chart["covered"] and not chart["clash"], (name, chart)
        names = {"Bram": named(chrome, 70, 0, SPAN, mobile), "Tove": named(chrome, 0, -70, SPAN, mobile),
                 "Marlinspike": named(chrome, 0, 0, SPAN, mobile)}
        assert names == {"Bram": "Bram", "Tove": "Tove", "Marlinspike": "Marlinspike (you)"}, (name, names)
        if mobile:
            # A tapped name stays until the next tap elsewhere, which hides it at once.
            time.sleep(3)
            kept = chrome.guest("const t = document.querySelector('.mm-tip'); return !t.hidden && t.textContent")
            point(chrome, width / 2, 120, True)
            gone = chrome.guest("await new Promise(r => setTimeout(r, 150)); return document.querySelector('.mm-tip').hidden")
            assert kept == "Marlinspike (you)" and gone, (name, kept, gone)
        else:
            point(chrome, 4, height / 2, False)
            chrome.wait_js("document.querySelector('.mm-tip').hidden || null")
        chrome.screenshot(shots / f"minimap-{name}.png")
        out["widths"][name] = {"layout": chart, "names": names}
        print(f"Minimap {name} {width}px: {chart['rect']}, clear of every control; "
              f"{'tapping' if mobile else 'hovering'} named Bram (east), Tove (north) and you"
              f"{'; the tapped name stayed until a tap elsewhere hid it' if mobile else ''}.", flush=True)
        chrome.guest("sea.dispose()")

    # 6. Heading up turns the chart with the camera; N and both switches persist across a reload.
    metrics(chrome, 1280, 800, 1, False)
    chrome.go(origin + "/blank.html")
    chrome.guest(MAP_SCENE)
    chrome.guest("document.querySelector('.fs-gear').click()")
    switches = "[...document.querySelectorAll('.fs-panel section')].find(s => s.querySelector('h3').textContent === 'Map').querySelectorAll('.fs-switch')"
    chrome.guest(f"{switches}[1].click(); document.querySelector('.fs-close').click(); place('heading');"
                 " await new Promise(r => setTimeout(r, 800))")
    turned = {"Tove": named(chrome, 0, -60, SPAN, False), "Bram": named(chrome, 60, 0, SPAN, False),
              "Marlinspike": named(chrome, 0, 0, SPAN, False)}
    assert turned == {"Tove": "Tove", "Bram": "Bram", "Marlinspike": "Marlinspike (you)"}, turned
    chrome.screenshot(shots / "minimap-heading-up.png")
    chrome.guest("document.activeElement.blur()")
    chrome.key("n")
    hidden = chrome.wait_js("document.querySelector('.mm-root').hidden && localStorage.getItem('fleet.minimap')")
    assert json.loads(hidden) == {"show": False, "headingUp": True}, hidden
    chrome.guest("sea.dispose()")
    chrome.go(origin + "/blank.html")
    chrome.guest(MAP_SCENE)
    restored = chrome.guest(f"""const [show, up] = {switches};
        return {{ hidden: document.querySelector('.mm-root').hidden, show: show.getAttribute('aria-checked'),
          up: up.getAttribute('aria-checked') }}""")
    assert restored == {"hidden": True, "show": "false", "up": "true"}, restored
    chrome.guest(f"{switches}[0].click(); {switches}[1].click();"
                 " await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
    shown = chrome.guest("return { hidden: document.querySelector('.mm-root').hidden,"
                         " label: document.querySelector('.mm-chart').getAttribute('aria-label') }")
    assert shown == {"hidden": False, "label": "Minimap, north up: 3 ships"}, shown
    out["heading_up"] = turned
    out["persist"] = {"after_n": hidden, "reloaded": restored, "switched_back": shown}
    print("Heading up put Tove ahead at the top and Bram on the camera's right; N hid the chart;"
          " hidden and heading up survived a reload; the switches brought north up back.", flush=True)

    # 7. Frame cost: alternate 2 s with and without the chart (N) and compare render CPU time.
    chrome.guest("__ft.length = 0")
    toggles = []
    for i in range(12):
        chrome.key("n")
        toggles.append(chrome.guest("return performance.now()"))
        time.sleep(2)
    samples = chrome.guest("return __ft")
    settle = 250
    on, off = [], []
    for at, ms, shown in samples:
        if any(0 <= at - t < settle for t in toggles):
            continue
        (on if shown else off).append(ms)
    med = lambda xs: sorted(xs)[len(xs) // 2]
    mean = lambda xs: sum(xs) / len(xs)
    cost = {"frames_on": len(on), "frames_off": len(off), "median_on_ms": med(on), "median_off_ms": med(off),
            "mean_on_ms": mean(on), "mean_off_ms": mean(off)}
    cost["median_delta_ms"] = cost["median_on_ms"] - cost["median_off_ms"]
    cost["mean_delta_ms"] = cost["mean_on_ms"] - cost["mean_off_ms"]
    assert len(on) > 30 and len(off) > 30, cost
    assert cost["median_delta_ms"] <= 0.5, cost
    out["frame_cost"] = cost
    print(f"Render CPU per frame: median {cost['median_on_ms']:.2f} ms with the minimap, "
          f"{cost['median_off_ms']:.2f} ms without (delta {cost['median_delta_ms']:+.2f} ms, "
          f"mean delta {cost['mean_delta_ms']:+.2f} ms; {len(on)}/{len(off)} frames).", flush=True)
    chrome.guest("sea.dispose()")
    return out


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    source = p.add_mutually_exclusive_group(required=True)
    source.add_argument("--harbour")
    source.add_argument("--origin")
    p.add_argument("--evidence", type=Path, required=True)
    p.add_argument("--chromedriver", default="chromedriver")
    p.add_argument("--chrome")
    p.add_argument("--chrome-arg", action="append", default=[])
    check(p.parse_args())
