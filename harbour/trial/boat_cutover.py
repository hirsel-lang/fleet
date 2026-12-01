#!/usr/bin/env python3
"""Qualify the Fleet cutover without following a real Boat authorization URL."""
import argparse
import base64
from collections import Counter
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
import time
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPCookieProcessor, HTTPRedirectHandler, Request, build_opener

from boat_oauth import (FLEET, Browser, Processes, free_port, lifecycle, mock_tls, private_file,
                        provision, wait_for)
from boat_media import (Edge, ORIGIN as GUEST_ORIGIN, KEY_A, X_KEY_A, capture_driver,
                        capture_slice, capture_slice_name, dominant, service, tls)
from browser import Chrome, start, wait_listener
from room_browser import edge
from workspace import run_id

# The 8026 baseline's ocean binds this fixed route; the candidate's ports are OS-assigned.
BASELINE_OCEAN = 18004


def wait_browser_load():
    deadline = time.monotonic() + 20 * 60
    load = os.getloadavg()[0]
    while load >= 24 and time.monotonic() < deadline:
        time.sleep(15)
        load = os.getloadavg()[0]
    suffix = " after the 20-minute wait" if load >= 24 else ""
    print(f"Browser check starting at load1 {load:.2f}{suffix}", flush=True)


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
    wait_browser_load()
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
        stack.enter_context(capture_slice())
        port = capture_driver(stack, browser_dir / "chromedriver", work / "chromedriver.log")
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


def build_baseline(hirsel, baseline, root, config, harbour_port):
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
        "--grant", f"Net=Listen 127.0.0.1/32 {harbour_port}-{harbour_port};"
                   f"Connect 127.0.0.1/32 {BASELINE_OCEAN}-{BASELINE_OCEAN + 1}"], cwd=root, check=True)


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
    with tempfile.TemporaryDirectory(prefix="fleet-cutover-") as directory:
        root = Path(directory)
        pem = mock_tls(root)
        # The page origin and the gateway port stay fixed for both the baseline and the
        # candidate, so the browser profile and the edge carry over.
        site_port, harbour_port = free_port(), free_port()
        provision(root, pem)
        origin = f"http://localhost:{site_port}"
        # The 8026 baseline reads its origin from files; the candidate takes --origin.
        private_file(root / "ocean-config/origin", origin.encode())
        private_file(root / "ocean-volume/harbour-private/origin", origin.encode())
        procs = Processes(str(Path(shutil.which(args.hirsel)).resolve()), root, origin, 0,
                          hashlib.sha256(pem).hexdigest())
        build_baseline(str(Path(shutil.which(args.baseline_hirsel)).resolve()), root / "baseline",
                       root, root / "ocean-volume/harbour-private", harbour_port)
        procs.build(media=True)
        os.environ["BOAT_OAUTH_HIRSEL"] = procs.hirsel
        try:
            install_inner(root, site_port, harbour_port)
        finally:
            if evidence := os.environ.get("FLEET_CUTOVER_EVIDENCE"):
                shutil.copytree(root / "logs", evidence, dirs_exist_ok=True)


# Installed before the page's own scripts. Each WebSocket the tab makes is recorded with its
# open time, frames received and Close (code, reason, clean); nothing of the payload is kept.
WIRE_RECORDER = """
window.__wires = [];
const Native = window.WebSocket;
window.WebSocket = class extends Native {
  constructor(address, protocols) {
    super(address, protocols);
    const now = () => Math.round(performance.now());
    const wire = { path: new URL(address, location.href).pathname, made: now(), opened: null,
      frames: 0, close: null };
    __wires.push(wire);
    this.addEventListener('open', () => { wire.opened = now(); });
    this.addEventListener('message', () => { wire.frames += 1; });
    this.addEventListener('close', event => {
      wire.close = { at: now(), code: event.code, reason: event.reason, clean: event.wasClean };
    });
  }
};
"""

