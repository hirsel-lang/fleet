#!/usr/bin/env python3
"""Exercise the shipped Fleet page in a fresh Chrome profile using WebDriver."""
import argparse
import base64
import hashlib
import html.parser
import json
import os
import queue
import re
import selectors
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
VM = ROOT / "vm"
BOOT = "/vm/boot.html"
RELEASE = json.loads((VM / "manifest.json").read_text())
BASE = f"/vm/assets/{RELEASE['release']}/"


def wait_listener(process, port):
    """Wait for the native listener of a service started by this fixture."""
    while process.poll() is None:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1):
                return
        except ConnectionRefusedError:
            time.sleep(.05)
    raise RuntimeError(f"Service exited before listening on {port} ({process.returncode})")


@contextmanager
def start(command, log, ready, *, cwd=ROOT):
    with log.open("wb") as out, subprocess.Popen(
        command, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    ) as process:
        listening = queue.SimpleQueue()
        stopped = threading.Event()
        pattern = re.compile(ready.encode())

        def copy_output():
            pending = b""
            reported = False
            try:
                with selectors.DefaultSelector() as watch:
                    watch.register(process.stdout, selectors.EVENT_READ)
                    while True:
                        finished = stopped.is_set() or (not reported and process.poll() is not None)
                        if watch.select(0 if finished else 0.1):
                            block = os.read(process.stdout.fileno(), 65536)
                            if not block:
                                break
                            out.write(block)
                            out.flush()
                            if not reported:
                                *lines, pending = (pending + block).split(b"\n")
                                for line in lines:
                                    if match := pattern.search(line):
                                        listening.put(int(match.group(1)))
                                        reported = True
                                        break
                        if finished:
                            break
            finally:
                if not reported:
                    listening.put(None)

        reader = threading.Thread(target=copy_output)
        reader.start()
        try:
            port = listening.get()
            if port is None:
                raise RuntimeError(f"{command[0]} stopped before listening. See {log}")
            yield port
        finally:
            try:
                if process.poll() is None:
                    name = subprocess.run(
                        ["ps", "-o", "comm=", "-p", str(process.pid)],
                        capture_output=True, text=True, check=False,
                    ).stdout.strip()
                    allowed = (Path(command[0]).name, Path(command[0]).resolve().name)
                    if process.poll() is None:
                        if not name or not any(binary.startswith(name) for binary in allowed):
                            raise RuntimeError(f"Refusing to stop PID {process.pid} ({name})")
                        process.terminate()
                process.wait()
            finally:
                stopped.set()
                reader.join()


