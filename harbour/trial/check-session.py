"""Drive two independent Chromium captains through Fleet's mounted session."""
import argparse
from contextlib import ExitStack
from pathlib import Path
from http.client import HTTPConnection
from urllib.parse import urlsplit
import base64
import json
import secrets
import tempfile

ROOT = Path(__file__).resolve().parents[2]
from browser import Chrome, launched, start
from room_browser import NEXT_FRAME, closed_port, ocean


def open_captain(chrome, origin, name):
    chrome.go(origin + "/blank.html")
    return chrome.guest(NEXT_FRAME + """
        const { HarbourSession } = await import('/net/session.js');
        const { createHarbourView } = await import('/game/harbour.js');
        const canvas = document.createElement('canvas');
        document.body.replaceChildren(canvas);
        window.sea = createHarbourView(canvas, { reducedMotion: true });
        const name = args[0];
        window.opens = 0;
        window.openCaptain = () => { ++opens; return HarbourSession.open({name}); };
        window.session = await openCaptain();
        window.image = () => nextFrame();
        window.helm = (turn, throttle) => session.intent({Steer: {turn, throttle}});
        window.own = f => f.fleet.find(s => s.hull.id === f.ship);
        window.send = (link, sequence, action) => link.room.send({
          ...link.ticket, sequence: BigInt(sequence), tick: 0n, action
        }, link.peer);
        sea.applyFrame(session.snapshot());
        return image();
    """, name)


def render_laws(chrome, origin):
    """The render frame's laws (sim/browser-render.js) on a page of their own."""
    chrome.go(origin + "/blank.html")
    chrome.call("POST", "/timeouts", {"script": 600000})
    report = chrome.guest((ROOT / "sim" / "browser-render.js").read_text())
    print("Render frame laws:", json.dumps(report, sort_keys=True), flush=True)
    assert not report["failed"], report["failed"]


def cdp(chrome, command, **params):
    return chrome.call("POST", "/goog/cdp/execute", {"cmd": command, "params": params})


# The bug (study 8049 lane C): every replayed step allocated its argument copy, its result
# bytes and a hull object, so a 22-image burst left work for the collector in the frame it
# landed in. Replay after warm-up must allocate nothing in the predictor or the sailing
# binding: V8's sampling heap profiler, counting collected objects too, finds no sample
# whose allocating frame is in either script.
def replay_allocates_nothing(chrome):
    steps = chrome.guest("return fleetReplay(2000)")
    assert steps > 0, steps
    cdp(chrome, "HeapProfiler.enable")
    cdp(chrome, "HeapProfiler.startSampling", samplingInterval=64,
        includeObjectsCollectedByMajorGC=True, includeObjectsCollectedByMinorGC=True)
    try:
        chrome.guest("return fleetReplay(5000)")
    finally:
        profile = cdp(chrome, "HeapProfiler.stopSampling")["profile"]
        cdp(chrome, "HeapProfiler.disable")
    found, pending = {}, [profile["head"]]
    while pending:
        node = pending.pop()
        pending.extend(node.get("children", ()))
        frame = node["callFrame"]
        if node["selfSize"] and frame["url"].endswith(("/net/prediction.js", "/net/sailing/index.js")):
            site = f'{frame["url"].rsplit("/", 1)[1]}:{frame["lineNumber"] + 1} {frame["functionName"]}'
            found[site] = found.get(site, 0) + node["selfSize"]
    print(f"Replay allocation over 5000 replays of {steps} steps:", found or "none", flush=True)
    assert not found, found


