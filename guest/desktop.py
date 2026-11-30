#!/usr/bin/env python3
"""Publish one X desktop with a loopback Chromium renderer and Fleet signaling."""
import argparse
from contextlib import ExitStack
import ctypes as c
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import ssl
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


WIDTH, HEIGHT = 640, 480
FRAME_BYTES = WIDTH * HEIGHT * 4
PAGE = b'<!doctype html><meta charset="utf-8"><canvas width="640" height="480"></canvas><script type="module" src="/guest/publisher.js"></script>'
SCRIPTS = {"/guest/publisher.js", "/net/media.js"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


class XDisplay:
    def __init__(self, name):
        self.x = c.CDLL("libX11.so.6")
        self.test = c.CDLL("libXtst.so.6")
        self.x.XOpenDisplay.argtypes = [c.c_char_p]
        self.x.XOpenDisplay.restype = c.c_void_p
        self.x.XDefaultScreen.argtypes = [c.c_void_p]
        self.x.XDisplayWidth.argtypes = self.x.XDisplayHeight.argtypes = [c.c_void_p, c.c_int]
        self.x.XFlush.argtypes = self.x.XCloseDisplay.argtypes = [c.c_void_p]
        self.test.XTestFakeKeyEvent.argtypes = self.test.XTestFakeButtonEvent.argtypes = [
            c.c_void_p, c.c_uint, c.c_int, c.c_ulong,
        ]
        self.test.XTestFakeMotionEvent.argtypes = [c.c_void_p, c.c_int, c.c_int, c.c_int, c.c_ulong]
        self.display = self.x.XOpenDisplay(name.encode())
        if not self.display:
            raise RuntimeError("X display unavailable")
        self.screen = self.x.XDefaultScreen(self.display)
        self.width = self.x.XDisplayWidth(self.display, self.screen)
        self.height = self.x.XDisplayHeight(self.display, self.screen)
        self.capture_width = max(1, min(WIDTH, HEIGHT * self.width // self.height))
        self.capture_height = max(1, min(HEIGHT, WIDTH * self.height // self.width))
        self.left = (WIDTH - self.capture_width) // 2
        self.top = (HEIGHT - self.capture_height) // 2
        self.keys = set()
        self.buttons = set()

    def key(self, code, down):
        # Xorg's evdev keycodes are Linux input keycodes plus eight.
        if 1 <= code <= 247 and (code in self.keys) != down:
            self.test.XTestFakeKeyEvent(self.display, code + 8, down, 0)
            (self.keys.add if down else self.keys.discard)(code)

    def pointer(self, x, y, mask):
        px = max(0, min(self.capture_width - 1, x * WIDTH // 65536 - self.left))
        py = max(0, min(self.capture_height - 1, y * HEIGHT // 65536 - self.top))
        self.test.XTestFakeMotionEvent(self.display, self.screen, self.width * px // self.capture_width,
                                       self.height * py // self.capture_height, 0)
        pressed = {button for bit, button in ((1, 1), (2, 3), (4, 2)) if mask & bit}
        for button in self.buttons ^ pressed:
            self.test.XTestFakeButtonEvent(self.display, button, button in pressed, 0)
        self.buttons = pressed

    def release(self):
        for code in tuple(self.keys):
            self.key(code, False)
        for button in self.buttons:
            self.test.XTestFakeButtonEvent(self.display, button, False, 0)
        self.buttons.clear()
        self.x.XFlush(self.display)

    def close(self):
        self.release()
        self.x.XCloseDisplay(self.display)


class Desktop:
    def __init__(self, origin, display, ca):
        self.origin = origin
        self.ticket = secrets.token_hex(32)
        self.digest = hashlib.sha256(self.ticket.encode()).hexdigest()
        context = ssl.create_default_context()
        if ca:
            context.load_verify_locations(cafile=ca)
        self.http = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=context))
        self.x = XDisplay(display)
        self.lock = threading.Lock()
        self.frame = None
        self.sequence = 0
        self.last_exchange = time.monotonic()
        self.active = False
        self.retired = threading.Event()
        self.input_until = 0

    def capture(self, frames):
        while frame := frames.read(FRAME_BYTES):
            if len(frame) != FRAME_BYTES:
                break
            self.frame = frame

    def exchange(self, body):
        packet = json.loads(body)
        with self.lock:
            packet["ack"] = str(self.sequence)
        req = urllib.request.Request(self.origin + "/ocean/boat-guest", json.dumps(packet).encode(),
                                     {"Authorization": "Bearer " + self.ticket, "Origin": self.origin,
                                      "Content-Type": "application/json"})
        try:
            with self.http.open(req, timeout=5) as response:
                reply = json.loads(response.read(65536))
        except urllib.error.HTTPError as error:
            if self.active and error.code in (404, 409):
                self.retired.set()
            raise
        with self.lock:
            self.last_exchange = time.monotonic()
            self.active = True
            if reply["reset"] or time.monotonic() >= self.input_until:
                self.x.release()
            if reply["reset"]:
                self.sequence = int(reply["floor"])
            for stroke in reply["events"]:
                sequence = int(stroke["sequence"])
                if sequence != self.sequence + 1:
                    self.x.release()
                    raise RuntimeError("input sequence gap")
                event = stroke["event"]
                if event == "Release":
                    self.x.release()
                elif "Key" in event:
                    self.x.key(*event["Key"])
                elif "Pointer" in event:
                    self.x.pointer(*event["Pointer"])
                self.sequence = sequence
            self.x.x.XFlush(self.x.display)
            self.input_until = time.monotonic() + 1.5
        # The browser needs only the ordinary sender state.
        return json.dumps(reply["media"]).encode()

    def idle(self):
        with self.lock:
            if time.monotonic() >= self.input_until:
                self.x.release()


class Loopback(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def respond(self, code, kind="text/plain", body=b""):
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(body)

    def allowed(self):
        return (self.headers.get_all("Host") == [self.server.authority]
                and self.headers.get("Sec-Fetch-Site", "none") in ("same-origin", "none"))

    def do_GET(self):
        if not self.allowed():
            return self.respond(403)
        if self.path == "/":
            return self.respond(200, "text/html; charset=utf-8", PAGE)
        if self.path == "/frame":
            frame = self.server.desktop.frame
            return self.respond(200, "application/octet-stream", frame) if frame else self.respond(204)
        if self.path in SCRIPTS:
            try:
                with self.server.desktop.http.open(self.server.desktop.origin + self.path, timeout=5) as response:
                    script = response.read(262145)
                if len(script) <= 262144:
                    return self.respond(200, "text/javascript; charset=utf-8", script)
            except OSError:
                pass
            return self.respond(502)
        return self.respond(404)

    def do_POST(self):
        if not self.allowed() or self.headers.get_all("Origin") != ["http://" + self.server.authority]:
            return self.respond(403)
        if self.path != "/media":
            return self.respond(404)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 40960:
                return self.respond(413)
            reply = self.server.desktop.exchange(self.rfile.read(size))
        except urllib.error.HTTPError as error:
            return self.respond(error.code)
        except (OSError, ValueError, KeyError, RuntimeError):
            return self.respond(502)
        return self.respond(200, "application/json", reply)


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(4)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def capture_environment(display):
    environment = {"PATH": os.defpath + ":/usr/local/bin", "HOME": str(Path.home()),
                   "DISPLAY": display}
    if "XAUTHORITY" in os.environ:
        environment["XAUTHORITY"] = os.environ["XAUTHORITY"]
    return environment


def run(origin, display, chrome, ready, ca):
    with ExitStack() as stack:
        desktop = Desktop(origin, display, ca)
        stack.callback(desktop.x.close)
        server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Loopback))
        server.desktop = desktop
        server.authority = f"127.0.0.1:{server.server_port}"
        server.timeout = 0.2
        profile = stack.enter_context(tempfile.TemporaryDirectory(prefix="fleet-chrome-"))
        environment = capture_environment(display)
        ffmpeg = subprocess.Popen(
            ["ffmpeg", "-nostdin", "-loglevel", "error", "-f", "x11grab", "-framerate", "15",
             "-video_size", f"{desktop.x.width}x{desktop.x.height}", "-i", display,
             "-vf", f"scale={desktop.x.capture_width}:{desktop.x.capture_height},"
                    f"pad={WIDTH}:{HEIGHT}:{desktop.x.left}:{desktop.x.top}",
             "-threads", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"],
            env=environment, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        stack.callback(stop, ffmpeg)
        threading.Thread(target=desktop.capture, args=(ffmpeg.stdout,), daemon=True).start()
        browser = subprocess.Popen(
            [chrome, "--headless", "--no-first-run", "--disable-backgrounding-occluded-windows",
             "--disable-background-timer-throttling", "--disable-extensions",
             f"--user-data-dir={profile}", "http://" + server.authority + "/"],
            env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        stack.callback(stop, browser)
        # Emit only the public digest after both child processes start and X produces a frame.
        deadline = time.monotonic() + 10
        while not desktop.frame:
            if ffmpeg.poll() is not None or browser.poll() is not None or time.monotonic() >= deadline:
                raise RuntimeError("desktop capture failed to start")
            server.handle_request()
        with os.fdopen(ready, "w") as pipe:
            pipe.write(desktop.digest + "\n")
        while ffmpeg.poll() is None and browser.poll() is None and not desktop.retired.is_set():
            server.handle_request()
            desktop.idle()
            if time.monotonic() - desktop.last_exchange > 45:
                break


def start(origin, display, chrome, ca):
    read_fd, write_fd = os.pipe()
    command = [sys.executable, __file__, origin, "--display", display, "--chrome", chrome,
               "--ready", str(write_fd)]
    if ca:
        command += ["--ca", ca]
    child = subprocess.Popen(
        command,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        env=capture_environment(display), start_new_session=True, pass_fds=(write_fd,),
    )
    os.close(write_fd)
    with os.fdopen(read_fd) as pipe:
        digest = pipe.readline(66).strip()
    if not re.fullmatch("[0-9a-f]{64}", digest):
        stop(child)
        raise RuntimeError("desktop helper failed to start")
    print(digest, flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("origin")
    parser.add_argument("--display", default=":0")
    parser.add_argument("--chrome", default=shutil.which("google-chrome-stable"))
    parser.add_argument("--ready", type=int)
    parser.add_argument("--ca")
    args = parser.parse_args()
    origin = urllib.parse.urlsplit(args.origin)
    if (origin.scheme != "https" or not origin.hostname
            or origin.username is not None or origin.path or origin.query or origin.fragment
            or not args.chrome or not re.fullmatch(r":\d+(?:\.\d+)?", args.display)):
        parser.error("a bare HTTPS harbour origin, X display, and sandboxed Chrome are required")
    if args.ready is None:
        start(args.origin, args.display, args.chrome, args.ca)
    else:
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        run(args.origin, args.display, args.chrome, args.ready, args.ca)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError):
        sys.exit("Fleet desktop helper failed")