class Chrome:
    def __init__(self, port, args, capture, profile, *, netlog=True):
        self.endpoint = f"http://127.0.0.1:{port}"
        self.session = ""
        self.capabilities = self.call("POST", "/session", {"capabilities": {"alwaysMatch": {
            "browserName": "chrome",
            "goog:loggingPrefs": {"browser": "ALL"},
            "goog:chromeOptions": {
                **({"binary": args.chrome} if args.chrome else {}),
                "args": [
                    "--headless=new", "--window-size=900,900", "--disable-background-networking",
                    f"--user-data-dir={profile}",
                    *([f"--log-net-log={capture / 'netlog.json'}"] if netlog else []),
                    *args.chrome_arg,
                ],
            },
        }}})
        self.session = f"/session/{self.capabilities['sessionId']}"

    def call(self, method, path, payload=None):
        data = json.dumps(payload).encode() if payload is not None else None
        request = urllib.request.Request(self.endpoint + self.session + path, data=data,
                                         headers={"Content-Type": "application/json"}, method=method)
        try:
            with urllib.request.urlopen(request) as response:
                return json.load(response)["value"]
        except urllib.error.HTTPError as error:
            message = json.load(error)["value"]
            raise RuntimeError(f"{method} {path}: {message['message']}") from error

    def go(self, url):
        self.call("POST", "/url", {"url": url})

    def evaluate(self, script, *args, asynchronous=False):
        route = "async" if asynchronous else "sync"
        return self.call("POST", f"/execute/{route}", {"script": script, "args": args})

    def wait_js(self, expression):
        # Use the browser clock so framebuffer predicates sample what is painted.
        return self.evaluate("""
            const done = arguments[0];
            const sample = () => {
              const answer = (""" + expression + """);
              if (answer) done(answer);
              else requestAnimationFrame(sample);
            };
            sample();
            """, asynchronous=True)

    def guest(self, javascript, *args):
        reply = self.evaluate("""
            const args = Array.from(arguments);
            const done = args.pop();
            (async () => { """ + javascript + """ })()
              .then(value => done({ value }), error => done({ error: String(error) }));
            """, *args, asynchronous=True)
        if "error" in reply:
            raise AssertionError(reply["error"])
        return reply.get("value")

    def tab(self):
        return self.call("GET", "/window")

    def switch(self, handle):
        self.call("POST", "/window", {"handle": handle})

    def new_tab(self, url):
        handle = self.call("POST", "/window/new", {"type": "tab"})["handle"]
        self.switch(handle)
        self.go(url)
        return handle

    def key(self, value):
        self.call("POST", "/actions", {"actions": [{"type": "key", "id": "keyboard",
            "actions": [{"type": "keyDown", "value": value}, {"type": "keyUp", "value": value}]}]})

    def type(self, text):
        self.call("POST", "/actions", {"actions": [{"type": "key", "id": "keyboard",
            "actions": [{"type": action, "value": key} for key in text
                        for action in ("keyDown", "keyUp")]}]})

    def click_sail(self):
        self.call("POST", "/actions", {"actions": [{"type": "pointer", "id": "mouse",
            "parameters": {"pointerType": "mouse"}, "actions": [
                {"type": "pointerMove", "x": 505, "y": 355, "duration": 0},
                {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0},
            ]}]})

    def capture(self, directory):
        self.screenshot(directory / "page.png")
        (directory / "page.html").write_text(self.call("GET", "/source"), encoding="utf-8")
        logs = self.call("POST", "/se/log", {"type": "browser"})
        (directory / "browser.json").write_text(json.dumps(logs, indent=2), encoding="utf-8")

    def screenshot(self, path):
        path.write_bytes(base64.b64decode(self.call("GET", "/screenshot")))

    def quit(self):
        self.call("DELETE", "")


def color_in_frame(hex_color, rows):
    return f"""(() => {{
      const canvas = document.querySelector("#sail");
      const {{ data }} = canvas.getContext("2d").getImageData(0, 0, canvas.width, {rows});
      const color = 0x{hex_color};
      for (let i = 0; i < data.length; i += 4) {{
        if ((data[i] << 16 | data[i+1] << 8 | data[i+2]) === color) return true;
      }}
      return false;
    }})()"""


def page_boot(chrome, origin):
    chrome.go(origin)
    workload = chrome.wait_js('document.querySelector("#boot").textContent.startsWith("Alpine · ") '
                              '&& document.querySelector("#boot").textContent')
    assert workload == "Alpine · Framebuffer terminal", workload
    assert chrome.evaluate('return document.querySelector("#workload").value') == "terminal"
    assert chrome.evaluate('return document.querySelector("#workload").options[0].value') == "terminal"
    assert chrome.evaluate("return crossOriginIsolated")
    for label, expected in {
        "jspi": "JSPI available.", "isolation": "Cross-origin isolated.",
        "transport": "Worker transport: shared.", "disk": "Persistent data disk.",
    }.items():
        assert chrome.evaluate("return document.getElementById(arguments[0]).textContent", label) == expected
    chrome.wait_js(color_in_frame("e6edf3", 16))


def glimmer(chrome):
    # This color belongs to the heart counters in the playing HUD. The animated
    # title screen does not draw those counters. The bloom ring color requires a
    # click or bloom key in the playground independently of cursor motion.
    hearts = color_in_frame("ff7aa8", 40)
    assert not chrome.evaluate(f"return {hearts}")
    chrome.evaluate('document.querySelector("#sail").focus()')
    chrome.key("\ue007")
    chrome.wait_js(hearts)
    chrome.click_sail()
    chrome.wait_js(color_in_frame("80e0a0", 480))
    chrome.evaluate('document.querySelector("#stop").click()')
    chrome.wait_js('document.querySelector("#boot").textContent === "Sail closed."')


