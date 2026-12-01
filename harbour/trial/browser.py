"""Chrome WebDriver and test-process helpers."""
import base64
import json
import os
import queue
import re
import selectors
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def wait_listener(process, port):
    """Wait for the native listener of a service started by this fixture."""
    while process.poll() is None:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1):
                return
        except ConnectionRefusedError:
            time.sleep(.05)
    raise RuntimeError(f"Service exited before listening on {port} ({process.returncode})")


def launched(executable, *arguments):
    """A built executable under the launcher: Harbour's Net Resolve grant needs its resolver."""
    return [os.environ.get("HIRSEL", "hirsel"), "launcher", "run", str(executable), "--", *arguments]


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