def run_pair(a, b, origin, config):
    a.go(origin + "/blank.html")
    motion = a.guest((ROOT / "sim" / "browser-motion.js").read_text())
    print("60 and 120 Hz local prediction and reconciliation:", motion, flush=True)
    laws = a.guest((ROOT / "sim" / "browser-prediction.js").read_text())
    print("Own-ship clock, command lead and replay laws:", laws, flush=True)
    replay_allocates_nothing(a)
    first = open_captain(a, origin, "north")
    second = open_captain(b, origin, "south")
    assert first["ship"] != second["ship"]
    assert a.guest("return session.snapshot().ships.find(s => s.isSelf).owner") == "north"
    assert b.guest("return session.snapshot().ships.find(s => s.isSelf).owner") == "south"

    # Send the real upgrade headers. urllib's HTTP handler replaces Connection
    # with close, which only worked when nginx inserted an Upgrade token again.
    connection = HTTPConnection(urlsplit(origin).netloc, timeout=10)
    try:
        connection.request("GET", "/ocean/wire", headers={
            "Origin": "http://invalid.example", "Connection": "Upgrade", "Upgrade": "websocket",
            "Sec-WebSocket-Version": "13", "Sec-WebSocket-Protocol": "hirsel.9",
            "Sec-WebSocket-Key": base64.b64encode(secrets.token_bytes(16)).decode(),
        })
        assert connection.getresponse().status == 403
    finally:
        connection.close()

    # A valid credential cannot acknowledge a command under another generation.
    a.guest("""const link = session.link;
        send({...link, ticket:{...link.ticket,generation:link.ticket.generation+1n}}, 1,
          {tag:'Steer',value:{turn:0,throttle:1}});
        await image();
        if (session.prediction.current.accepted !== '0') throw Error('foreign generation accepted');""")
    assert a.guest("return own(await image()).hull.x") == first["fleet"][0]["hull"]["x"]

    # Keep north's per-captain queue busy while south takes the helm. Use the
    # public transport directly for the burst since the UI coalesces local input.
    a.guest("""
        const link = session.link;
        for (let i = 0; i < 24; i++) send(link, i + 1, {
          tag: 'Steer', value: {turn: 0, throttle: 0}
        });
    """)
    acknowledged = b.guest("""
        await image();
        const initial = session.snapshot().ships.find(s => s.isSelf);
        const moving = helm(1, 1);
        const predicted = session.snapshot(performance.now() + 80).ships.find(s => s.isSelf);
        if (predicted.heading === initial.heading) throw Error('helm was not predicted');
        const frame = await moving;
        if (own(frame).helm.turn !== 1 || own(frame).helm.throttle !== 1) throw Error('uncorrected helm');
        sea.applyFrame(session.snapshot());
        return [frame.accepted, performance.timeOrigin + performance.now()];
    """)
    b.guest("await helm(0, 0)")
    assert int(acknowledged[0]) == 1
    assert int(a.guest("return (await image()).accepted")) >= 2
    print("Two authenticated browsers predicted and corrected helm under concurrent load.", flush=True)

    # South sails forward under WASD throttle and coasts back to a stop.
    moved = b.guest("""
        const start = own(await image()).hull;
        await helm(0, 1);
        await new Promise(r => setTimeout(r, 800));
        const running = own(await image()).hull;
        await helm(0, 0);
        await new Promise(r => setTimeout(r, 2000));
        const stopped = own(await image()).hull;
        return { start, running, stopped };
    """)
    assert moved["running"]["speed"] > 0 and moved["stopped"]["speed"] == 0, moved
    assert (moved["stopped"]["x"] != moved["start"]["x"] or moved["stopped"]["z"] != moved["start"]["z"]), moved
    print("South accelerated under forward throttle and coasted to a stop.", flush=True)

    drift = a.guest("""
        const before = await image();
        await session.reconnect();
        const after = await image();
        return [own(before).hull, own(after).hull, before.generation, after.generation];
    """)
    assert drift[0] == drift[1] and int(drift[3]) > int(drift[2])

    # A new browser attachment opens while its predecessor still exists.
    changed = b.guest("""
        const old = session, prior = await image();
        const room = old.link.room;
        const before = {seat:room.self, peers:room.peers().size, revision:String(room.revision)};
        const revoked = Promise.withResolvers();
        old.onError = error => revoked.resolve({reason:error.reason, seat:room.self ?? null,
            peers:room.peers().size, incarnation:room.incarnation ?? null, revision:room.revision ?? null});
        session = await openCaptain();
        const replacement = await image();
        const after = await revoked.promise;
        let stale;
        try { await old.intent({Steer: {turn: 0, throttle: 1}}); } catch (e) { stale = e.status; }
        await old.close();
        const current = await image();
        return [prior, replacement, current, stale, opens, before, after];
    """)
    old, replacement, current, stale, opens, before, after = changed
    assert before["seat"] is not None and before["peers"] > 0 and before["revision"] != "undefined"
    assert after == {"reason": "Denied", "seat": None, "peers": 0, "incarnation": None,
                     "revision": None}, after
    print("Revoked Room:", json.dumps({"before": before, "after": after}), flush=True)
    assert old["ship"] == replacement["ship"] == current["ship"] and opens == 2
    assert int(replacement["generation"]) > int(old["generation"]) and stale == 409
    assert current["accepted"] == "0" and current["generation"] == replacement["generation"]
    again = b.guest("await session.close(); await session.reconnect(); return image()")
    assert again["ship"] == current["ship"] and int(again["generation"]) > int(current["generation"])
    a.guest("await session.close(); sea.dispose()")
    b.guest("await session.close(); sea.dispose()")
    print("Overlapping and closed attachments reauthenticated; retired input and close were fenced.", flush=True)
    return again


def check(args):
    config = args.ocean_dir / "ocean-config"
    with tempfile.TemporaryDirectory() as scratch, ExitStack() as stack:
        path = Path(scratch)
        site_port = closed_port()
        origin = f"http://localhost:{site_port}"
        log = path / "ocean.log"
        # Harbour takes the ocean's address at start, and both ocean runs below listen there.
        ocean_port = closed_port()
        wire = f"127.0.0.1:{ocean_port}"
        stack.enter_context(start(launched(args.harbour, str(site_port), wire, f"127.0.0.1:{closed_port()}",
                                                   "--origin", origin),
                                         path / "harbour.log", r"^LISTEN 127\.0\.0\.1:(\d+)$"))
        driver = stack.enter_context(start([args.chromedriver, "--port=0"], path / "driver.log",
                                          r"started successfully on port (\d+)"))

        def browser(name):
            directory = path / name
            directory.mkdir()
            chrome = Chrome(driver, args, directory, directory / "profile")
            stack.callback(chrome.quit)
            return chrome

        with ocean(args.ocean, args.ocean_dir, log, origin, ocean_port):
            north, south = browser("north"), browser("south")
            last = run_pair(north, south, origin, config)
            render_laws(north, origin)
        with ocean(args.ocean, args.ocean_dir, log, origin, ocean_port):
            recovered = open_captain(south, origin, "south")
            assert recovered["ship"] == last["ship"] and int(recovered["generation"]) > int(last["generation"])
            south.guest("await session.close(); sea.dispose()")
            print("Disk Place restart recovered the same ship under a fresh generation.", flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--harbour", required=True)
    p.add_argument("--ocean", required=True)
    p.add_argument("--ocean-dir", type=Path, required=True)
    p.add_argument("--chromedriver", default="chromedriver")
    p.add_argument("--chrome")
    p.add_argument("--chrome-arg", action="append", default=[])
    check(p.parse_args())