# Holds the tab's account requests from here on and lists the ones it tried, so the Place
# closing the wire is the only way the tab can learn that the session ended.
HOLD_ACCOUNT = """
const held = ['/auth/', '/boat/'];
const fetch0 = window.fetch;
window.__held = [];
window.fetch = (input, init) => {
  const path = new URL(input, location.href).pathname;
  if (!held.some(p => path.startsWith(p))) return fetch0(input, init);
  __held.push([Math.round(performance.now()), init?.method ?? 'GET', path]);
  return new Promise(() => {});
};
const node = document.getElementById('status');
window.__statusLog = [];
new MutationObserver(() => __statusLog.push([Math.round(performance.now()), node.textContent]))
  .observe(node, { childList: true, characterData: true, subtree: true });
"""

MINT_CREDENTIAL = """
const session = await (await fetch('/auth/session', { cache: 'no-store' })).json();
const reply = await fetch('/auth/place-credential', { method: 'POST', cache: 'no-store',
  headers: { 'Content-Type': 'application/json', 'X-Fleet-CSRF': String(session.csrf ?? session.session?.csrf) },
  body: '{}' });
window.__heldCredential = (await reply.json()).credential;
return typeof __heldCredential === 'string' && __heldCredential.length > 0;
"""

# A second wire bound with alice's held credential: Ready or ConnectDenied within 15 s.
FRESH_BIND = """
const { openPlace } = await import('/net/sdk/ocean/place.js');
const { BrowserStorage } = await import('/net/sdk/client/durable-browser.js');
const states = [];
let settle;
const settled = new Promise(r => { settle = r; });
const place = await openPlace('/ocean/wire', {
  profile: location.protocol === 'http:' ? 'dev' : undefined,
  storage: new BrowserStorage('fleet-revocation-probe-' + Math.random()),
  credential: async () => new TextEncoder().encode(__heldCredential),
  socket: (address, protocol) => new WebSocket(address, protocol),
  onState: (state, code) => { states.push(code === undefined ? state : state + ' ' + code);
    if (state === 'Ready' || state === 'ConnectDenied') settle(state); },
});
const outcome = await Promise.race([settled, place.whenReady().then(() => 'Ready', e => 'error ' + e),
  new Promise(r => setTimeout(() => r('timeout'), 15000))]);
await place.close?.();
return { outcome, states };
"""

# The tab's wires after the revoke: the one it held, and any it made since.
ROOM_CLOSED = """
const until = performance.now() + 15000;
const ocean = () => __wires.filter(w => w.path === '/ocean/wire');
const left = () => ocean().every(w => w.close) &&
  document.querySelector('#status').textContent.startsWith('Your boat sign-in ended');
while (!left() && performance.now() < until) await new Promise(r => setTimeout(r, 100));
return { wires: ocean().slice(-3), revoking: __revoking, held: __held, log: __statusLog,
  status: document.querySelector('#status').textContent };
"""

PIXEL_PROBE = """
if (location.protocol === 'http:') localStorage.setItem('fleet.graphics', 'low');
window.decoded = [];
const play = HTMLVideoElement.prototype.play;
HTMLVideoElement.prototype.play = function () { decoded.push(this); return play.call(this); };
const sample = document.createElement('canvas');
sample.width = sample.height = 1;
const sampleContext = sample.getContext('2d');
window.desktopPixel = () => {
  const video = decoded.findLast(v => v.srcObject && v.videoWidth);
  if (!video) return null;
  // The publisher draws the X pointer, which rests at the screen centre; sample beside it.
  sampleContext.drawImage(video, video.videoWidth >> 2, video.videoHeight >> 1, 1, 1, 0, 0, 1, 1);
  return Array.from(sampleContext.getImageData(0, 0, 1, 1).data).slice(0, 3);
};
"""


