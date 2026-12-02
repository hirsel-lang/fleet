"""A visitor of the previous release returns after the upgrade and is seated.

The previous image serves the real page on a fresh Store volume; one browser profile opens it and
is seated as a guest, so the profile holds that release's browser client storage. The previous
image stops and the current image starts on the same volume (its first start installs the Store).
The same profile opens the page again.

The bug (lane 8069): the current client refuses the previous client's storage as an unsupported
version on every open, so the page retried for good on "Reconnecting to the ocean". The rule: an
old artifact is refused and replaced, so the page drops the refused state and the visitor is
seated within 10 s with no manual step. The guest's identity is the device proof and the session
cookie, not the refused state, and the Store keeps captains across the install, so the visitor
keeps their name.

The browser reaches the container as https://fleet.hirsel.ai through a local TLS proxy (a
host-resolver rule and the SPKI pin of a throwaway leaf), so cookies and origin checks are the
live ones and nothing reaches the real site.
"""
import argparse
import asyncio
import base64
import hashlib
from http.client import HTTPConnection
import json
import os
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace

from browser import Chrome
from boat_media import capture_driver, capture_slice
from room_browser import closed_port
from workspace import run_id

HOST = "fleet.hirsel.ai"
SEATED_WITHIN_S = 10
# Page state: the status line, the captain's name once seated, and the browser client databases.
PAGE = """const s = document.getElementById('offline');
  const c = document.getElementById('captain')?.textContent;
  return {status: s && !s.hidden ? s.innerText : null, captain: c && !c.startsWith('Joining') ? c : null,
    dbs: (await indexedDB.databases()).map(d => [d.name, d.version])};"""


OBSERVE = """
if (location.protocol === 'https:') {
  const probe = window.fleetProbe = { opened: false, frames: 0, unbound: false };
  new MutationObserver(() => {
    if (document.body?.innerText.includes('(Unbound)')) probe.unbound = true;
  }).observe(document, {subtree: true, childList: true, characterData: true});
  probe.requests = [];
  probe.closes = [];
  const fetchPage = window.fetch;
  window.fetch = async (...args) => {
    const path = new URL(args[0] instanceof Request ? args[0].url : args[0], location.href).pathname;
    const watched = ['/build', '/auth/session', '/auth/place-credential'].includes(path);
    try {
      const response = await fetchPage(...args);
      if (watched) probe.requests.push([path, response.status]);
      return response;
    } catch (error) {
      if (watched) probe.requests.push([path, error.name]);
      throw error;
    }
  };
  const Wire = window.WebSocket;
  window.WebSocket = class extends Wire {
    constructor(url, protocols) {
      super(url, protocols);
      if (new URL(url, location.href).pathname !== '/ocean/wire') return;
      this.addEventListener('open', () => { probe.opened = true; });
      this.addEventListener('message', () => { probe.frames++; });
      this.addEventListener('close', event => { probe.closes.push(event.code); });
    }
  };
  import('/net/session.js').then(({ HarbourSession }) => {
    const open = HarbourSession.open;
    HarbourSession.open = async function (...args) {
      const options = args[0];
      if (options) {
        const onError = options.onError;
        options.onError = error => {
          probe.failure = error.reason ?? error.status ?? error.name;
          onError?.(error);
        };
      }
      let session;
      try {
        session = await open.apply(this, args);
      } catch (error) {
        probe.failure = error.reason ?? error.status ?? error.name;
        throw error;
      }
      probe.hull = () => {
        const image = session.prediction.current;
        return image?.fleet.find(ship => ship.hull.id === image.ship)?.hull;
      };
      return session;
    };
  });
}
"""


def watch_sailing(chrome):
    chrome.call("POST", "/goog/cdp/execute", {
        "cmd": "Page.addScriptToEvaluateOnNewDocument", "params": {"source": OBSERVE}})


def sail(chrome):
    before = chrome.wait_js("window.fleetProbe?.opened && fleetProbe?.frames > 0 && fleetProbe.hull?.()")
    assert before, "the native wire did not deliver the guest's hull"
    chrome.call("POST", "/actions", {"actions": [{"type": "key", "id": "helm", "actions": [
        {"type": "keyDown", "value": "w"}, {"type": "keyDown", "value": "d"},
        {"type": "pause", "duration": 800}, {"type": "keyUp", "value": "d"},
        {"type": "keyUp", "value": "w"},
    ]}]})
    moved = chrome.wait_js("""(() => {
        const h = fleetProbe.hull?.();
        return h && h.heading !== %s && (h.x !== %s || h.z !== %s);
    })()""" % (before["heading"], before["x"], before["z"]))
    assert moved and not chrome.guest("return fleetProbe.unbound"), "movement or clean UI failed"
    assert chrome.guest("return location.pathname") == "/"
    print("PASS guest sails and turns with WASD on the native /ocean/wire upgrade", flush=True)


