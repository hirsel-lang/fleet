#!/usr/bin/env python3
"""Qualify guest desktop media, pairing and leased control.

`--suite capture` runs the whole local stack: the ocean and SFU dev Places, the
test-only harbour entry `trial`, a TLS edge, an Xvfb desktop with the guest
helper, and sandboxed Chrome viewers in their own systemd scope.
`--suite real` provisions one Boat sandbox with the scoped key, pairs its
helper with an off-host-reachable harbour and deletes it again.

Evidence never contains device credentials, tickets, session ids, SDP or keys.
"""
import argparse
import base64
import hashlib
import json
import os
import re
import secrets
import select
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from contextlib import ExitStack, contextmanager
from pathlib import Path

from workspace import dev_address, gateway_fixture, run_id

ROOT = Path(__file__).resolve().parents[2]
HIRSEL = os.environ.get("HIRSEL", "hirsel")
BROWSER = Path.home() / ".local/share/hirsel-browser/current"
EDGE_PORT = 8443
ORIGIN = f"https://localhost:{EDGE_PORT}"
KEY_A = 38
X_KEY_A = KEY_A + 8  # The desk logs X keycodes, which are evdev codes plus 8.
SAIL_CAP = 4
DESK_RGB = {"red": [224, 32, 32], "green": [0, 192, 64], "blue": [32, 64, 255],
            "yellow": [255, 208, 0], "white": [255, 255, 255]}


def harbour_command(package, ocean, sfu, origin):
    return [HIRSEL, "run", str(package), "--locked", "--entry", "hirsel.ai/fleet/harbour@1/main/trial",
            "--dir", "web", "--dir", ".local/captain/ocean-volume/harbour-private",
            "--grant", "Clock", "--grant", "Tasks", "--grant", "Random", "--grant", "Stdout",
            "--grant", "Stderr", "--grant",
            "Net=Listen 127.0.0.1/32 1-65535;Connect 127.0.0.1/32 1-65535",
            "--", "0", "0", ocean, sfu, "--origin", origin]


HARBOUR_READY = r"^LISTEN 127\.0\.0\.1:(\d+) TRIAL 127\.0\.0\.1:(\d+)$"


# Joins on the page session (media requests carry the browser's cookie captain) and sends
# an oversized offer, a 17-section offer and a valid 31,800-byte offer.
OFFER_PROBE = """const s = window.session;
    let joined;
    try { joined = await s.media('0', {Join: [false, 'Desktop']}); }
    catch (e) { return {join: e.status ?? String(e.message || e)}; }
    const offer = async (n, pad) => {
      const pc = new RTCPeerConnection();
      const codecs = RTCRtpReceiver.getCapabilities('video').codecs.filter(
        c => ['video/vp8', 'video/rtx'].includes(c.mimeType.toLowerCase()));
      for (let i = 0; i < n; i++) {
        pc.addTransceiver('video', {direction: 'recvonly'}).setCodecPreferences(codecs);
      }
      let sdp = (await pc.createOffer()).sdp;
      pc.close();
      while (sdp.length < pad) sdp += 'a=x-fleet-pad:' + 'p'.repeat(80) + '\\r\\n';
      return sdp;
    };
    const attempt = async sdp => {
      try { await s.media(joined.admission, {Offer: ['1', sdp]}); return 200; }
      catch (e) { return e.status ?? String(e.message || e); }
    };
    const result = {bytes: await attempt(await offer(1, 32100)),
                    sections: await attempt(await offer(17, 0)),
                    control: await attempt(await offer(1, 31800))};
    await s.media(joined.admission, 'Leave').catch(() => {});
    return result;"""


class Failed(AssertionError):
    pass


class StopAfter(Exception):
    pass


STOP_AFTER = None


def law(results, name, ok, detail):
    results.append({"law": name, "ok": bool(ok), "detail": detail})
    print(("PASS " if ok else "FAIL ") + name + "  " + json.dumps(detail, default=str), flush=True)
    if name == STOP_AFTER:
        raise StopAfter(bool(ok))
    return ok


def host_ready():
    load = float(Path("/proc/loadavg").read_text().split()[0])
    available = next(int(line.split()[1]) for line in Path("/proc/meminfo").read_text().splitlines()
                     if line.startswith("MemAvailable:")) * 1024
    return load, available


def own_process(proc, *names):
    name = subprocess.run(["ps", "-o", "comm=", "-p", str(proc.pid)], capture_output=True,
                          text=True, check=False).stdout.strip()
    return any(n.startswith(name) for n in names) if name else False


def capture_slice_name():
    return run_id() + ".slice"


def capture_units():
    rows = subprocess.check_output(["systemctl", "--user", "list-units", run_id() + "*",
                                    "--all", "--plain", "--no-legend"], text=True)
    return [row.split()[0] for row in rows.splitlines() if row.strip()]


@contextmanager
def capture_slice():
    stale = []
    run = re.escape(run_id())
    for unit in capture_units():
        owned = re.fullmatch(run + r"-(?:browsers|desktop|guest-[a-z]+)-(\d+)\.scope", unit)
        if owned is None:
            owned = re.fullmatch(run + r"-integrated-capture-(\d+)(?:-\d+)?\.scope", unit)
        if owned is not None:
            if Path(f"/proc/{owned[1]}").exists():
                raise Failed(f"Another Fleet capture check owns {unit}")
            stale.append(unit)
    if stale:
        subprocess.run(["systemctl", "--user", "stop", *stale], check=True)
    subprocess.run(["systemctl", "--user", "start", capture_slice_name()], check=True)
    try:
        subprocess.run(["systemctl", "--user", "set-property", "--runtime", capture_slice_name(),
                        "CPUQuota=600%"], check=True)
        yield
    finally:
        subprocess.run(["systemctl", "--user", "stop", capture_slice_name()], check=True)
        assert not capture_units(), "Fleet capture scopes remain after their check"
        print("PASS no Fleet capture scopes remain", flush=True)


def capture_driver(stack, binary, log):
    scope = f"{run_id()}-browsers-{os.getpid()}.scope"
    stack.callback(subprocess.run, ["systemctl", "--user", "stop", scope],
                   check=False, capture_output=True)
    return stack.enter_context(service(
        ["systemd-run", "--user", "--scope", "--quiet", f"--slice={capture_slice_name()}",
         f"--unit={scope}", "-p", "MemoryMax=12G", str(binary), "--port=0"], log,
        r"started successfully on port (\d+)", names=("chromedriver",)))[0]