class Capture:
    def __init__(self, root, stack, chrome, harbour_port):
        self.root = root
        self.chrome = chrome
        self.scopes = []
        self.display = f":{191 + os.getpid() % 50}"
        work = root / "guest-tls"
        work.mkdir()
        self.ca, cert, key, _ = tls(work)
        counts = Counter()

        def observe(method, path, status):
            if path in (b"/guest/publisher.js", b"/net/media.js", b"/ocean/boat-guest"):
                counts[f"{method.decode()} {path.decode()} {status}"] += 1

        edge = Edge(cert, key, harbour_port, f"127.0.0.1:{BASELINE_OCEAN}", observe=observe)
        edge.start()
        self.edge = edge
        stack.callback(lambda: print("Capture edge responses " + json.dumps(dict(counts)), flush=True))
        stack.callback(edge.close)
        private = root / "ocean-volume/harbour-private"
        private_file(private / "mock-capture-origin", GUEST_ORIGIN.encode())
        private_file(private / "mock-capture-ca", str(self.ca).encode())
        self.framebuffer = work / "fb"
        self.framebuffer.mkdir()
        stack.enter_context(service(["/usr/bin/Xvfb", self.display, "-screen", "0",
            "1280x720x24", "-nolisten", "tcp", "-fbdir", str(self.framebuffer)], root / "logs/xvfb.log", names=("Xvfb",)))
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
        stack.callback(self.close)

    def close(self):
        for scope in self.scopes:
            subprocess.run(["systemctl", "--user", "stop", scope], check=False, capture_output=True)

    def command(self, payload):
        helper = self.root / "web/guest/desktop.py"
        digest = hashlib.sha256(helper.read_bytes()).hexdigest()
        command = payload["command"]
        # Check the gateway's command. The fixture starts only its own fixed X
        # source and never interprets network input as a shell program.
        assert GUEST_ORIGIN + "/guest/desktop.py" in command and digest in command
        assert str(self.ca) in command and "sha256sum -c --quiet" in command
        scope = f"{run_id()}-integrated-capture-{os.getpid()}-{len(self.scopes)}.scope"
        self.scopes.append(scope)
        argv = ["systemd-run", "--user", "--scope", "--quiet", f"--slice={capture_slice_name()}",
                f"--unit={scope}",
                sys.executable, str(helper), GUEST_ORIGIN, "--display", self.display,
                "--chrome", str(self.chrome), "--ca", str(self.ca)]
        if rotate := re.search(r" --rotate ([a-f0-9]{64})\n$", command):
            argv += ["--rotate", rotate[1]]
        result = subprocess.run(argv, capture_output=True, text=True, timeout=30)
        if result.returncode != 0:
            (self.root / "logs/capture-start.log").write_text(result.stderr)
        return {"exitCode": result.returncode, "stdout": result.stdout}


PAGE_STATE = """return {status: document.querySelector('#status')?.textContent,
    media: document.querySelector('#media-state')?.textContent,
    phase: document.querySelector('#phase')?.textContent,
    decoded: (window.decoded || []).map(v => [v.videoWidth, v.videoHeight, !!v.srcObject, v.readyState]),
    pixel: window.desktopPixel ? desktopPixel() : null,
    frame: (() => { const v = (window.decoded || []).findLast(v => v.srcObject && v.videoWidth);
      if (!v) return null; const c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0);
      return {time: v.currentTime, png: c.toDataURL('image/png')}; })()}"""


def watch_pixels(browser, color):
    try:
        return wait_pixels(browser, color)
    except RuntimeError:
        try:
            state = browser.evaluate(PAGE_STATE)
            if frame := state.pop("frame", None):
                state["frame_time"] = frame["time"]
                if evidence := os.environ.get("FLEET_CUTOVER_EVIDENCE"):
                    shot = Path(evidence) / f"pixel-wait-{color}-{os.urandom(2).hex()}.png"
                    shot.write_bytes(base64.b64decode(frame["png"].split(",", 1)[1]))
                    state["frame_png"] = shot.name
            print("pixel wait page state " + json.dumps(state), flush=True)
        except RuntimeError as error:
            print(f"pixel wait page state unavailable: {error}", flush=True)
        raise