def docker(*args, check=True):
    return subprocess.run(["docker", *args], check=check, capture_output=True, text=True)


def leaf(work):
    def openssl(*args, **kw):
        return subprocess.run(["openssl", *args], cwd=work, check=True, capture_output=True, **kw).stdout
    openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
            "-keyout", "k.pem", "-out", "c.pem", "-days", "1", "-subj", f"/CN={HOST}",
            "-addext", f"subjectAltName=DNS:{HOST}")
    der = openssl("pkey", "-pubin", "-outform", "der", input=openssl("x509", "-in", "c.pem", "-pubkey", "-noout"))
    return work / "c.pem", work / "k.pem", base64.b64encode(hashlib.sha256(der).digest()).decode()


def tls_proxy(cert, key, tls_port, http_port):
    context = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    context.load_cert_chain(cert, key)

    async def pipe(reader, writer):
        try:
            while data := await reader.read(65536):
                writer.write(data)
                await writer.drain()
        except (ConnectionError, OSError):
            pass
        finally:
            writer.close()

    async def handle(client_reader, client_writer):
        try:
            reader, writer = await asyncio.open_connection("127.0.0.1", http_port)
        except OSError:
            client_writer.close()
            return
        await asyncio.gather(pipe(client_reader, writer), pipe(reader, client_writer))

    async def serve():
        async with await asyncio.start_server(handle, "127.0.0.1", tls_port, ssl=context) as server:
            await server.serve_forever()

    threading.Thread(target=lambda: asyncio.run(serve()), daemon=True).start()


def serve(image, name, volume, http_port, *, direct=False):
    """Start `image` on the Store volume; seconds until it serves the page, or None.

    The container advertises the configured Fly IPv4 only inside this rehearsal."""
    # Fly does not apply Docker's seccomp profile, which denies Exec's clone3.
    security = ["--security-opt", "seccomp=unconfined"] if direct else []
    docker("run", "-d", "--name", name, *security, "-p", f"127.0.0.1:{http_port}:8081",
           "--add-host", "fly-global-services:127.0.0.1", "-v", f"{volume}:/srv/fleet/ocean-volume",
           "-e", f"PUBLIC_HOST={HOST}", "-e", "PUBLIC_IPV4=37.16.18.194", "-e", "BOAT_CLIENT_ID=fleet-returning",
           "-e", "BOAT_CLIENT_SECRET=not-a-secret", "--cpus", "2", "--memory", "4g", image)
    return wait_ready(name, http_port, direct=direct)


def wait_ready(name, http_port, *, direct):
    began = time.monotonic()
    while time.monotonic() - began < 300:
        connection = HTTPConnection("127.0.0.1", http_port, timeout=5)
        try:
            connection.request("GET", "/", headers={"Host": HOST})
            reply = connection.getresponse()
            body = reply.read()
            if direct:
                if reply.status == 200 and not reply.getheader("Location") and b"/play/harbour.js" in body:
                    return time.monotonic() - began
            elif reply.status in (200, 302):
                return time.monotonic() - began
        except OSError:
            pass
        finally:
            connection.close()
        if docker("inspect", "-f", "{{.State.Running}}", name).stdout.strip() != "true":
            return None
        time.sleep(0.3)
    return None


def visit(port, args, work, profile, wait, *, on_seated=None):
    """Open the real page in `profile`; the page state once seated, or after `wait` seconds."""
    chrome = Chrome(port, args, work, profile, netlog=False)
    try:
        chrome.call("POST", "/timeouts", {"script": 30000})
        if on_seated is not None:
            watch_sailing(chrome)
        began = time.monotonic()
        chrome.go(f"https://{HOST}/")
        while True:
            seen = chrome.guest(PAGE)
            seen["after_s"] = round(time.monotonic() - began, 1)
            if seen["captain"]:
                if on_seated is not None:
                    on_seated(chrome, seen["captain"])
                return seen
            if seen["after_s"] > wait:
                return seen
            time.sleep(0.25)
    finally:
        chrome.quit()


