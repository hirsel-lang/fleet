#!/usr/bin/env python3
"""Qualify the Fleet cutover without following a real Boat authorization URL."""
import argparse
from contextlib import ExitStack
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import socket
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPCookieProcessor, HTTPRedirectHandler, Request, build_opener

from boat_oauth import (FLEET, HARBOUR_PORT, MOCK_PORT, PUBLIC_ORIGIN, Processes,
                        lifecycle, mock_tls, private_file, provision, wait_for)
from boat_media import Edge, ORIGIN as GUEST_ORIGIN, dominant, service, tls
from browser import Chrome, start, wait_listener
from room_browser import edge


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def request(opener, url, *, data=None, headers=None):
    try:
        response = opener.open(Request(url, data=data, headers=headers or {}), timeout=20)
    except HTTPError as error:
        response = error
    with response:
        return response.code, response.headers, response.read(1 << 20)


def public_entry(origin, opener):
    status, headers, _ = request(opener, origin + "/")
    assert (status, headers.get("Location")) == (302, "/play/index.html"), "root did not open play"
    status, headers, body = request(opener, origin + "/play/index.html")
    assert status == 200 and b"/vm/" not in body, "play is missing or imports VM assets"
    assert all(name not in headers for name in ("Cross-Origin-Opener-Policy",
        "Cross-Origin-Embedder-Policy", "Cross-Origin-Resource-Policy")), "isolation headers remain"
    assert "'wasm-unsafe-eval'" in headers.get("Content-Security-Policy", ""), "sailing CSP missing"
    status, _, body = request(opener, origin + "/net/sailing/compute.wasm")
    assert status == 200 and body.startswith(b"\x00asm"), "sailing compute missing"
    retired = ("/vm/boot.html", "/licenses", "/vm/assets/unkernel-0.2.0-261128-df6d726-fleet.3/"
               "corresponding-source.tar", "/vm/sail.js")
    for path in retired:
        assert request(opener, origin + path)[0] == 404, f"retired route responds {path}"
    print("PASS root, play, Wasm, CSP and retired asset routes", flush=True)

    status, _, body = request(opener, origin + "/auth/session", headers={"Sec-Fetch-Site": "same-origin"})
    assert status == 200 and json.loads(body)["signed_in"] is False, "fresh profile is not a visitor"
    csrf = json.loads(body)["csrf"]
    mutation = {"Origin": origin, "Sec-Fetch-Site": "same-origin", "X-Fleet-CSRF": csrf,
                "Content-Type": "application/json"}
    # The valid guest session may receive media. It may not publish or pair.
    status, _, _ = request(opener, origin + "/auth/place-credential",
        data=json.dumps({"device": os.urandom(32).hex()}).encode(), headers=mutation)
    assert status == 200, f"guest seat credential returned {status}"
    for path in ("/ocean/boat-pair", "/ocean/boat-ticket", "/boat/pair"):
        status, _, _ = request(opener, origin + path, data=b"{}", headers=mutation)
        assert status in (404, 405), f"retired POST remains on {path}"
    status, _, _ = request(opener, origin + "/ocean/media", data=json.dumps(
        {"generation": "0", "admission": "0", "action": {"Join": [True, "Desktop"]}}).encode(),
        headers=mutation)
    assert status == 403, f"public publisher request returned {status}"
    print("PASS guest credential and public publication refusals", flush=True)

    return csrf


def deployed(origin):
    opener = build_opener(NoRedirect(), HTTPCookieProcessor(http.cookiejar.CookieJar()))
    csrf = public_entry(origin, opener)

    discovery = "https://boat.dev/.well-known/oauth-authorization-server"
    status, _, body = request(opener, discovery)
    assert status == 200, f"Boat discovery returned {status}"
    metadata = json.loads(body)
    assert metadata["issuer"] == "https://boat.dev"
    status, headers, _ = request(opener, origin + "/auth/boat/start",
        data=urlencode({"csrf": csrf}).encode(),
        headers={"Origin": origin, "Sec-Fetch-Site": "same-origin",
                 "Content-Type": "application/x-www-form-urlencoded"})
    assert status == 303, f"gateway discovery or authorize returned {status}"
    target = urlsplit(headers.get("Location", ""))
    expected = urlsplit(metadata["authorization_endpoint"])
    assert (target.scheme, target.netloc, target.path, target.fragment) == (
        "https", "boat.dev", expected.path, ""), "authorize issuer or discovery endpoint differs"
    fields = parse_qs(target.query, strict_parsing=True)
    assert fields.get("redirect_uri") == [origin + "/auth/boat/callback"], "wrong callback URI"
    assert fields.get("code_challenge_method") == ["S256"], "missing S256"
    for name in ("state", "code_challenge"):
        assert len(fields.get(name, [])) == 1 and re.fullmatch(r"[A-Za-z0-9_-]{43}", fields[name][0]), name
    assert headers.get("Referrer-Policy") == "no-referrer"
    print("PASS gateway Boat discovery, authorization redirect, state, S256 and exact callback", flush=True)