def select_workload(chrome, name, label):
    chrome.evaluate("""
        const select = document.querySelector("#workload");
        select.value = arguments[0];
        document.querySelector("#run").click();
    """, name)
    chrome.wait_js(f'document.querySelector("#boot").textContent === {json.dumps("Alpine · " + label)}')


def check_terminal(chrome, capture):
    # With the shell idle, the prompt above the cursor has a stable raster.
    assert chrome.evaluate("""
        const done = arguments[0];
        const canvas = document.querySelector("#sail");
        const ctx = canvas.getContext("2d");
        const first = ctx.getImageData(0, 0, 640, 32).data;
        setTimeout(() => {
          const next = ctx.getImageData(0, 0, 640, 32).data;
          done(first.every((value, i) => value === next[i]));
        }, 300);
    """, asynchronous=True)
    chrome.screenshot(capture / "terminal-still.png")
    chrome.evaluate('document.querySelector("#sail").focus()')
    # Only the guest shell interpreting the keys can paint this exact RGB.
    marker = color_in_frame("1185c9", 480)
    assert not chrome.evaluate(f"return {marker}")
    chrome.type(r"printf '\033[48;2;17;133;201m \033[0m\n'" + "\ue007")
    chrome.wait_js(marker)

    select_workload(chrome, "scroll", "Scrolling text")
    # Require actual text in two rows, then prove the lower line moved up
    # one cell and a different line took its place.
    chrome.wait_js("""(() => {
      const pixels = document.querySelector("#sail").getContext("2d");
      const row = n => {
        const rgba = pixels.getImageData(0, n * 16, 64, 16).data;
        const cyan = rgba.some((r, i) => i % 4 === 0 && r === 0 &&
          rgba[i + 1] === 224 && rgba[i + 2] === 224);
        return cyan ? new Uint32Array(rgba.buffer).join(",") : null;
      };
      const upper = row(26), lower = row(27);
      const previous = window.scrollRows;
      window.scrollRows = [upper, lower];
      return upper && lower && previous && upper === previous[1] && lower !== previous[1];
    })()""")
    chrome.screenshot(capture / "terminal-scroll.png")
    select_workload(chrome, "glimmer", "Glimmer Meadow")
    chrome.wait_js(color_in_frame("ffe27a", 480))
    glimmer(chrome)
    print("PASS: default framebuffer prompt stays still, WebDriver keys reach the shell, scroll moves rows, "
          "and Glimmer accepts keyboard and pointer input after selection.", flush=True)


OPEN_GUEST = """
    const { openGuest } = await import("/vm/guest.js");
    window.statusEvents = {};
    window.guest = await openGuest({
        diskKey: "local/sail", report: (topic, text) => { statusEvents[topic] = text; }
    });
    return statusEvents;
"""
READ_GUEST = """
    const result = await guest.kernel.exec("cat", args);
    if (result.exitCode) throw new Error(result.stderr);
    return result.stdout;
"""
WRITE_GUEST = """
    const result = await guest.kernel.exec("sudo",
        ["-n", "/bin/sh", "-c", 'printf "%s" "$1" > /data/fleet-check', "sh", args[0]]);
    if (result.exitCode) throw new Error(result.stderr);
"""
CLOSE_GUEST = "await guest.close();"