def restart_in_place(chrome, captain, name, http_port):
    docker("stop", "--signal", "SIGINT", "-t", "30", name)
    assert docker("inspect", "-f", "{{.State.ExitCode}}", name).stdout.strip() == "0"
    chrome.wait_js("!document.getElementById('offline').hidden")
    print("PASS the open tab noticed the stack stop", flush=True)
    docker("start", name)
    assert wait_ready(name, http_port, direct=True) is not None, "restarted image did not serve"
    began = time.monotonic()
    resumed = None
    while time.monotonic() - began <= SEATED_WITHIN_S:
        resumed = chrome.guest(PAGE)
        if resumed["status"] is None and resumed["captain"] == captain:
            break
        time.sleep(0.1)
    assert resumed["status"] is None and resumed["captain"] == captain, (
        resumed, chrome.guest("return [fleetProbe.requests, fleetProbe.closes, fleetProbe.failure]"))
    assert not chrome.guest("return fleetProbe.unbound")
    print("PASS an open tab kept its captain across a clean container restart", flush=True)


def check(options):
    name = f"{run_id()}-returning"
    http_port, tls_port = closed_port(), closed_port()
    with tempfile.TemporaryDirectory(prefix="fleet-returning-") as scratch, ExitStack() as stack:
        work = Path(scratch)
        volume = work / "store"
        volume.mkdir(mode=0o700)
        # Keep synchronously persisted fixture writes on the caller's TMPDIR.
        # The previous image changes the mount's owner, so restore it before cleanup.
        stack.callback(docker, "run", "--rm", "--user", "0:0", "--entrypoint", "chown",
                       "-v", f"{volume}:/store", options.current, "-R",
                       f"{os.getuid()}:{os.getgid()}", "/store")
        stack.callback(docker, "rm", "-f", name, check=False)
        cert, key, spki = leaf(work)
        tls_proxy(cert, key, tls_port, http_port)
        stack.enter_context(capture_slice())
        port = capture_driver(stack, Path(options.chromedriver), work / "chromedriver.log")
        args = SimpleNamespace(chrome=options.chrome, chrome_arg=[
            f"--host-resolver-rules=MAP {HOST}:443 127.0.0.1:{tls_port}",
            f"--ignore-certificate-errors-spki-list={spki}", "--no-proxy-server", "--mute-audio",
            *options.chrome_arg])
        profile = work / "returning"

        assert serve(options.previous, name, volume, http_port) is not None, \
        "previous image did not serve: " + docker("logs", name, check=False).stderr[-2000:]
        before = visit(port, args, work, profile, 60)
        print("previous release, first visit:", json.dumps(before), flush=True)
        assert before["captain"], "the previous release did not seat its own visitor"
        docker("stop", "-t", "30", name)
        docker("rm", name)

        started = serve(options.current, name, volume, http_port, direct=True)
        assert started is not None, "current image did not serve: " + docker("logs", name).stderr[-2000:]
        if options.require_install:
            logs = docker("logs", name).stdout
            assert logs.count("Running bin/ocean --hirsel-install.") == 1, "expected one Store install"
            assert "Ocean standalone install completed." in logs, "Store install did not complete"
            print("PASS the entrypoint installed the previous image's Store", flush=True)

        def on_seated(chrome, captain):
            assert captain == before["captain"], "the Store install changed the returning captain"
            sail(chrome)
            if options.restart:
                restart_in_place(chrome, captain, name, http_port)
                if options.require_install:
                    assert docker("logs", name).stdout.count("Running bin/ocean --hirsel-install.") == 1

        after = visit(port, args, work, profile, SEATED_WITHIN_S, on_seated=on_seated)
        print("current release, same profile:", json.dumps(after), flush=True)
        assert after["captain"] and after["after_s"] <= SEATED_WITHIN_S, \
            f"returning visitor not seated within {SEATED_WITHIN_S} s: {after}"
        assert before["dbs"], "the previous release did not persist its browser state"
        if not options.require_install:
            # The storage-version refusal law needs a predecessor with a different browser DB.
            assert before["dbs"] != after["dbs"], (before["dbs"], after["dbs"])
        assert after["captain"] == before["captain"], (before["captain"], after["captain"])
        print(f"PASS a returning visitor of the previous release is seated in {after['after_s']} s "
              f"as {after['captain']}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--previous", required=True, help="image of the release visitors already hold")
    parser.add_argument("--current", required=True, help="image of the release under test")
    parser.add_argument("--require-install", action="store_true", help="require the exit-78 install path")
    parser.add_argument("--restart", action="store_true", help="keep the tab open across a clean container restart")
    parser.add_argument("--chromedriver", required=True)
    parser.add_argument("--chrome", required=True)
    parser.add_argument("--chrome-arg", action="append", default=[])
    try:
        check(parser.parse_args())
    except AssertionError as error:
        print(f"FAIL {error}", flush=True)
        sys.exit(1)