def deployed_room(origin, prior_profile):
    browser_dir = Path.home() / ".local/share/hirsel-browser/current"
    args = SimpleNamespace(chrome=str(browser_dir / "chrome"), chrome_arg=[])
    bootstrap = """
        const { HarbourSession } = await import('/net/session.js');
        window.session = await HarbourSession.open();
        const frame = session.prediction.current;
        const self = frame.fleet.find(s => s.hull.id === frame.ship);
        return { ship: frame.ship, x: self.hull.x, z: self.hull.z, berth: self.berth,
                 name: frame.captains.find(c => c.ship === frame.ship).name };
    """
    with tempfile.TemporaryDirectory(prefix="fleet-live-room-") as temporary, ExitStack() as stack:
        work = Path(temporary)
        port = stack.enter_context(start([str(browser_dir / "chromedriver"), "--port=0"],
            work / "chromedriver.log", r"started successfully on port (\d+)"))
        browsers = []
        for index in range(2):
            browser = Chrome(port, args, work, work / f"guest-{index}", netlog=False)
            stack.callback(browser.quit)
            browser.call("POST", "/timeouts", {"script": 90000})
            browser.go(origin + "/blank.html")
            browsers.append((browser, browser.guest(bootstrap)))
        for index, (captain, opening) in enumerate(browsers):
            await_move = browsers[1 - index][0]
            captain.guest("await session.intent({Steer: {turn: -1, sheet: -1, anchored: false}})")
            await_move.wait_js(f"""(() => {{
                const ship = session.prediction.current?.fleet.find(s => s.hull.id === {opening["ship"]});
                return ship && (ship.hull.x !== {opening["x"]} || ship.hull.z !== {opening["z"]});
            }})()""")
            captain.guest("await session.intent({Steer: {turn: 0, sheet: -1, anchored: true}})")
        print("PASS two fresh guests each observed the other ship move", flush=True)
        if prior_profile is not None:
            previous = Chrome(port, args, work, prior_profile, netlog=False)
            stack.callback(previous.quit)
            previous.go(origin + "/blank.html")
            record = previous.guest(bootstrap)
            assert (record["name"], record["ship"]) == ("Wake 8026b b874f3", 5), record
            print("PASS prior live captain recovered " + json.dumps(record), flush=True)