def check_disk(chrome, origin):
    token = uuid.uuid4().hex
    owner = chrome.tab()
    chrome.go(origin + "/licenses")
    assert chrome.guest(OPEN_GUEST)["disk"] == "Persistent data disk."
    packages = chrome.guest(READ_GUEST, "/lib/apk/db/installed")
    terminal = RELEASE["corresponding_source"]["index"]["guest_terminal"]
    mounted = chrome.guest("""
        const path = await guest.mountTerminal();
        const result = await guest.kernel.exec("sha256sum", [path]);
        if (result.exitCode) throw Error(result.stderr);
        return result.stdout.trim();
    """)
    assert mounted.split() == [RELEASE["binaries"][terminal["binary"]]["sha256"], terminal["guest_path"]]
    chrome.guest(WRITE_GUEST, token)
    chrome.guest(CLOSE_GUEST)

    # Reload the real page from a warm cache, then confirm its disk mode and
    # isolation. The source inventory below comes from that booted image.
    page_boot(chrome, origin)
    other = chrome.new_tab(origin + BOOT)
    chrome.wait_js('document.querySelector("#boot").textContent === "Alpine · Framebuffer terminal"')
    assert chrome.evaluate('return document.querySelector("#disk").textContent').startswith(
        "Snapshot-only disk. Another tab owns this disk.")
    chrome.go(origin + "/licenses")
    assert chrome.guest(OPEN_GUEST)["disk"].startswith("Snapshot-only disk.")
    chrome.guest(WRITE_GUEST, "edited in the second tab")
    chrome.guest(CLOSE_GUEST)
    chrome.switch(owner)
    chrome.evaluate('document.querySelector("#stop").click()')
    chrome.wait_js('document.querySelector("#boot").textContent === "Sail closed."')

    chrome.switch(other)
    chrome.go(origin + "/licenses")
    assert chrome.guest(OPEN_GUEST)["disk"] == "Persistent data disk."
    assert chrome.guest(READ_GUEST, "/data/fleet-check") == token
    chrome.guest(CLOSE_GUEST)
    pinned = json.loads((VM / "alpine-sources.lock.json").read_text())
    found = set()
    for record in packages.strip().split("\n\n"):
        fields = dict(line.split(":", 1) for line in record.splitlines() if ":" in line)
        match = pinned[fields["o"]]
        assert fields["V"] == match["version"] and fields["c"] == match["aports_commit"], fields
        found.add(fields["o"])
    assert found == set(pinned), found


def http(origin, path, method="GET", **headers):
    try:
        return urllib.request.urlopen(urllib.request.Request(origin + path, headers=headers, method=method))
    except urllib.error.HTTPError as error:
        return error


def verify_body(response, url, size, sha256, output=None, slow=False):
    hashed = hashlib.sha256()
    total = 0
    started = time.monotonic()
    chunk_size = max(1, size // 32) if slow else 1024 * 1024
    while total < size:
        length = min(chunk_size, size - total)
        if slow:
            # Let the socket fill after the head, then pace the remaining reads.
            due = started + max(1.1, 2 * (total + length) / size)
            time.sleep(max(0, due - time.monotonic()))
        block = response.read(length)
        assert block, f"{url}: received {total} of {size} bytes"
        total += len(block)
        hashed.update(block)
        if output is not None:
            output.write(block)
    assert not response.read(1), url
    assert hashed.hexdigest() == sha256, url
    return time.monotonic() - started


def verify_file(origin, entry):
    with http(origin, entry["url"]) as response:
        assert response.status == 200, (entry["url"], response.status)
        verify_body(response, entry["url"], entry["bytes"], entry["sha256"])


def verify_slow_range(origin, entry, suffix):
    url = entry["url"]
    size = entry["bytes"]
    length = min(size, suffix)
    sha256 = entry["sha256"]
    if length < size:
        packed_path = VM / "dist" / url.removeprefix(BASE)
        with packed_path.open("rb") as packed:
            packed.seek(-length, 2)
            sha256 = hashlib.file_digest(packed, "sha256").hexdigest()

    address = urlsplit(origin)
    with socket.socket() as reader, closing(HTTPConnection(address.netloc)) as connection:
        reader.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 65536)
        reader.settimeout(30)
        reader.connect((address.hostname, address.port))
        connection.sock = reader
        connection.request("GET", url, headers={"Connection": "close", "Range": f"bytes=-{suffix}"})
        with connection.getresponse() as response:
            assert response.status == 206, (url, response.status)
            assert response.headers["Content-Range"] == f"bytes {size - length}-{size - 1}/{size}"
            assert response.headers["Content-Length"] == str(length), url
            elapsed = verify_body(response, url, length, sha256, slow=True)
            print(f"Slow GET {url} returned 206, {length} bytes in "
                  f"{elapsed:.2f} s. SHA-256 matched.", flush=True)


