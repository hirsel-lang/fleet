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
import json
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from urllib.request import Request, urlopen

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


def serve(image, name, volume, http_port):
    """Start `image` on the Store volume; seconds until it serves the page, or None.

    start.py takes only the dedicated Fly IPv4; the container advertises it to nobody but itself."""
    docker("run", "-d", "--name", name, "-p", f"127.0.0.1:{http_port}:8081",
           "--add-host", "fly-global-services:127.0.0.1", "-v", volume + ":/srv/fleet/ocean-volume",
           "-e", f"PUBLIC_HOST={HOST}", "-e", "PUBLIC_IPV4=37.16.18.194", "-e", "BOAT_CLIENT_ID=fleet-returning",
           "-e", "BOAT_CLIENT_SECRET=not-a-secret", "--cpus", "2", "--memory", "4g", image)
    began = time.monotonic()
    while time.monotonic() - began < 300:
        try:
            with urlopen(Request(f"http://127.0.0.1:{http_port}/play/index.html", headers={"Host": HOST}),
                         timeout=5) as reply:
                if reply.status == 200:
                    return time.monotonic() - began
        except OSError:
            pass
        if docker("inspect", "-f", "{{.State.Running}}", name).stdout.strip() != "true":
            return None
        time.sleep(0.3)
    return None


def visit(port, args, work, profile, wait):
    """Open the real page in `profile`; the page state once seated, or after `wait` seconds."""
    chrome = Chrome(port, args, work, profile, netlog=False)
    try:
        chrome.call("POST", "/timeouts", {"script": 30000})
        began = time.monotonic()
        chrome.go(f"https://{HOST}/")
        while True:
            seen = chrome.guest(PAGE)
            seen["after_s"] = round(time.monotonic() - began, 1)
            if seen["captain"] or seen["after_s"] > wait:
                return seen
            time.sleep(0.25)
    finally:
        chrome.quit()


def check(options):
    name, volume = f"{run_id()}-returning", f"{run_id()}-returning-store"
    http_port, tls_port = closed_port(), closed_port()
    docker("rm", "-f", name, check=False)
    docker("volume", "rm", "-f", volume, check=False)
    docker("volume", "create", volume)
    with tempfile.TemporaryDirectory(prefix="fleet-returning-") as scratch, ExitStack() as stack:
        work = Path(scratch)
        stack.callback(docker, "volume", "rm", "-f", volume, check=False)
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

        assert serve(options.current, name, volume, http_port) is not None, \
        "current image did not serve: " + docker("logs", name, check=False).stderr[-2000:]
        after = visit(port, args, work, profile, 45)
        print("current release, same profile:", json.dumps(after), flush=True)
        assert after["captain"] and after["after_s"] <= SEATED_WITHIN_S, \
            f"returning visitor not seated within {SEATED_WITHIN_S} s: {after}"
        # The profile held storage the current client does not write, or this law tested nothing.
        assert before["dbs"] and before["dbs"] != after["dbs"], (before["dbs"], after["dbs"])
        assert after["captain"] == before["captain"], (before["captain"], after["captain"])
        print(f"PASS a returning visitor of the previous release is seated in {after['after_s']} s "
              f"as {after['captain']}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--previous", required=True, help="image of the release visitors already hold")
    parser.add_argument("--current", required=True, help="image of the release under test")
    parser.add_argument("--chromedriver", required=True)
    parser.add_argument("--chrome", required=True)
    parser.add_argument("--chrome-arg", action="append", default=[])
    try:
        check(parser.parse_args())
    except AssertionError as error:
        print(f"FAIL {error}", flush=True)
        sys.exit(1)
