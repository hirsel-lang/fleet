"""Drive two independent Chromium captains through Fleet's mounted session."""
import argparse
from contextlib import ExitStack
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import base64
import json
import secrets
import tempfile

ROOT = Path(__file__).resolve().parents[2]
from browser import Chrome, launched, start
from room_browser import NEXT_FRAME, closed_port, edge, ocean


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
        window.helm = (turn, anchored) => session.intent({Steer: {turn, sheet: -1, anchored}});
        window.own = f => f.fleet.find(s => s.hull.id === f.ship);
        window.send = (link, sequence, action) => link.room.send({
          ...link.ticket, sequence: BigInt(sequence), tick: 0n, action
        }, link.peer);
        window.sailToRing = async () => {
          const ring = {x: -23393, z: 7283};
          let frame = await image();
          const start = BigInt(frame.tick);
          while (true) {
            const ship = own(frame), h = ship.hull;
            const dx = ring.x - h.x, dz = ring.z - h.z;
            if (Math.hypot(dx, dz) <= 3650) break;
            if (BigInt(frame.tick) - start > 600n) throw Error('challenger never reached ring 3');
            const course = Math.atan2(dz, dx) * 180 / Math.PI;
            const delta = (course - h.heading + 540) % 360 - 180;
            const turn = Math.abs(delta) < 6 ? 0 : Math.sign(delta);
            frame = ship.helm.anchored || ship.helm.turn !== turn ? await helm(turn, false) : await image();
          }
          return own(await helm(0, true));
        };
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
    steps = chrome.guest("return fleetReplay(200)")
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
    first = open_captain(a, origin, "north")
    second = open_captain(b, origin, "south")
    motion = a.guest((ROOT / "sim" / "browser-motion.js").read_text())
    print("60 and 120 Hz local prediction and reconciliation:", motion, flush=True)
    laws = a.guest((ROOT / "sim" / "browser-prediction.js").read_text())
    print("Own-ship clock, command lead and replay laws:", laws, flush=True)
    replay_allocates_nothing(a)
    assert first["ship"] != second["ship"]
    assert a.guest("return session.snapshot().ships.find(s => s.isSelf).owner") == "north"
    assert b.guest("return session.snapshot().ships.find(s => s.isSelf).owner") == "south"

    req = Request(origin + "/ocean/wire", headers={
        "Origin": "http://invalid.example", "Connection": "Upgrade", "Upgrade": "websocket",
        "Sec-WebSocket-Version": "13", "Sec-WebSocket-Protocol": "hirsel.9",
        "Sec-WebSocket-Key": base64.b64encode(secrets.token_bytes(16)).decode(),
    })
    try:
        with urlopen(req):
            raise AssertionError("wrong origin upgraded to the Place")
    except HTTPError as error:
        assert error.code == 403

    # A valid credential cannot acknowledge a command under another generation.
    a.guest("""const link = session.link;
        send({...link, ticket:{...link.ticket,generation:link.ticket.generation+1n}}, 1,
          {tag:'Steer',value:{turn:0,sheet:100,anchored:false}});
        await image();
        if (session.prediction.current.accepted !== '0') throw Error('foreign generation accepted');""")
    assert a.guest("try { await session.intent({Moor: 3}) } catch (e) { return e.status }") == 422
    assert a.guest("return own(await image()).hull.x") == first["fleet"][0]["hull"]["x"]

    # Keep north's per-captain queue busy while south takes the helm. Use the
    # public transport directly for the burst since the UI coalesces local input.
    a.guest("""
        const link = session.link;
        for (let i = 0; i < 24; i++) send(link, i + 2, {
          tag: 'Steer', value: {turn: 0, sheet: i, anchored: true}
        });
    """)
    acknowledged = b.guest("""
        await image();
        const initial = session.snapshot().ships.find(s => s.isSelf);
        const moving = helm(1, false);
        const predicted = session.snapshot(performance.now() + 80).ships.find(s => s.isSelf);
        if (predicted.heading === initial.heading) throw Error('helm was not predicted');
        const frame = await moving;
        if (own(frame).helm.turn !== 1 || own(frame).hull.heading === 0) throw Error('uncorrected helm');
        sea.applyFrame(session.snapshot());
        return [frame.accepted, performance.timeOrigin + performance.now()];
    """)
    b.guest("await helm(0, true)")
    assert int(acknowledged[0]) == 1
    assert int(a.guest("return (await image()).accepted")) >= 2
    print("Two authenticated browsers predicted and corrected helm under concurrent load.", flush=True)

    held = b.guest("return sailToRing()")
    assert held["hull"]["speed"] == 0 and held["helm"]["anchored"]
    moored = b.guest("return session.intent({Moor: 3})")
    assert next(s for s in moored["fleet"] if s["hull"]["id"] == moored["ship"])["berth"] == 3
    print("South anchored and moored at ring 3.", flush=True)

    # Sail the challenger inside the same capture circle. Check proximity and
    # speed before the refusal so a distant or moving ship cannot pass the test.
    contender = a.guest("""
        const held = await sailToRing();
        try { await session.intent({Moor: 3}); throw Error('double berth grant') }
        catch (e) { if (e.status !== 422) throw e }
        return [held, await image()];
    """)
    challenger, after_contest = contender
    assert challenger["hull"]["speed"] == 0
    assert (challenger["hull"]["x"] + 23393) ** 2 + (challenger["hull"]["z"] - 7283) ** 2 <= 4000 ** 2
    assert [s["hull"]["id"] for s in after_contest["fleet"] if s["berth"] == 3] == [second["ship"]]
    print("Two ships in capture range contested ring 3; only south held it.", flush=True)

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
        try { await old.intent('CastOff'); } catch (e) { stale = e.status; }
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
    assert any(s["hull"]["id"] == current["ship"] and s["berth"] == 3 for s in current["fleet"])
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
        port = stack.enter_context(start(launched(args.harbour, "0", wire, f"127.0.0.1:{closed_port()}",
                                                   "--origin", origin),
                                         path / "harbour.log", r"^LISTEN 127\.0\.0\.1:(\d+)$"))
        driver = stack.enter_context(start([args.chromedriver, "--port=0"], path / "driver.log",
                                          r"started successfully on port (\d+)"))
        stack.enter_context(edge(port, wire, site_port))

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
            assert any(s["hull"]["id"] == last["ship"] and s["berth"] == 3 and
                       (s["hull"]["x"], s["hull"]["z"]) == (-23393, 7283) for s in recovered["fleet"])
            south.guest("await session.close(); sea.dispose()")
            print("Disk Place restart recovered the same ship and berth under a fresh generation.", flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--harbour", required=True)
    p.add_argument("--ocean", required=True)
    p.add_argument("--ocean-dir", type=Path, required=True)
    p.add_argument("--chromedriver", default="chromedriver")
    p.add_argument("--chrome")
    p.add_argument("--chrome-arg", action="append", default=[])
    check(p.parse_args())