class Links(html.parser.HTMLParser):
    def __init__(self, body):
        super().__init__()
        self.urls = set()
        self.feed(body)

    def handle_starttag(self, tag, attributes):
        if tag == "a":
            self.urls.add(dict(attributes)["href"])


def verify_distribution(origin):
    with http(origin, BOOT) as response:
        assert response.headers["Cross-Origin-Opener-Policy"] == "same-origin"
        assert response.headers["Cross-Origin-Embedder-Policy"] == "require-corp"
    with http(origin, BASE + "unkernel.wasm", "HEAD") as response:
        assert response.headers["Content-Type"] == "application/wasm"
    with http(origin, BASE + "manifest.json") as response:
        manifest = json.load(response)
    assert manifest == RELEASE
    with http(origin, manifest["licenses"]) as response:
        links = Links(response.read().decode()).urls
    source = manifest["corresponding_source"]
    published = manifest["binaries"] | manifest["notices"]
    release = manifest["release"]
    releases = "https://github.com/hirsel-lang/fleet/releases"
    assert links == {f"{releases}/tag/{release}"}
    assert source["url"] == f"{releases}/download/{release}/corresponding-source.tar"
    assert source["checksum_url"] == source["url"] + ".sha256"
    with http(origin, BASE + "corresponding-source.tar") as response:
        assert response.status == 404
    for entry in published.values():
        verify_file(origin, entry)

    distro = manifest["binaries"]["alpine.erofs"]
    etag = f'"{distro["sha256"]}"'
    with http(origin, distro["url"], "HEAD") as response:
        assert response.status == 200 and response.headers["ETag"] == etag
    with http(origin, distro["url"], Range=f'bytes={distro["bytes"]}-') as response:
        assert response.status == 416
        assert response.headers["Content-Range"] == f'bytes */{distro["bytes"]}'
    with http(origin, distro["url"], **{"If-None-Match": etag}) as response:
        assert response.status == 304 and response.headers["ETag"] == etag

    verify_slow_range(origin, distro, suffix=4 * 1024 * 1024)
    with urllib.request.urlopen(source["checksum_url"], timeout=30) as response:
        assert response.read(256).decode("ascii") == f'{source["sha256"]}  corresponding-source.tar\n'
    with tempfile.TemporaryFile() as downloaded:
        with urllib.request.urlopen(source["url"], timeout=30) as response:
            assert response.status == 200
            verify_body(response, source["url"], source["bytes"], source["sha256"], downloaded)
        print("GitHub corresponding-source archive and checksum matched.", flush=True)
        downloaded.seek(0)
        with tarfile.open(fileobj=downloaded) as archive:
            index = json.load(archive.extractfile("SOURCE-INDEX.json"))
            assert index == source["index"]
            assert set(archive.getnames()) == {"SOURCE-INDEX.json", *index["files"]}
            assert index["licenses"] == manifest["licenses"]
            assert index["manifest"] == BASE + "manifest.json"
            assert index["binaries"] == {name: entry["sha256"] for name, entry in manifest["binaries"].items()}
            for name, sha256 in index["files"].items():
                with archive.extractfile(name) as body:
                    assert hashlib.file_digest(body, "sha256").hexdigest() == sha256, name
            verify_terminal_build(archive, index["guest_terminal"], manifest)