def wait_pixels(browser, color):
    rgb = browser.wait_js(f"""(() => {{ const p = desktopPixel();
        if (!p) return false;
        const [r, g, b] = p;
        return ({'g > 120 && g > r + 60 && g > b + 60' if color == 'green' else
                 'b > 120 && b > r + 60 && b > g + 40'}) && p;
        }})()""")
    assert dominant(rgb, color), rgb
    return rgb


def install_inner(root, site_port, harbour_port):
    wait_browser_load()
    for port in (BASELINE_OCEAN, BASELINE_OCEAN + 1):
        with socket.socket() as bind_check:
            bind_check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            bind_check.bind(("127.0.0.1", port))
    browser_dir = Path.home() / ".local/share/hirsel-browser/current"
    checks = runpy.run_path(str(FLEET / "harbour/trial/check-session.py"))
    open_captain = checks["open_captain"]
    profile = root / "device-profile"
    evidence = root / "logs"
    with ExitStack() as stack:
        stack.enter_context(capture_slice())
        site = stack.enter_context(edge(harbour_port, f"127.0.0.1:{BASELINE_OCEAN}", site_port))
        origin = site.origin
        assert origin == f"http://localhost:{site_port}"
        driver = capture_driver(stack, browser_dir / "chromedriver", evidence / "chromedriver.log")
        browser = Chrome(driver, SimpleNamespace(chrome=str(browser_dir / "chrome"), chrome_arg=[]),
                         evidence, profile, netlog=False)
        stack.callback(browser.quit)
        browser.call("POST", "/timeouts", {"script": 120000})
        name = "Cutover " + os.urandom(4).hex()

        with (evidence / "ocean-before.log").open("wb") as log:
            process = subprocess.Popen([root / "bin/ocean-before"], cwd=root, stdout=log, stderr=log)
            try:
                wait_listener(process, BASELINE_OCEAN)
                with start([str(root / "bin/harbour-before"), str(harbour_port)],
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

        # The pinned Hirsel reads a newer Store format than the 8026 baseline wrote. An old
        # Store is refused by name, never opened or rewritten; the deployment starts a fresh
        # Store (DECISIONS: a Store format change redeploys on a fresh volume).
        old_format = subprocess.run([root / "bin/ocean", "--listen", "127.0.0.1:0", "--origin", origin], cwd=root,
                                    capture_output=True, text=True, timeout=60)
        (evidence / "old-format-refused.log").write_text(old_format.stderr)
        assert old_format.returncode != 0 and "UnsupportedDescribeVersion" in old_format.stderr, (
            "the candidate did not refuse the baseline's Store format")
        print("PASS candidate refused the 8026 Store format by name", flush=True)
        volume = root / "ocean-volume"
        for entry in volume.iterdir():
            if entry.name != "harbour-private":
                shutil.rmtree(entry) if entry.is_dir() else entry.unlink()
        device = {}

        def recovered(procs):
            site.route(procs.ocean_address)
            capture.edge.route_ocean(procs.ocean_address)
            opener = build_opener(NoRedirect(), HTTPCookieProcessor(http.cookiejar.CookieJar()))
            public_entry(origin, opener)
            issued = open_captain(browser, origin, name)
            row = next(row for row in issued["captains"] if row["ship"] == issued["ship"])
            assert row["name"] == name, f"fresh Store captain is named {row['name']}"
            device.update(ship=issued["ship"], name=row["name"])
            print("PASS device opened a captain on the fresh Store " + json.dumps(device), flush=True)
            browser.guest("await session.close(); sea.dispose()")

        capture = Capture(root, stack, browser_dir / "chrome", harbour_port)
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
            owner.call("POST", "/goog/cdp/execute", {"cmd": "Page.addScriptToEvaluateOnNewDocument",
                                                     "params": {"source": WIRE_RECORDER}})
            owner.go(origin + "/blank.html")
            for name, value in account.cookies.items():
                cookie = {"name": name, "value": value, "path": "/", "httpOnly": True,
                          "sameSite": "Lax", "expiry": account.cookie_expiry[name]}
                owner.call("POST", "/cookie", {"cookie": cookie})
            owner.go(origin + "/")
            browser.go(origin + "/")
            owner.wait_js(f"document.querySelector('#captain')?.textContent === {json.dumps(view['name'])}")
            browser.wait_js(f"document.querySelector('#captain')?.textContent === {json.dumps(device['name'])}")
            assert all(client.evaluate("return window.__fleetSettings.quality") == "low"
                       for client in (owner, browser)), "capture check needs the low graphics setting"
            attached = account.session()
            assert attached["ship"] == view["ship"] and int(attached["generation"]) > 0
            assert attached["ship"] != device["ship"], "Boat account reused the device's ship"
            print("PASS mock OAuth account opened a distinct captain through the watched Place",
                  flush=True)

        def pixels(account):
            initial = {"owner": watch_pixels(owner, "green"), "guest": watch_pixels(browser, "green")}
            guest = Browser(origin, harbour_port)
            guest.cookies = {row["name"]: row["value"] for row in browser.call("GET", "/cookie")}
            own, controller = (client.session() for client in (account, guest))
            target = {name: own[name] for name in ("ship", "generation")}
            member = {name: controller[name] for name in ("ship", "generation")}

            def hold_key():
                status, grant = account.json("POST", "/boat/control/grant", {"controller": member})
                assert status == 200, f"controller grant returned {status}"
                packet = {"target": target, "publish_epoch": grant["publish_epoch"],
                          "input_epoch": grant["input_epoch"], "sequence": "1",
                          "events": [{"Key": [KEY_A, True]}]}
                mark = len(capture.events.read_text())
                status, _ = guest.json("POST", "/boat/input", packet)
                assert status == 200, f"granted input returned {status}"
                wait_for(lambda: f"key {X_KEY_A} down" in capture.events.read_text()[mark:],
                         "the guest desktop did not receive the controller's key")
                return packet, mark

            _, first = hold_key()
            changed = {"owner": watch_pixels(owner, "blue"), "guest": watch_pixels(browser, "blue")}
            wait_for(lambda: f"key {X_KEY_A} up" in capture.events.read_text()[first:],
                     "the first key did not reach its deadman release")
            packet, mark = hold_key()
            status, revoked = account.json("POST", "/boat/control/revoke",
                                           {"input_epoch": packet["input_epoch"]})
            assert status == 200 and revoked["controller"] is None, f"revoke returned {status}"
            refused, _ = guest.json("POST", "/boat/input", {**packet, "sequence": "2"})
            assert refused in (403, 409), f"retired controller sent input, status {refused}"
            wait_for(lambda: f"key {X_KEY_A} up" in capture.events.read_text()[mark:],
                     "guest did not release the key")
            print("PASS owner and second viewer decoded changed X pixels " +
                  json.dumps({"before": initial, "after": changed, "retiredInput": refused}),
                  flush=True)

        pixel_error = None

        def check_pixels(account):
            nonlocal pixel_error
            try:
                pixels(account)
            except (AssertionError, RuntimeError) as error:
                pixel_error = error
                if evidence := os.environ.get("FLEET_CUTOVER_EVIDENCE"):
                    shutil.copy(capture.framebuffer / "Xvfb_screen0", Path(evidence) / "desk-screen.xwd")
                print(f"FAIL integrated desktop pixels or control: {error}", flush=True)

        armed = False

        def arm_revocation():
            # The owner tab is alice's Room, reopened after the Ocean restart. Holding its
            # account requests leaves the Ocean's bind reader as the only way the tab learns
            # that alice's session ended.
            nonlocal armed
            if owner is None:
                return
            name = owner.wait_js("document.querySelector('#reconnect').hidden &&"
                                 " document.querySelector('#captain')?.textContent || null")
            assert name != device["name"], "alice's tab did not reopen her signed-in Room"
            assert owner.guest(MINT_CREDENTIAL), "alice's tab could not mint a place credential"
            control = owner.guest(FRESH_BIND)
            assert control["outcome"] == "Ready", ("alice's live credential did not bind", control)
            sailing = owner.guest("""
                const until = performance.now() + 30000;
                const open = () => __wires.filter(w => w.path === '/ocean/wire' && w.frames > 0 && !w.close);
                while (open().length !== 1 && performance.now() < until) await new Promise(r => setTimeout(r, 100));
                return { open: open().length, wires: __wires.slice(-4), now: Math.round(performance.now()),
                  status: document.querySelector('#status').textContent };
            """)
            assert sailing["open"] == 1, ("alice's tab does not hold one open ocean wire", sailing)
            owner.guest(HOLD_ACCOUNT)
            # The gateway signs a Place credential for 60 s (PLACE_TTL_MS). The session is still
            # live when the one this wire was bound with ends, so the wire has to stay.
            owner.guest("""
                const wire = __wires.findLast(w => w.path === '/ocean/wire' && w.opened !== null && !w.close);
                await new Promise(r => setTimeout(r, Math.max(0, wire.made + 65000 - performance.now())));
                window.__revoking = Math.round(performance.now());
            """)
            armed = True

        revocation_error = None

        def check_revocation():
            # Oracle: std.stream_watch's bound and the runner's close codes. An open guarded wire
            # is re-probed at most 100 ms apart, and a bind-reader denial closes it with 4402
            # (BindingRevoked; 4401 is an unanswered probe or a lapsed expiry), within seconds of
            # the commit and not before. The tab then opens no ocean wire again and asks for no
            # credential. A fresh bind with the same session is refused at its first probe.
            nonlocal revocation_error
            if not armed:
                return
            seen = owner.guest(ROOM_CLOSED)
            mark = seen["revoking"]
            live = [w for w in seen["wires"] if not w["close"] or w["close"]["at"] >= mark]
            code = (live[0]["close"] or {}).get("code") if live else None
            reconnects = sum(w["made"] >= mark for w in live)
            seen["closeCode"], seen["reconnects"] = code, reconnects
            problems = []
            if not live or live[0]["made"] >= mark:
                problems.append("the tab's wire closed while its session was live")
            elif code != 4402:
                problems.append(f"the Place closed the held wire with {code}, not 4402")
            if reconnects:
                problems.append(f"the tab opened {reconnects} more ocean wires for the ended session")
            if any(path == "/auth/place-credential" for _, _, path in seen["held"]):
                problems.append("the tab asked for a Place credential for the ended session")
            if not seen["status"].startswith("Your boat sign-in ended"):
                problems.append("the tab does not say the sign-in ended")
            if problems:
                revocation_error = AssertionError(f"revoked session kept its open Room: {problems} {seen}")
                print(f"FAIL {revocation_error}", flush=True)
                return
            print(f"PASS revoked session closed its open Room with {code} after "
                  f"{reconnects} reconnect attempts " + json.dumps(seen), flush=True)
            fresh = owner.guest(FRESH_BIND)
            if fresh["outcome"] == "Ready":
                revocation_error = AssertionError(f"revoked credential bound again: {fresh}")
                print(f"FAIL {revocation_error}", flush=True)
                return
            print("PASS revoked credential refused at its first probe " + json.dumps(fresh),
                  flush=True)

        lifecycle(root, origin, started=recovered, signed_in=signed_in,
                  capture=capture.command, pixels=check_pixels,
                  revoked=(arm_revocation, check_revocation), harbour_port=harbour_port)
        candidate = (evidence / "ocean.log").read_text()
        after = re.findall(r"Ocean serving activation (\d+)", candidate)
        assert len(after) >= 2 and len(set(after)) == 1, ("same-build reopen changed activation", after)
        print(f"PASS same-build reopen kept activation {after[0]}", flush=True)
        if pixel_error is not None:
            raise pixel_error
        if revocation_error is not None:
            raise revocation_error


if __name__ == "__main__":
    main()
