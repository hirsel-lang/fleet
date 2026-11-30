"""Drive two independent Chromium captains through Fleet's mounted session."""
import argparse
from contextlib import ExitStack, contextmanager
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "vm"))
from check import Chrome, start, wait_listener


@contextmanager
def ocean(args):
    with subprocess.Popen([args.ocean], cwd=args.ocean_dir) as process:
        try:
            wait_listener(process, 18004)
            yield
        finally:
            if process.poll() is None:
                name = subprocess.check_output(["ps", "-o", "comm=", "-p", str(process.pid)],
                                               text=True).strip()
                if not Path(args.ocean).name.startswith(name):
                    raise RuntimeError(f"Unexpected ocean process {name}")
                process.terminate()
            if process.wait() != 0:
                raise RuntimeError(f"Ocean exited with status {process.returncode}")


def open_captain(chrome, origin, name):
    chrome.go(origin + "/licenses")
    return chrome.guest("""
        const { HarbourSession } = await import('/net/session.js');
        const { createHarbourView } = await import('/game/harbour.js');
        const canvas = document.createElement('canvas');
        document.body.replaceChildren(canvas);
        window.sea = createHarbourView(canvas, { reducedMotion: true });
        const name = args[0];
        window.opens = 0;
        window.openCaptain = () => { ++opens; return HarbourSession.open({name}); };
        window.session = await openCaptain();
        window.image = () => session.signal('resync');
        window.helm = (turn, anchored) => session.intent({Steer: {turn, sheet: -1, anchored}});
        window.own = f => f.fleet.find(s => s.hull.id === f.ship);
        window.send = (packet, token = localStorage.getItem("fleet-device")) => fetch('/ocean/session', {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify(packet)
        }).then(r => r.status);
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


def run_pair(a, b, origin, config):
    first = open_captain(a, origin, "north")
    second = open_captain(b, origin, "south")
    motion = a.guest((ROOT / "sim" / "browser-motion.js").read_text())
    print("60 and 120 Hz prediction, playout and reconciliation:", motion, flush=True)
    assert first["ship"] != second["ship"]
    assert a.guest("return session.snapshot().ships.find(s => s.isSelf).owner") == "north"
    assert b.guest("return session.snapshot().ships.find(s => s.isSelf).owner") == "south"

    for headers in ({}, {"Origin": "http://invalid.example"}):
        req = Request(origin + "/ocean/session", data=b'"Open"', headers={
            **headers, "Authorization": "Bearer " + "00" * 32})
        try:
            with urlopen(req):
                raise AssertionError("wrong origin opened a captain attachment")
        except HTTPError as error:
            assert error.code == 403

    # The HTTP caller cannot supply a pose, or spend a different captain's authority.
    assert a.guest("return send({Open:'north'}, 'invalid')") == 401
    assert a.guest("""return send({Intent: [(await image()).generation, '1',
        {Steer: {turn: 0, sheet: 100, anchored: false, x: -23393, z: 7283}}]})""") == 400
    assert a.guest("try { await session.intent({Moor: 3}) } catch (e) { return e.status }") == 422
    assert a.guest("return own(await image()).hull.x") == first["fleet"][0]["hull"]["x"]

    # Keep north's per-captain queue busy while south takes the helm. Use the
    # public transport directly for the burst since the UI coalesces local input.
    a.guest("""
        const generation = (await image()).generation;
        window.burst = Promise.all(Array.from({length: 24}, (_, i) => send({
          Intent: [generation, String(i + 2), {Steer: {turn: 0, sheet: i, anchored: true}}]
        }))).then(statuses => ({statuses, completed: performance.timeOrigin + performance.now()}));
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
    flood = a.guest("return burst")
    assert int(acknowledged[0]) == 1 and acknowledged[1] < flood["completed"]
    assert 200 in flood["statuses"] and set(flood["statuses"]) <= {200, 409, 429}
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
        session = await openCaptain();
        const replacement = await image();
        const stale = await send({Intent: [prior.generation, '99', 'CastOff']});
        await old.close();
        const current = await image();
        return [prior, replacement, current, stale, opens];
    """)
    old, replacement, current, stale, opens = changed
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
        port = stack.enter_context(start([args.harbour, "0"], path / "harbour.log",
                                         r"^LISTEN 127\.0\.0\.1:(\d+)$"))
        driver = stack.enter_context(start([args.chromedriver, "--port=0"], path / "driver.log",
                                          r"started successfully on port (\d+)"))
        origin = f"http://127.0.0.1:{port}"

        def browser(name):
            directory = path / name
            directory.mkdir()
            chrome = Chrome(driver, args, directory, directory / "profile")
            stack.callback(chrome.quit)
            return chrome

        with ocean(args):
            north, south = browser("north"), browser("south")
            last = run_pair(north, south, origin, config)
        with ocean(args):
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