@contextmanager
def service(command, log, ready=None, *, cwd=ROOT, env=None, timeout=900, names=()):
    """Start a child and wait until a log line matches `ready`. Yields the match."""
    out = log.open("wb")
    proc = subprocess.Popen(command, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            env=env, start_new_session=True)
    found = threading.Event()
    match = {}
    pattern = re.compile(ready.encode()) if ready else None

    def copy():
        pending = b""
        for block in iter(lambda: os.read(proc.stdout.fileno(), 65536), b""):
            out.write(block)
            out.flush()
            if pattern and not found.is_set():
                *lines, pending = (pending + block).split(b"\n")
                for line in lines:
                    if m := pattern.search(line):
                        match["groups"] = [g.decode() for g in m.groups()]
                        found.set()
                        break
        found.set()

    reader = threading.Thread(target=copy, daemon=True)
    reader.start()
    try:
        if pattern:
            if not found.wait(timeout) or "groups" not in match:
                raise Failed(f"{Path(command[0]).name} did not become ready, see {log.name}")
        yield match.get("groups", [])
    finally:
        if proc.poll() is None:
            allowed = (Path(command[0]).name, *names)
            if own_process(proc, *allowed):
                os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(20)
            except subprocess.TimeoutExpired:
                if own_process(proc, *allowed):
                    os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
        reader.join(5)
        out.close()


class Edge(threading.Thread):
    """The public TLS edge: /ocean/wire to the ocean Place, everything else to the harbour."""

    def __init__(self, cert, key, harbour_port, ocean, bind="127.0.0.1", helper=None,
                 observe=None, port=EDGE_PORT):
        super().__init__(daemon=True)
        self.context = None
        if cert is not None:
            self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            self.context.load_cert_chain(cert, key)
        self.harbour = ("127.0.0.1", harbour_port)
        self.route_ocean(ocean)
        # Stands in for the public helper route of the deployed harbour.
        self.helper = helper.read_bytes() if helper else None
        self.observe = observe
        self.listener = socket.create_server((bind, port), reuse_port=False)
        self.closed = False
        # When armed, the next guest reply that carries input events is lost in transit.
        self.drop_events = threading.Event()
        self.dropped = 0

    def route_ocean(self, ocean):
        host, port = ocean.rsplit(":", 1)
        self.ocean = (host, int(port))

    def run(self):
        while not self.closed:
            try:
                raw, _ = self.listener.accept()
            except OSError:
                return
            threading.Thread(target=self.relay, args=(raw,), daemon=True).start()

    def relay(self, raw):
        try:
            client = self.context.wrap_socket(raw, server_side=True) if self.context else raw
            head = b""
            while b"\r\n\r\n" not in head:
                block = client.recv(65536)
                if not block:
                    return
                head += block
                if len(head) > 65536:
                    return
            line, rest = head.split(b"\r\n", 1)
            method, path, version = line.split(b" ", 2)
            if self.helper and method == b"GET" and path == b"/guest/desktop.py":
                client.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/x-python\r\n"
                               b"Connection: close\r\nContent-Length: " +
                               str(len(self.helper)).encode() + b"\r\n\r\n" + self.helper)
                client.close()
                return
            if path == b"/ocean/wire":
                target, line = self.ocean, b" ".join((method, b"/hirsel", version))
            else:
                target = self.harbour
            upstream = socket.create_connection(target)
            upstream.sendall(line + b"\r\n" + rest)
        except (OSError, ValueError, ssl.SSLError):
            raw.close()
            return
        if path == b"/ocean/boat-guest" and self.drop_events.is_set():
            return self.lossy(client, upstream)
        pair = {client: upstream, upstream: client}
        status_line = b""
        observe = self.observe
        try:
            while True:
                ready = [client] if self.context and client.pending() else select.select(list(pair), [], [], 120)[0]
                if not ready:
                    return
                for source in ready:
                    block = source.recv(65536)
                    if not block:
                        return
                    if observe is not None and source is upstream:
                        status_line += block[:128 - len(status_line)]
                        if b"\r\n" in status_line or len(status_line) == 128:
                            status = re.match(rb"HTTP/1\.[01] (\d{3}) ", status_line)
                            if status:
                                observe(method, path, int(status[1]))
                            observe = None
                    pair[source].sendall(block)
        except (OSError, ssl.SSLError):
            return
        finally:
            client.close()
            upstream.close()

    def lossy(self, client, upstream):
        """Relay one guest exchange, withholding the reply if it delivers input events."""
        reply = b""
        try:
            while True:
                ready = [client] if client.pending() else \
                    select.select([client, upstream], [], [], 30)[0]
                if not ready:
                    return
                for source in ready:
                    block = source.recv(65536)
                    if source is client:
                        if not block:
                            return
                        upstream.sendall(block)
                        continue
                    reply += block
                    head, _, body = reply.partition(b"\r\n\r\n")
                    length = re.search(rb"(?im)^content-length:\s*(\d+)", head)
                    if block and not (length and len(body) >= int(length.group(1))):
                        continue
                    if b'"sequence"' in body and self.drop_events.is_set():
                        self.drop_events.clear()
                        self.dropped += 1
                        return
                    client.sendall(reply)
                    return
        except (OSError, ssl.SSLError):
            return
        finally:
            client.close()
            upstream.close()

    def close(self):
        self.closed = True
        self.listener.close()


def tls(work, address=None):
    """A throwaway CA and localhost leaf, valid for one day."""
    def run(*args):
        subprocess.run(["openssl", *args], cwd=work, check=True, capture_output=True)
    run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
        "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=fleet-trial-ca",
        "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign")
    run("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout",
        "leaf.key", "-out", "leaf.csr", "-subj", "/CN=localhost")
    extra = f",IP:{address}" if address else ""
    (work / "ext").write_text(f"subjectAltName=DNS:localhost,IP:127.0.0.1{extra}\n"
                              "extendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n")
    run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
        "-CAcreateserial", "-out", "leaf.pem", "-days", "1", "-extfile", "ext")
    der = subprocess.run(["openssl", "x509", "-in", "leaf.pem", "-pubkey", "-noout"], cwd=work,
                         check=True, capture_output=True).stdout
    der = subprocess.run(["openssl", "pkey", "-pubin", "-outform", "der"], input=der,
                         check=True, capture_output=True).stdout
    return work / "ca.pem", work / "leaf.pem", work / "leaf.key", \
        base64.b64encode(hashlib.sha256(der).digest()).decode()


class Fixture:
    """The trial entry's loopback listener, standing in for the account worker."""

    def __init__(self, port):
        self.base = f"http://127.0.0.1:{port}/trial/"

    def post(self, path, body, session=None):
        headers = {"Content-Type": "application/json"}
        if session:
            headers["Fleet-Trial-Session"] = session
        req = urllib.request.Request(self.base + path, json.dumps(body).encode(), headers)
        try:
            with urllib.request.urlopen(req, timeout=10) as response:
                return response.status, json.loads(response.read() or b"null")
        except urllib.error.HTTPError as error:
            return error.code, None