def build_baseline(hirsel, baseline, root, config):
    baseline.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "archive", "fde451c"], cwd=FLEET, stdout=archive, check=True)
        archive.seek(0)
        subprocess.run(["tar", "-xf", "-", "-C", baseline], stdin=archive, check=True)
    subprocess.run([hirsel, "build", str(baseline / "harbour/ocean"), "--locked", "-o",
                    str(root / "bin/ocean-before")], cwd=root, check=True)
    subprocess.run([hirsel, "sdk", "ts", str(root / "bin/ocean-before"),
                    "--output", str(baseline / "web/net/sdk/ocean")], cwd=root, check=True)
    # The old HTTP gateway still has a mandatory release Dir. Use an empty one
    # because the old device claim runs directly through the generated Room client.
    (baseline / "web/blank.html").write_bytes((FLEET / "web/blank.html").read_bytes())
    release = baseline / "empty-release"
    release.mkdir()
    subprocess.run([hirsel, "build", str(baseline / "harbour"), "--locked", "-o",
        str(root / "bin/harbour-before"), "--dir", str(baseline / "web"),
        "--dir", str(release), "--dir", str(config),
        "--grant", "Clock", "--grant", "Tasks", "--grant", "Random", "--grant", "Stdout",
        "--grant", "Stderr",
        "--grant", f"Net=Listen 127.0.0.1/32 {HARBOUR_PORT}-{HARBOUR_PORT};"
                   "Connect 127.0.0.1/32 18004-18005"], cwd=root, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", choices=["install", "deployed"], required=True)
    parser.add_argument("--origin")
    parser.add_argument("--captain-profile", type=Path)
    parser.add_argument("--hirsel", default=os.environ.get("HIRSEL", "hirsel"))
    parser.add_argument("--baseline-hirsel", default=os.environ.get("FLEET_8026_HIRSEL"))
    args = parser.parse_args()
    os.umask(0o077)
    if args.suite == "deployed":
        if not args.origin or urlsplit(args.origin).scheme != "https":
            parser.error("--suite deployed requires the HTTPS --origin")
        origin = args.origin.rstrip("/")
        deployed(origin)
        deployed_room(origin, args.captain_profile)
        return
    if not shutil.which(args.hirsel) or not args.baseline_hirsel or not shutil.which(args.baseline_hirsel):
        parser.error("--suite install needs the Fleet pin and 8026 pin via --hirsel and --baseline-hirsel")
    install(args)


def install(args):
    # Do the real build before entering the private loopback namespace. Its
    # interpreter may not fetch packages.
    with tempfile.TemporaryDirectory(prefix="fleet-cutover-") as directory:
        root = Path(directory)
        pem = mock_tls(root)
        provision(root, PUBLIC_ORIGIN, pem)
        procs = Processes(str(Path(shutil.which(args.hirsel)).resolve()), root, MOCK_PORT,
                          HARBOUR_PORT, hashlib.sha256(pem).hexdigest())
        build_baseline(str(Path(shutil.which(args.baseline_hirsel)).resolve()), root / "baseline",
                       root, root / "ocean-volume/harbour-private")
        procs.build(media=True)
        os.environ["BOAT_OAUTH_HIRSEL"] = procs.hirsel
        install_inner(root)


PIXEL_PROBE = """
window.decoded = [];
const play = HTMLVideoElement.prototype.play;
HTMLVideoElement.prototype.play = function () { decoded.push(this); return play.call(this); };
window.desktopPixel = () => {
  const video = decoded.findLast(v => v.srcObject && v.videoWidth);
  if (!video) return null;
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, 0, 0);
  return Array.from(ctx.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data).slice(0, 3);
};
"""


class Capture:
    def __init__(self, root, stack, chrome):
        self.root = root
        self.chrome = chrome
        self.scope = f"hirsel-8031-integrated-capture-{os.getpid()}.scope"
        self.display = f":{191 + os.getpid() % 50}"
        work = root / "guest-tls"
        work.mkdir()
        self.ca, cert, key, _ = tls(work)
        edge = Edge(cert, key, HARBOUR_PORT)
        edge.start()
        stack.callback(edge.close)
        private = root / "ocean-volume/harbour-private"
        private_file(private / "mock-capture-origin", GUEST_ORIGIN.encode())
        private_file(private / "mock-capture-ca", str(self.ca).encode())
        stack.enter_context(service(["/usr/bin/Xvfb", self.display, "-screen", "0",
            "1280x720x24", "-nolisten", "tcp"], root / "logs/xvfb.log", names=("Xvfb",)))
        socket = Path("/tmp/.X11-unix") / ("X" + self.display[1:])
        wait_for(socket.exists, "capture display socket not available", timeout=20)
        fifo = work / "paint"
        os.mkfifo(fifo)
        self.events = root / "logs/desktop-events.log"
        stack.enter_context(service([sys.executable, "-I", str(FLEET / "harbour/trial/boat_desk.py"),
            self.display, str(self.events), str(fifo)], root / "logs/desktop.log",
            names=("python3", "python")))
        wait_for(lambda: self.events.is_file() and "ready" in self.events.read_text(),
                 "capture test window did not map", timeout=20)
        stack.callback(subprocess.run, ["systemctl", "--user", "stop", self.scope],
                       check=False, capture_output=True)

    def command(self, payload):
        helper = self.root / "web/guest/desktop.py"
        digest = hashlib.sha256(helper.read_bytes()).hexdigest()
        command = payload["command"]
        # Check the gateway's command. The fixture starts only its own fixed X
        # source and never interprets network input as a shell program.
        assert GUEST_ORIGIN + "/guest/desktop.py" in command and digest in command
        assert str(self.ca) in command and "sha256sum -c --quiet" in command
        result = subprocess.run(["systemd-run", "--user", "--scope", "--quiet",
            f"--unit={self.scope}", sys.executable, str(helper), GUEST_ORIGIN,
            "--display", self.display, "--chrome", str(self.chrome), "--ca", str(self.ca)],
            capture_output=True, text=True, timeout=30)
        if result.returncode != 0:
            (self.root / "logs/capture-start.log").write_text(result.stderr)
        return {"exitCode": result.returncode, "stdout": result.stdout}


def watch_pixels(browser, color):
    rgb = browser.wait_js(f"""(() => {{ const p = desktopPixel();
        if (!p) return false;
        const [r, g, b] = p;
        return ({'g > 120 && g > r + 60 && g > b + 60' if color == 'green' else
                 'b > 120 && b > r + 60 && b > g + 40'}) && p;
        }})()""")
    assert dominant(rgb, color), rgb
    return rgb


def install_inner(root):
    for port in (8080, 8443, 13478, 18004, 18005, HARBOUR_PORT, MOCK_PORT):
        with socket.socket() as bind_check:
            bind_check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            bind_check.bind(("127.0.0.1", port))
    browser_dir = Path.home() / ".local/share/hirsel-browser/current"
    checks = runpy.run_path(str(FLEET / "harbour/trial/check-session.py"))
    open_captain = checks["open_captain"]
    profile = root / "device-profile"
    evidence = root / "logs"
    with ExitStack() as stack:
        origin = stack.enter_context(edge(HARBOUR_PORT, 8080))
        assert origin == PUBLIC_ORIGIN
        driver = stack.enter_context(start([str(browser_dir / "chromedriver"), "--port=0"],
            evidence / "chromedriver.log", r"started successfully on port (\d+)"))
        browser = Chrome(driver, SimpleNamespace(chrome=str(browser_dir / "chrome"), chrome_arg=[]),
                         evidence, profile, netlog=False)
        stack.callback(browser.quit)
        browser.call("POST", "/timeouts", {"script": 120000})
        name = "Cutover " + os.urandom(4).hex()

        with (evidence / "ocean-before.log").open("wb") as log:
            process = subprocess.Popen([root / "bin/ocean-before"], cwd=root, stdout=log, stderr=log)
            try:
                wait_listener(process, 18004)
                with start([str(root / "bin/harbour-before"), str(HARBOUR_PORT)],
                    evidence / "harbour-before.log", r"^LISTEN 127\.0\.0\.1:(\d+)$", cwd=root):
                    opened = open_captain(browser, origin, name)
                    berthed = browser.guest("""
                        await sailToRing();
                        const frame = await session.intent({Moor: 3});
                        return { ship: frame.ship, berth: own(frame).berth,
                          name: frame.captains.find(row => row.ship === frame.ship).name };
                    """)
                    assert berthed == {"ship": opened["ship"], "berth": 3, "name": name}, berthed
                    refusal = subprocess.run([root / "bin/ocean", "--hirsel-install"], cwd=root,
                                             capture_output=True, text=True, timeout=30)
                    (evidence / "install-refused.log").write_text(refusal.stderr)
                    assert refusal.returncode != 0 and re.search(r"lock|busy|writer", refusal.stderr, re.I), (
                        "Runner did not report the old writer's Store lock")
                    assert browser.guest("return (await image()).ship") == berthed["ship"]
                    print("PASS Runner refused install while the old Store writer held its lock",
                          flush=True)
                    browser.guest("await session.close(); sea.dispose()")
            finally:
                if process.poll() is None:
                    process.terminate()
                process.wait()
        print("PASS 8026 captain and berth " + json.dumps(berthed), flush=True)

        def recovered():
            opener = build_opener(NoRedirect(), HTTPCookieProcessor(http.cookiejar.CookieJar()))
            public_entry(origin, opener)
            issued = open_captain(browser, origin, None)
            row = next(row for row in issued["captains"] if row["ship"] == issued["ship"])
            ship = next(ship for ship in issued["fleet"] if ship["hull"]["id"] == issued["ship"])
            found = {"ship": issued["ship"], "berth": ship["berth"], "name": row["name"]}
            assert found == berthed, f"device recovered different ownership {found}"
            print("PASS original captain and berth recovered " + json.dumps(found), flush=True)
            browser.guest("await session.close(); sea.dispose()")

        capture = Capture(root, stack, browser_dir / "chrome")
        owner = None

        def signed_in(account, view):
            nonlocal owner
            owner = Chrome(driver, SimpleNamespace(chrome=str(browser_dir / "chrome"), chrome_arg=[]),
                           evidence, root / "owner-profile", netlog=False)
            stack.callback(owner.quit)
            owner.call("POST", "/timeouts", {"script": 120000})
            for client in (owner, browser):
                client.call("POST", "/goog/cdp/execute", {"cmd": "Page.addScriptToEvaluateOnNewDocument",
                                                          "params": {"source": PIXEL_PROBE}})
            owner.go(origin + "/blank.html")
            for name, value in account.cookies.items():
                owner.call("POST", "/cookie", {"cookie": {"name": name, "value": value,
                           "path": "/", "httpOnly": True, "sameSite": "Lax"}})
            opened = open_captain(owner, origin, None)
            row = next(row for row in opened["captains"] if row["ship"] == opened["ship"])
            assert opened["ship"] == view["ship"] and row["name"] == view["name"]
            assert opened["ship"] != berthed["ship"], "Boat account reused the device's ship"
            owner.guest("await session.close(); sea.dispose()")
            owner.go(origin + "/")
            browser.go(origin + "/")
            owner.wait_js(f"document.querySelector('#captain')?.textContent === {json.dumps(view['name'])}")
            browser.wait_js(f"document.querySelector('#captain')?.textContent === {json.dumps(berthed['name'])}")
            print("PASS mock OAuth account opened a distinct captain through the watched Place",
                  flush=True)

        def pixels():
            initial = {"owner": watch_pixels(owner, "green"), "guest": watch_pixels(browser, "green")}
            guest = browser.guest("""
                const { Account } = await import('/play/account.js');
                const account = new Account();
                return account.refresh();
            """)
            targets = owner.guest("""
                const { Account } = await import('/play/account.js');
                const account = new Account();
                const own = await account.refresh();
                const {data} = await account.grant(args[0]);
                return {target: {ship: own.ship, generation: own.generation}, ...data};
            """, {"ship": guest["ship"], "generation": guest["generation"]})
            packet = {"target": targets["target"], "publish_epoch": targets["publish_epoch"],
                      "input_epoch": targets["input_epoch"], "sequence": "1",
                      "events": [{"Key": [38, True]}]}
            browser.guest("""
                const { Account } = await import('/play/account.js');
                const account = new Account();
                await account.refresh();
                await account.input(args[0]);
            """, packet)
            changed = {"owner": watch_pixels(owner, "blue"), "guest": watch_pixels(browser, "blue")}
            owner.guest("""
                const { Account } = await import('/play/account.js');
                const account = new Account();
                await account.refresh();
                await account.revoke(args[0]);
            """, targets["input_epoch"])
            refused = browser.guest("""
                const { Account } = await import('/play/account.js');
                const account = new Account();
                await account.refresh();
                try { await account.input({...args[0], sequence:'2'}); } catch (e) { return e.status; }
                return 200;
            """, packet)
            assert refused in (403, 409), f"retired controller sent input, status {refused}"
            wait_for(lambda: "key 38 up" in capture.events.read_text(), "guest did not release the key")
            print("PASS owner and second viewer decoded changed X pixels " +
                  json.dumps({"before": initial, "after": changed, "retiredInput": refused}),
                  flush=True)

        lifecycle(root, started=recovered, signed_in=signed_in,
                  capture=capture.command, pixels=pixels)
        baseline = (evidence / "ocean-before.log").read_text()
        candidate = (evidence / "ocean.log").read_text()
        before = re.findall(r"Ocean serving activation (\d+)", baseline)
        after = re.findall(r"Ocean serving activation (\d+)", candidate)
        assert len(before) == 1 and len(after) >= 2, "Runner activation receipts missing"
        assert int(after[0]) > int(before[0]) and len(set(after)) == 1, (before, after)
        assert candidate.count("starting one standalone install") == 1
        print(f"PASS one standalone install, activation {before[0]} -> {after[0]}, same-build reopen",
              flush=True)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "_install":
        install_inner(Path(sys.argv[2]))
    else:
        main()