def verify_terminal_build(archive, terminal, manifest):
    # Authenticate the downloaded release before running its build script.
    # Build in a clean directory and compare with the served executable, whose
    # checksum also matches the file Alpine sees on the read-only mount.
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        for name in terminal["files"]:
            archive.extract(name, work, filter="data")
        lock = json.load(archive.extractfile("unkernel.lock.json"))["guest_terminal"]
        assert terminal["binary"] == lock["binary"]
        binary = work / lock["binary"]
        subprocess.run([sys.executable, work / "terminal/build.py",
                        work / "terminal" / lock["libvterm"], work / "linux-source.tar.gz", binary],
                       check=True)
        with binary.open("rb") as body:
            digest = hashlib.file_digest(body, "sha256").hexdigest()
        assert digest == manifest["binaries"][lock["binary"]]["sha256"] == lock["sha256"]
    print(f"PASS: downloaded corresponding source rebuilt fleet-terminal ({digest}).", flush=True)


def check_first_range(netlog):
    data = json.loads(netlog.read_text())
    types = data["constants"]["logEventTypes"]
    target = f"GET {BASE}alpine.erofs HTTP/1.1"
    start = next(event for event in data["events"]
                 if event["type"] == types["HTTP_TRANSACTION_SEND_REQUEST_HEADERS"]
                 and event.get("params", {}).get("line", "").strip() == target)
    assert "range: bytes=0-262143" in [line.lower() for line in start["params"]["headers"]]
    response = next(event for event in data["events"]
                    if event["source"]["id"] == start["source"]["id"]
                    and event["type"] == types["HTTP_TRANSACTION_READ_RESPONSE_HEADERS"])
    headers = [line.lower() for line in response["params"]["headers"]]
    assert headers[0].split()[1] == "206", headers
    distro = RELEASE["binaries"]["alpine.erofs"]
    assert f'content-range: bytes 0-262143/{distro["bytes"]}' in headers
    assert f'etag: "{distro["sha256"]}"' in headers


def run(args, capture):
    with tempfile.TemporaryDirectory() as build:
        server = str(Path(build) / "hirsel-fleet-harbour")
        command = [args.hirsel, "build", "harbour", "-o", server,
                   "--locked",
                   "--dir", "web", "--dir", "vm/dist", "--dir", "vm",
                   "--grant", "Net=Listen 127.0.0.1/32 0-65535",
                   "--grant", "Clock", "--grant", "Tasks", "--grant", "Random", "--grant", "Stdout", "--grant", "Stderr"]
        with (capture / "build.log").open("w") as log:
            subprocess.run(command, cwd=ROOT, check=True, stdout=log, stderr=subprocess.STDOUT)
        check_harbour(args, capture, server)


def check_harbour(args, capture, server):
    with start([server, "0"], capture / "harbour.log",
               r"^LISTEN 127\.0\.0\.1:(\d+)$") as port:
        origin = f"http://127.0.0.1:{port}"
        with tempfile.TemporaryDirectory() as profile, start(
            [args.chromedriver, "--port=0"], capture / "chromedriver.log",
            r"ChromeDriver was started successfully on port (\d+)",
        ) as driver:
            chrome = Chrome(driver, args, capture, profile)
            try:
                page_boot(chrome, origin)
                check_terminal(chrome, capture)
                check_disk(chrome, origin)
                verify_distribution(origin)
            except BaseException:
                try:
                    chrome.capture(capture)
                except Exception as error:
                    print(f"Browser capture failed: {error}", file=sys.stderr)
                raise
            finally:
                chrome.quit()
        check_first_range(capture / "netlog.json")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hirsel", default="hirsel")
    parser.add_argument("--chromedriver", default="chromedriver")
    parser.add_argument("--chrome")
    parser.add_argument("--chrome-arg", action="append", default=[])
    args = parser.parse_args()
    parent = ROOT / ".local"
    parent.mkdir(exist_ok=True)
    capture = Path(tempfile.mkdtemp(prefix="boot-check-", dir=parent))
    print(f"Check evidence: {capture}", flush=True)
    run(args, capture)
    print("PASS: default terminal, isolation, Wasm, first Range, Glimmer input, disk ownership, "
          "slow Range and checksum-exact GitHub source rebuild.")


if __name__ == "__main__":
    main()