def guest_post(ca, ticket, packet):
    context = ssl.create_default_context(cafile=str(ca))
    req = urllib.request.Request(ORIGIN + "/ocean/boat-guest", json.dumps(packet).encode(),
                                 {"Authorization": "Bearer " + ticket, "Origin": ORIGIN,
                                  "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10, context=context) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


OBSERVE = r"""
window.pcs = [];
window.videos = [];
window.RTCPeerConnection = class extends RTCPeerConnection {
  constructor(config) { super(config); pcs.push(this); }
};
const play = HTMLVideoElement.prototype.play;
HTMLVideoElement.prototype.play = function () { videos.push(this); return play.call(this); };
const send = window.fetch;
window.fetch = async (...args) => {
  const url = new URL(args[0], location.href);
  if (url.origin === location.origin && url.pathname === '/auth/session') {
    return Response.json({signed_in: false, principal: 'guest', csrf: 'capture-fixture'});
  }
  if (url.origin === location.origin && url.pathname === '/auth/place-credential') {
    return Response.json({credential: JSON.parse(args[1].body).device});
  }
  if (url.origin === location.origin && url.pathname === '/ocean/media') {
    const headers = new Headers(args[1]?.headers);
    headers.set('Authorization', 'Bearer ' + localStorage.getItem('fleet-device'));
    args[1] = {...args[1], headers};
  }
  const r = await send(...args);
  if (r.url.endsWith('/ocean/media') && r.ok) window.mediaState = await r.clone().json();
  return r;
};
window.inbound = async () => {
  const pc = pcs.at(-1);
  if (!pc) return {frames: 0, keyframes: 0, plis: 0};
  const stats = await pc.getStats();
  const video = [...stats.values()].filter(s => s.type === 'inbound-rtp' && s.kind === 'video');
  const transport = [...stats.values()].find(s => s.type === 'transport' && s.selectedCandidatePairId);
  const pair = transport && stats.get(transport.selectedCandidatePairId);
  const local = pair && stats.get(pair.localCandidateId);
  const sum = key => video.reduce((n, s) => n + (s[key] || 0), 0);
  return {frames: sum('framesDecoded'), keyframes: sum('keyFramesDecoded'), plis: sum('pliCount'),
    width: Math.max(0, ...video.map(s => s.frameWidth || 0)), streams: video.length,
    codec: stats.get(video[0]?.codecId)?.mimeType, state: pc.connectionState,
    candidate: local?.candidateType, protocol: local?.protocol, relay: local?.relayProtocol};
};
window.sailPixels = () => {
  const v = videos.filter(v => v.srcObject && v.videoWidth).at(-1);
  if (!v) return null;
  const c = document.createElement('canvas'); c.width = 960; c.height = 540;
  const ctx = c.getContext('2d'); ctx.drawImage(v, 0, 0, 960, 540);
  const mean = (x, y, w, h) => {
    const d = ctx.getImageData(x, y, w, h).data, rgb = [0, 0, 0];
    for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; ++k) rgb[k] += d[i + k];
    return rgb.map(n => Math.round(n / (d.length / 4)));
  };
  return {width: v.videoWidth, height: v.videoHeight, center: mean(448, 238, 64, 64),
          top: mean(0, 0, 960, 24), bottom: mean(0, 516, 960, 24)};
};
window.negotiations = [];
const remote = RTCPeerConnection.prototype.setRemoteDescription;
RTCPeerConnection.prototype.setRemoteDescription = function (desc) {
  negotiations.push({type: desc.type, bytes: desc.sdp.length,
                     sections: desc.sdp.split(/\r?\nm=/).length - 1});
  return remote.call(this, desc);
};
window.textures = new Map();
window.misbound = [];
if (location.pathname === '/') import('/net/media.js').then(({SailMedia}) => {
  const start = SailMedia.prototype.start;
  SailMedia.prototype.start = function (...args) {
    window.viewer = this;
    const put = this.view.setSailSource;
    this.view.setSailSource = (ship, source, meta) => {
      if (source) textures.set(ship, source); else textures.delete(ship);
      return put.call(this.view, ship, source, meta);
    };
    return start.apply(this, args);
  };
  const frame = SailMedia.prototype.frame;
  SailMedia.prototype.frame = function (f) { frame.call(this, f); window.scene = f; };
});
const wide = src => src instanceof HTMLVideoElement ? src.videoWidth : src.width;
const centre = src => {
  const c = document.createElement('canvas'); c.width = c.height = 1;
  const ctx = c.getContext('2d');
  const w = wide(src), h = src instanceof HTMLVideoElement ? src.videoHeight : src.height;
  ctx.drawImage(src, w / 2 - 2, h / 2 - 2, 4, 4, 0, 0, 1, 1);
  return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
};
const error = (a, b) => a.reduce((n, v, i) => n + (v - b[i]) ** 2, 0);
window.sailSamples = names => {
  const own = scene.ships.find(s => s.isSelf);
  return names.map(id => {
    const ship = scene.ships.find(s => s.id === id), src = textures.get(id);
    return {id, lod: ship?.lod, meters: ship && Math.hypot(ship.x - own.x, ship.z - own.z),
            width: src && wide(src), color: src && wide(src) ? centre(src) : null,
            last: viewer.watches.get(id)?.last ?? 0};
  });
};
// Every 100 ms, every decoded sail must show its own captain's desktop colour.
window.watchColours = expected => setInterval(() => {
  for (const [ship, src] of textures) {
    const want = expected[ship];
    if (!want || !wide(src)) continue;
    const got = centre(src);
    if (error(got, want) < 45 ** 2) continue;
    const owner = Object.keys(expected).find(id => error(got, expected[id]) < 45 ** 2);
    if (owner) misbound.push({ship, owner, got});
  }
}, 100);
"""


class Chrome:
    def __init__(self, port, chrome, profile, extra, spki):
        self.endpoint = f"http://127.0.0.1:{port}"
        self.session = ""
        caps = self.call("POST", "/session", {"capabilities": {"alwaysMatch": {
            "browserName": "chrome", "goog:loggingPrefs": {"browser": "ALL"},
            "goog:chromeOptions": {"binary": str(chrome), "args": [
                "--headless=new", "--window-size=900,700", "--disable-background-networking",
                "--autoplay-policy=no-user-gesture-required",
                f"--ignore-certificate-errors-spki-list={spki}", f"--user-data-dir={profile}",
                *extra]}}}})
        self.session = f"/session/{caps['sessionId']}"
        self.call("POST", "/timeouts", {"script": 180000})
        self.call("POST", "/goog/cdp/execute", {"cmd": "Page.addScriptToEvaluateOnNewDocument",
                                                "params": {"source": OBSERVE}})

    def call(self, method, path, payload=None):
        data = json.dumps(payload).encode() if payload is not None else None
        req = urllib.request.Request(self.endpoint + self.session + path, data=data,
                                     headers={"Content-Type": "application/json"}, method=method)
        try:
            with urllib.request.urlopen(req, timeout=90) as response:
                return json.load(response)["value"]
        except urllib.error.HTTPError as error:
            raise Failed(f"{method} {path}: {json.load(error)['value']['message']}") from error

    def js(self, script, *args):
        reply = self.call("POST", "/execute/async", {"script": """
            const args = Array.from(arguments); const done = args.pop();
            (async () => { """ + script + """ })().then(value => done({value}),
                error => done({error: String(error && error.message || error)}));""", "args": args})
        if "error" in reply:
            raise Failed(reply["error"])
        return reply.get("value")

    def until(self, expression, seconds=60, what=None):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            value = self.js("return " + expression)
            if value:
                return value
            time.sleep(.25)
        raise Failed(f"timed out: {what or expression}")

    def quit(self):
        try:
            self.call("DELETE", "")
        except (Failed, OSError):
            pass


def join(c, name, tcp):
    c.call("POST", "/url", {"url": ORIGIN + "/"})
    c.until("window.mediaState?.admission", 90, "visitor media attached")
    c.js("""const { HarbourSession } = await import('/net/session.js');
        const open = HarbourSession.open;
        HarbourSession.open = async function (options) {
          const session = await open.call(this, options);
          window.session = session;
          return session;
        };""")
    c.js("""const [name, tcp] = args;
        document.querySelector('#tcp').checked = tcp;
        document.querySelector('#name').value = name;
        document.querySelector('#rename').requestSubmit();""", name, tcp)
    c.until("window.pcs.length > 0 && window.mediaState && window.session?.prediction.current", 90, name + " joined media")
    return c.js("""return {device: localStorage.getItem('fleet-device'),
                   ship: window.session.prediction.current.ship}""")


def member(fixture, device, session):
    status, bound = fixture.post("session", {"device": device, "session": session})
    if status != 200:
        raise Failed(f"session registration {status}")
    return {"ship": bound["ship"], "generation": bound["generation"]}


def dominant(rgb, color):
    r, g, b = rgb
    return {"green": g > 120 and g > r + 60 and g > b + 60,
            "blue": b > 120 and b > r + 60 and b > g + 40,
            "yellow": r > 150 and g > 120 and b < 90}[color]


def desk_events(path, since=0):
    lines = path.read_text().splitlines()
    return lines[since:], len(lines)


# The page origin the workspace dev members take as --origin (hirsel.hcfg).
DEV_ORIGIN = 'Origin("web")'


def dev_stack(stack, evidence, env, origin):
    """Serve the ocean and SFU Places under hirsel dev for the page at origin; returns their
    public addresses. The workspace manifest is restored on exit."""
    manifest = ROOT / "hirsel.hcfg"
    original = manifest.read_text()
    if original.count(DEV_ORIGIN) != 3:
        raise Failed("root dev origin arguments changed; update boat_media.DEV_ORIGIN")
    manifest.write_text(original.replace(DEV_ORIGIN, f'Literal("{origin}")'))
    stack.callback(manifest.write_text, original)
    members = ("harbour/ocean", "harbour/sfu")
    for member in members:
        (ROOT / member / ".hirsel-dev/addresses.json").unlink(missing_ok=True)
    stack.enter_context(service([HIRSEL, "dev", ".", "--member", members[0], "--member", members[1],
                                 "--fresh"], evidence / "dev.log",
                                r"hirsel dev harbour/sfu: (Activated)", env=env,
                                names=("hirsel",)))
    return tuple(dev_address(member) for member in members)


def capture_suite(args, evidence):
    results = []
    deadline = time.monotonic() + args.wait_host
    while True:
        load, available = host_ready()
        if load < 24 and available >= 25 << 30:
            print(f"Capture starting at load1 {load:.2f}", flush=True)
            break
        if time.monotonic() > deadline:
            if args.wait_host >= 1200 and available >= 25 << 30:
                print(f"Capture starting at load1 {load:.2f} after the host wait", flush=True)
                break
            raise Failed(f"host busy: load1 {load:.1f}, MemAvailable {available >> 30} GiB")
        time.sleep(15)
    work = Path(os.environ.get("TMPDIR", "/tmp")) / f"boat-media-{os.getpid()}"
    work.mkdir(parents=True)
    ca, cert, key, spki = tls(work)
    state = ROOT / ".local/captain"
    shutil.rmtree(state, ignore_errors=True)
    for name in ("ocean-config", "ocean-volume"):
        (state / name).mkdir(parents=True)
    subprocess.run([HIRSEL, "run", "launcher", "--locked", "--entry",
                    "hirsel.ai/fleet/captain@1/provision/main", "--dir", str(state),
                    "--grant", "Random", "--grant", "Stderr"], cwd=ROOT, check=True)
    # A measured desktop decoder cap of four, so a fifth source must stay a pennant.
    measured = state / "ocean-volume/harbour-private/receiver-results"
    measured.mkdir(exist_ok=True)
    (measured / "desktop-suite.json").write_text(json.dumps({
        "captain": "Sam", "device": "desktop", "scope": "desktop", "cap": SAIL_CAP,
        "details": "{}"}))
    env = dict(os.environ, PATH=str(Path(shutil.which(HIRSEL)).parent) + ":/usr/bin:/bin")
    with ExitStack() as stack:
        stack.enter_context(capture_slice())
        ocean, sfu = dev_stack(stack, evidence, env, ORIGIN)
        ports = stack.enter_context(service(harbour_command(gateway_fixture(work / "fixture", capture=True),
                                                            ocean, sfu, ORIGIN),
                                            evidence / "harbour.log", HARBOUR_READY, env=env,
                                            names=("hirsel", "program")))
        edge = Edge(cert, key, int(ports[0]), ocean)
        edge.start()
        stack.callback(edge.close)
        fixture = Fixture(int(ports[1]))

        display = f":{80 + os.getpid() % 100}"
        stack.enter_context(service(["/usr/bin/Xvfb", display, "-screen", "0", "1280x720x24",
                                     "-nolisten", "tcp"], evidence / "xvfb.log", names=("Xvfb",)))
        time.sleep(1)
        fifo, events = work / "paint", evidence / "desk-events.log"
        os.mkfifo(fifo)
        events.write_text("")
        stack.enter_context(service([sys.executable, "-I", str(ROOT / "harbour/trial/boat_desk.py"),
                                     display, str(events), str(fifo)], evidence / "desk.log",
                                    names=("python3", "python")))
        painter = os.open(fifo, os.O_WRONLY)
        stack.callback(os.close, painter)

        def paint(color):
            os.write(painter, color.encode() + b"\n")

        driver = capture_driver(stack, args.chromedriver, evidence / "driver.log")
        browsers = {}
        for name, tcp in (("owner", False), ("north", False), ("relay", True), ("stranger", False)):
            profile = work / ("profile-" + name)
            extra = ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] if tcp else []
            c = Chrome(driver, args.chrome, profile, extra, spki)
            stack.callback(c.quit)
            browsers[name] = c
        captains = {name: join(c, "trial-" + name + str(os.getpid() % 1000), name == "relay")
                    for name, c in browsers.items()}
        sessions = {name: secrets.token_hex(16) for name in browsers}
        members = {name: member(fixture, captains[name]["device"], sessions[name])
                   for name in browsers}

        guest_scope = f"{run_id()}-desktop-{os.getpid()}.scope"
        helper = subprocess.run(
            ["systemd-run", "--user", "--scope", "--quiet", f"--slice={capture_slice_name()}",
             f"--unit={guest_scope}",
             sys.executable, str(ROOT / "web/guest/desktop.py"), ORIGIN, "--display", display,
             "--chrome", str(args.chrome), "--ca", str(ca)], capture_output=True, text=True,
            timeout=60, env=dict(os.environ, DISPLAY=display))
        if helper.returncode != 0:
            raise Failed("guest helper: " + helper.stderr.strip()[-300:])
        stack.callback(subprocess.run, ["systemctl", "--user", "stop", guest_scope],
                       check=False, capture_output=True)
        ready = json.loads(helper.stdout.strip().splitlines()[-1])
        stack.callback(lambda: fixture.post("retire", {"owner": captains["owner"]["device"],
                                                       "publish_epoch": "1"}))
        status, _ = fixture.post("pair", {"owner": captains["owner"]["device"],
                                          "session": sessions["owner"], "digest": ready["ticket"],
                                          "publish_epoch": "1", "ttl_ms": "300000"})
        law(results, "pair accepted", status == 200, {"status": status})
        status, _ = fixture.post("pair", {"owner": captains["owner"]["device"],
                                          "session": sessions["owner"], "digest": ready["ticket"],
                                          "publish_epoch": "1", "ttl_ms": "300000"})
        law(results, "redelivered pair is idempotent", status == 200, {"status": status})
        # The same ticket under a new binding is a replay, not a redelivery.
        status, _ = fixture.post("pair", {"owner": captains["owner"]["device"],
                                          "session": sessions["owner"], "digest": ready["ticket"],
                                          "publish_epoch": "2", "ttl_ms": "300000"})
        law(results, "replayed ticket under a new binding refused", status == 409,
            {"status": status})

        paint("green")
        for name, c in browsers.items():
            c.until("(async () => (await inbound()).frames > 0)()", 90, name + " decoded the guest")
        routes = {name: c.js("return await inbound()") for name, c in browsers.items()}
        (evidence / "routes.json").write_text(json.dumps(routes, indent=2))
        law(results, "direct UDP viewers", all(
            routes[n]["candidate"] in ("host", "srflx", "prflx") and routes[n]["protocol"] == "udp"
            for n in ("owner", "north", "stranger")), {n: [r["candidate"], r["protocol"]]
                                                       for n, r in routes.items()})
        law(results, "forced TURN/TCP viewer", (routes["relay"]["candidate"], routes["relay"]["relay"])
            == ("relay", "tcp"), routes["relay"])
        law(results, "VP8 publication", all((r["codec"] or "").lower() == "video/vp8"
                                            for r in routes.values()), [r["codec"] for r in routes.values()])
        law(results, "owner self-view decodes", routes["owner"]["frames"] > 0, routes["owner"])

        north, owner = browsers["north"], browsers["owner"]
        own_ship = int(members["owner"]["ship"])
        (evidence / "spawn.json").write_text(json.dumps(
            north.js("return sailSamples(args[0])", [own_ship]), indent=2))
        # The owner's own view is the near tier by distance. A sail asks for the near
        # layer only when it fills the screen or is focused.
        # The desktop animates while the top layer starts; a still 1 Hz desktop gives
        # the sender's bandwidth estimate nothing to grow on.
        focus = f"(window.viewer?.view.focusSail({own_ship}), true)"
        t0, trace = time.monotonic(), []
        probe = (f"const v = window.viewer, w = v?.watches.get({own_ship}); "
                 f"return {{req: v?.view.requestedSailLayer({own_ship}), tier: w?.tier, "
                 f"width: sailPixels()?.width, load: null}};")
        while not owner.js("return " + focus + " && sailPixels()?.width === 960"):
            trace.append({"t": round(time.monotonic() - t0, 1), **owner.js(probe),
                          "load1": os.getloadavg()[0]})
            (evidence / "near-layer.json").write_text(json.dumps(trace, indent=1))
            if time.monotonic() - t0 > 120:
                break
            for _ in range(10):
                paint("white" if int(time.monotonic() * 10) % 2 else "green")
                time.sleep(.1)
        law(results, "near tier reaches the 960 px layer", trace == [] or
            owner.js("return sailPixels()?.width") == 960, trace[-3:])
        paint("green")
        try:  # The frame law below judges the frame; a slow one must not end the suite.
            owner.until("sailPixels() && " + "((p) => p.center[1] > 120 && p.center[0] < 90)"
                        "(sailPixels())", 30, "green near frame")
        except Failed:
            pass
        pixels = owner.js("return sailPixels()")
        owner.js("window.viewer?.view.focusSail(null)")
        law(results, "16:9 desktop fills the 960x540 frame", dominant(pixels["center"], "green")
            and dominant(pixels["top"], "green") and dominant(pixels["bottom"], "green"), pixels)

        time.sleep(3)
        before = north.js("return await inbound()")
        time.sleep(6)
        after = north.js("return await inbound()")
        idle = (after["frames"] - before["frames"]) / 6
        law(results, "idle desktop sends at most the 1 Hz source frame", idle <= 2.5,
            {"fps": round(idle, 2)})
        start = north.js("return await inbound()")
        t0 = time.monotonic()
        while time.monotonic() - t0 < 5:
            paint("white" if int((time.monotonic() - t0) * 30) % 2 else "green")
            time.sleep(1 / 30)
        end = north.js("return await inbound()")
        busy = (end["frames"] - start["frames"]) / 5
        # Each simulcast encoding caps its own rate (240: 5, 480: 10, 960: 15 fps), so
        # 30 Hz damage must reach the viewer at its layer's cap and no faster.
        cap = {240: 5, 480: 10, 960: 15}[end["width"]]
        law(results, "damage-driven capture reaches and holds the layer's frame cap",
            0.7 * cap <= busy <= cap + 1.5, {"fps": round(busy, 2), "width": end["width"],
                                             "cap": cap})
        paint("green")

        time.sleep(3)
        keyframes = north.js("return (await inbound()).keyframes")
        admission = north.js("return mediaState.admission")
        north.js("document.getElementById('rejoin').click()")
        fresh = north.until("(async () => { const s = await inbound(); "
                            "return s.frames > 0 && s.keyframes > 0 && s; })()", 20,
                            "fresh subscription keyframe on an idle desktop")
        law(results, "PLI keyframe on idle desktop", fresh["keyframes"] >= 1,
            {"before": keyframes, "fresh": fresh})
        fresh_pixels = north.until("sailPixels()?.center?.[1] > 120 && sailPixels()", 30,
                                   "fresh green frame from the original desktop")
        new_admission = north.js("return mediaState.admission")
        law(results, "rejoin negotiates a fresh admission with the current desktop",
            admission != new_admission and dominant(fresh_pixels["center"], "green"),
            {"admissionChanged": admission != new_admission, "pixels": fresh_pixels})

        for kind in ("Desktop", "Measurement"):
            refused = north.js("""try { await session.media('0', {Join: [true, args[0]]});
                return 'accepted'; } catch (e) { return String(e.status || e.message || e); }""", kind)
            law(results, f"browser publish refused ({kind})", refused == "403", {"reply": refused})

        owner = captains["owner"]["device"]
        target = members["owner"]
        mark = desk_events(events)[1]
        status, _ = fixture.post("control/input", {"target": target, "publish_epoch": "1",
                                                   "input_epoch": "0", "sequence": "1",
                                                   "events": [{"Key": [KEY_A, True]}]},
                                 sessions["stranger"])
        time.sleep(2)
        seen, _ = desk_events(events, mark)
        law(results, "stranger input 403 without X operations", status == 403 and not
            [e for e in seen if e.startswith(("key", "button"))], {"status": status, "events": seen})
        status, _ = fixture.post("control/grant", {"controller": members["north"]},
                                 sessions["stranger"])
        law(results, "stranger cannot grant", status == 403, {"status": status})

        status, granted = fixture.post("control/grant", {"controller": members["north"]},
                                       sessions["owner"])
        law(results, "owner grants a lease", status == 200 and granted["controller"] == members["north"],
            {"status": status, "state": granted})
        epoch = granted["input_epoch"] if granted else "0"
        status, _ = fixture.post("control/input", {"target": target, "publish_epoch": "1",
                                                   "input_epoch": epoch, "sequence": "1",
                                                   "events": [{"Key": [KEY_A, True]}]},
                                 sessions["relay"])
        law(results, "third caller refused during a lease", status == 403, {"status": status})
        mark = desk_events(events)[1]
        edge.drop_events.set()
        status, _ = fixture.post("control/input", {"target": target, "publish_epoch": "1",
                                                   "input_epoch": epoch, "sequence": "1",
                                                   "events": [{"Key": [KEY_A, True]},
                                                              {"Pointer": [30000, 30000, 0]},
                                                              {"Pointer": [30000, 30000, 1]},
                                                              {"Pointer": [36000, 34000, 1]}]},
                                 sessions["north"])
        law(results, "controller input accepted", status == 200, {"status": status})
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            seen, _ = desk_events(events, mark)
            if f"key {X_KEY_A} down" in seen and "button 1 down" in seen:
                break
            time.sleep(.1)
        law(results, "key held and pointer dragged on X", f"key {X_KEY_A} down" in seen and
            "button 1 down" in seen and "motion" in seen, {"events": seen[-8:]})
        time.sleep(1)
        seen, _ = desk_events(events, mark)
        law(results, "lost guest reply redelivers input exactly once",
            edge.dropped == 1 and seen.count(f"key {X_KEY_A} down") == 1 and
            seen.count("button 1 down") == 1, {"dropped": edge.dropped, "events": seen[-8:]})
        north.until("sailPixels() && " + "((p) => p.center[0] > 150 && p.center[1] > 120 && "
                    "p.center[2] < 90)(sailPixels())", 10, "yellow drag frame reached the viewer")
        law(results, "input visible to viewers", True, north.js("return sailPixels()"))

        # The hold above has lapsed by now (input expires 1.5 s after the last event), so
        # take the current epoch and hold the key and button again, then revoke mid-hold.
        status, held = fixture.post("control/grant", {"controller": members["north"]},
                                    sessions["owner"])
        epoch = held["input_epoch"] if held else epoch
        mark = desk_events(events)[1]
        fixture.post("control/input", {"target": target, "publish_epoch": "1",
                                       "input_epoch": epoch, "sequence": "1",
                                       "events": [{"Key": [KEY_A, True]},
                                                  {"Pointer": [30000, 30000, 1]}]},
                     sessions["north"])
        deadline = time.monotonic() + 5
        while "button 1 down" not in desk_events(events, mark)[0] and time.monotonic() < deadline:
            time.sleep(.05)
        mark = desk_events(events)[1]
        status, revoked = fixture.post("control/revoke", {"input_epoch": epoch}, sessions["owner"])
        law(results, "owner revokes", status == 200 and revoked["controller"] is None,
            {"status": status, "state": revoked})
        status, _ = fixture.post("control/input", {"target": target, "publish_epoch": "1",
                                                   "input_epoch": epoch, "sequence": "2",
                                                   "events": [{"Key": [KEY_A, False]}]},
                                 sessions["north"])
        law(results, "delayed old-epoch event refused", status in (403, 409), {"status": status})
        time.sleep(4)
        seen, _ = desk_events(events, mark)
        releases = [e for e in seen if e in (f"key {X_KEY_A} up", "button 1 up")]
        law(results, "revoke releases key and button exactly once",
            sorted(releases) == sorted([f"key {X_KEY_A} up", "button 1 up"]) and
            not [e for e in seen if e.endswith("down")], {"events": seen})
        mark = desk_events(events)[1]
        time.sleep(3)
        seen, _ = desk_events(events, mark)
        law(results, "no X operations after release", not [e for e in seen if e.startswith(
            ("key", "button"))], {"events": seen})

        status = guest_post(ca, secrets.token_hex(32), {"admission": "0", "epoch": "0", "ack": "0",
                                                        "lost": False, "action": "Leave"})
        law(results, "unknown ticket refused", status in (401, 403, 404), {"status": status})

        subprocess.run(["systemctl", "--user", "freeze", guest_scope], check=True)
        try:
            stale = north.until("viewer.watches.get(" + str(own_ship) + ")?.stale", 15,
                                "missing decoded frames become stale")
            sailed = north.js("""
                const own = f => f.fleet.find(s => s.hull.id === f.ship);
                const start = own(session.prediction.current);
                let next = await session.intent({Steer: {turn: 0, sheet: -1, anchored: false}});
                const until = performance.now() + 8000;
                while (own(next).hull.x === start.hull.x && own(next).hull.z === start.hull.z) {
                    if (performance.now() >= until) throw Error('helm stopped with the guest');
                    await new Promise(r => requestAnimationFrame(r));
                    next = session.prediction.current;
                }
                return { moved: true, tick: next.tick };
            """)
            law(results, "helm accepts movement while decoded media is stale", stale and sailed["moved"],
                {"tick": sailed["tick"]})
        finally:
            subprocess.run(["systemctl", "--user", "thaw", guest_scope], check=True)

        before = north.js("return await inbound()")
        status, _ = fixture.post("unbind", {"owner": owner, "publish_epoch": "1"})
        law(results, "grant loss accepted by fixture", status == 200, {"status": status})
        time.sleep(8)
        mid = north.js("return await inbound()")
        time.sleep(4)
        last = north.js("return await inbound()")
        law(results, "retired publisher stops reaching open viewers",
            last["frames"] == mid["frames"] or last["streams"] == 0,
            {"before": before["frames"], "after": [mid["frames"], last["frames"]]})
        sails_stage(stack, work, evidence, fixture, browsers, ca, args, results)
    (evidence / "capture.json").write_text(json.dumps(results, indent=2))
    failed = [r["law"] for r in results if not r["ok"]]
    print(f"capture: {len(results) - len(failed)}/{len(results)} laws passed", flush=True)
    return not failed


def guest_desktop(stack, work, evidence, name, color, args, ca):
    """One Xvfb desktop of a solid colour with the guest helper in its own browser scope."""
    display = f":{110 + (os.getpid() + len(list(work.glob('desk-*')))) % 80}"
    stack.enter_context(service(["/usr/bin/Xvfb", display, "-screen", "0", "1280x720x24",
                                 "-nolisten", "tcp"], evidence / f"xvfb-{name}.log",
                                names=("Xvfb",)))
    time.sleep(1)
    fifo = work / f"desk-{name}"
    os.mkfifo(fifo)
    stack.enter_context(service([sys.executable, "-I", str(ROOT / "harbour/trial/boat_desk.py"),
                                 display, str(evidence / f"desk-{name}.events"), str(fifo)],
                                evidence / f"desk-{name}.log", names=("python3", "python")))
    painter = os.open(fifo, os.O_WRONLY)
    stack.callback(os.close, painter)
    os.write(painter, color.encode() + b"\n")
    scope = f"{run_id()}-guest-{name}-{os.getpid()}.scope"
    stack.callback(subprocess.run, ["systemctl", "--user", "stop", scope],
                   check=False, capture_output=True)
    helper = subprocess.run(
        ["systemd-run", "--user", "--scope", "--quiet", f"--slice={capture_slice_name()}",
         f"--unit={scope}",
         "-p", "CPUQuota=200%", "-p", "MemoryMax=2G", sys.executable, str(ROOT / "web/guest/desktop.py"),
         ORIGIN, "--display", display, "--chrome", str(args.chrome), "--ca", str(ca)],
        capture_output=True, text=True, timeout=90, env=dict(os.environ, DISPLAY=display))
    if helper.returncode != 0:
        raise Failed(f"guest helper {name}: " + helper.stderr.strip()[-300:])
    return json.loads(helper.stdout.strip().splitlines()[-1])["ticket"]


def sails_stage(stack, work, evidence, fixture, browsers, ca, args, results):
    """Five guest sources against a viewer whose measured decoder cap is four."""
    host, viewer = browsers["stranger"], browsers["north"]
    # Offer admission, run first on the relay viewer's own page session: media requests carry the
    # browser's cookie captain, and this stage does not use the relay browser.
    probe = browsers["relay"].js(OFFER_PROBE)
    law(results, "offers over 32000 bytes or 16 sections are refused",
        probe == {"bytes": 422, "sections": 422, "control": 200}, probe)
    # The layer is the lowest of the distance tier, the ceiling and the viewer's on-screen
    # request. Requesting the top layer for every sail leaves distance alone to pick the tier.
    viewer.js("window.viewer?.view.focusSail(null); "
              "window.viewer.view.requestedSailLayer = () => 2; return true")
    colors = list(DESK_RGB)
    devices = [secrets.token_hex(32) for _ in range(len(colors) + 1)]
    host.js("window.owners = []; return true")
    for i, device in enumerate(devices):  # One script per session keeps each under the timeout.
        opened = host.js("""const {HarbourSession} = await import('/net/session.js');
            let queued = null;
            const session = HarbourSession.open({name: 'sail' + args[0] + args[1],
                                                 credential: async () => args[2],
                                                 onQueue: place => { queued = place; }});
            const late = new Promise(resolve => setTimeout(resolve, 60000, 'late'));
            const got = await Promise.race([session, late]).catch(e => String(e?.message ?? e));
            if (got === 'late' || typeof got === 'string') return {got, queued};
            owners.push(got);
            return true;""", i, os.getpid() % 1000, device)
        if opened is not True and "503" in str(opened.get("got")):
            # The room admit has a 10 s deadline, which a CPU-capped run can miss once.
            opened = host.js("""const {HarbourSession} = await import('/net/session.js');
                owners.push(await HarbourSession.open({name: 'sail' + args[0] + args[1],
                                                       credential: async () => args[2]}));
                return true;""", i, os.getpid() % 1000, device)
        if opened is not True:
            raise Failed(f"sail owner {i} did not open: {opened}")
    host.until("owners.every(s => s.prediction.current)", 60, "sail owners placed")
    ships = host.js("return owners.map(s => s.prediction.current.ship)")
    expected = {str(ship): DESK_RGB[c] for ship, c in zip(ships, colors)}
    viewer.js("watchColours(args[0]); return true", expected)
    sessions = [secrets.token_hex(16) for _ in colors]

    def source(i):
        member(fixture, devices[i], sessions[i])
        digest = guest_desktop(stack, work, evidence, colors[i], colors[i], args, ca)
        status, _ = fixture.post("pair", {"owner": devices[i], "session": sessions[i],
                                          "digest": digest, "publish_epoch": "1",
                                          "ttl_ms": "300000"})
        if status != 200:
            raise Failed(f"pairing source {colors[i]}: {status}")

    def samples(stage):
        rows = viewer.js("return sailSamples(args[0])", ships)
        (evidence / f"sails-{stage}.json").write_text(json.dumps(rows, indent=2))
        return rows

    def own_colors(rows):
        def distance(rgb, color):
            return sum((a - b) ** 2 for a, b in zip(rgb, DESK_RGB[color]))
        return all(r["color"] is None or (distance(r["color"], colors[i]) < 45 ** 2 and
                   min(DESK_RGB, key=lambda color: distance(r["color"], color)) == colors[i])
                   for i, r in enumerate(rows[:len(colors)]))

    sourced = SAIL_CAP + 1  # The last device owns a sail with no desktop (the offer probe).

    for i in range(SAIL_CAP):
        source(i)
    four = ships[:SAIL_CAP]
    # The layer is the lower of the distance tier and the on-screen request, so the
    # tier laws check the server tier and that tier's width ceiling.
    try:
        viewer.until(f"sailSamples({json.dumps(four)}).every(s => s.lod === 'near' && s.color)",
                     180, "four near sails decoded")
    except Failed:
        samples("four-near-timeout")
        raise
    rows = samples("four-near")
    law(results, "four guest sources decode at the near tier in their own colours",
        own_colors(rows[:SAIL_CAP]) and all(r["color"] for r in rows[:SAIL_CAP]), rows[:SAIL_CAP])
    source(SAIL_CAP)
    viewer.until(f"viewer.sails.some(s => s.ship === {ships[SAIL_CAP]})", 60, "fifth sail listed")
    time.sleep(5)
    rows = samples("fifth")
    law(results, "fifth source stays a pennant under the measured cap",
        sum(r["lod"] == "pennant" and r["color"] is None for r in rows[:sourced]) == 1 and
        sum(r["lod"] == "near" for r in rows[:sourced]) == SAIL_CAP and own_colors(rows), rows)

    def steer(turn, anchored=False):
        viewer.js("await session.intent({Steer: {turn: args[0], sheet: -1, anchored: args[1]}})",
                  turn, anchored)

    shown = [s for s, r in zip(ships, rows) if r["lod"] != "pennant"]
    steer(-1)
    viewer.until("((h) => h > 160 && h < 210)(session.prediction.current.fleet.find("
                 "s => s.hull.id === scene.ships.find(h => h.isSelf).id).hull.heading)", 90,
                 "viewer turned away")
    steer(0)
    for tier, meters, width in (("mid", 82, 480), ("far", 175, 240)):
        viewer.until(f"sailSamples({json.dumps(shown)}).every(s => s.meters >= {meters})", 180,
                     f"viewer {meters} m away")
        steer(0, True)
        try:  # The tier law below judges the samples; a slow switch must not end the suite.
            viewer.until(f"sailSamples({json.dumps(shown)}).every(s => s.lod === '{tier}' && "
                         f"s.width && s.width <= {width})", 60, f"{tier} tier within {width}")
        except Failed:
            pass
        rows = samples(tier)
        # Equidistant sails may trade places in the nearest four, so the law counts them.
        law(results, f"{tier} tier caps the layer at {width} px",
            sum(r["lod"] == tier and 0 < (r["width"] or 0) <= width
                for r in rows[:sourced]) == SAIL_CAP and
            all(r["lod"] in (tier, "pennant") for r in rows[:sourced]) and own_colors(rows),
            rows)
        shown = [s for s, r in zip(ships[:sourced], rows) if r["lod"] != "pennant"]
        if tier == "mid":
            steer(0)
    retired = shown[1]
    i = ships.index(retired)
    previous = max(r["last"] for r in rows)
    status, _ = fixture.post("retire", {"owner": devices[i], "publish_epoch": "1"})
    try:  # The replacement law below judges both sails.
        viewer.until(f"((r) => r.lod === 'pennant' && !textures.has({retired}))"
                     f"(sailSamples([{retired}])[0])", 30, "retired sail became a pennant")
    except Failed:
        pass
    waiting = next(s for s in ships if s not in shown)
    try:
        viewer.until(f"((r) => r.lod === 'far' && r.width === 240 && r.color)"
                     f"(sailSamples([{waiting}])[0])", 60, "waiting sail promoted")
    except Failed:
        pass
    rows = samples("replacement")
    misbound = viewer.js("return misbound")
    law(results, "replacement reuses the section without a stale frame",
        status == 200 and own_colors(rows) and not misbound and
        all(r["lod"] == "far" for s, r in zip(ships[:sourced], rows) if s != retired) and
        rows[i]["lod"] == "pennant",
        {"rows": rows, "misbound": misbound[:5]})
    offers = viewer.js("return negotiations")
    (evidence / "negotiations.json").write_text(json.dumps(offers, indent=2))
    law(results, "every description stays within the cap and 32000 bytes",
        offers and all(1 <= o["sections"] <= SAIL_CAP and o["bytes"] <= 32000 for o in offers),
        {"count": len(offers), "max_sections": max((o["sections"] for o in offers), default=0),
         "max_bytes": max((o["bytes"] for o in offers), default=0)})

    steer(0)
    viewer.until(f"sailSamples({json.dumps(ships)}).every(s => s.meters >= 280)", 180,
                 "viewer sailed outside every source AOI")
    steer(0, True)
    viewer.js("document.getElementById('rejoin').click()")
    outside = viewer.until("(async () => {const s = await inbound(); return s.state === 'connected' && s;})()",
                           45, "receive-only media rejoined outside AOI")
    outside_rows = samples("outside")
    law(results, "a rejoined viewer outside AOI has no decoded frames or retained textures",
        outside["frames"] == 0 and all(row["meters"] >= 280 and row["color"] is None
                                      for row in outside_rows), outside_rows)
    host.js("for (const s of owners) await s.close(); return true")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--suite", choices=("capture", "real"), required=True)
    p.add_argument("--evidence", type=Path, default=ROOT / ".local/boat-media")
    p.add_argument("--chrome", type=Path, default=BROWSER / "chrome")
    p.add_argument("--chromedriver", type=Path, default=BROWSER / "chromedriver")
    p.add_argument("--wait-host", type=int, default=1200,
                   help="seconds to wait for load1 < 24 before starting with 25 GiB available")
    p.add_argument("--stop-after", metavar="LAW",
                   help="end the run, with its usual cleanup, once this law is judged")
    args = p.parse_args()
    global STOP_AFTER
    STOP_AFTER = args.stop_after
    args.evidence = args.evidence / args.suite
    args.evidence.mkdir(parents=True, exist_ok=True)
    if args.suite == "capture":
        try:
            ok = capture_suite(args, args.evidence)
        except StopAfter as stop:
            ok = stop.args[0] and not capture_units()
            print("PASS no Fleet capture scopes remain" if not capture_units()
                  else "FAIL capture scopes remain", flush=True)
    else:
        import boat_real
        ok = boat_real.run(args, args.evidence)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
