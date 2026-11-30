#!/usr/bin/env python3
"""Publish one X desktop with a loopback Chromium renderer and Fleet signaling."""
import argparse
from contextlib import ExitStack
import ctypes as c
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import ssl
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


# Chrome encodes all three simulcast layers only from a source of at least 960x540;
# below that the top layer stays active with no frames.
WIDTH, HEIGHT = 960, 540
PAGE = (f'<!doctype html><meta charset="utf-8"><canvas width="{WIDTH}" height="{HEIGHT}"></canvas>'
        '<script type="module" src="/guest/publisher.js"></script>').encode()
SCRIPTS = {"/guest/publisher.js", "/net/media.js"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


class Rectangle(c.Structure):
    _fields_ = [("x", c.c_short), ("y", c.c_short), ("width", c.c_ushort), ("height", c.c_ushort)]


class XImage(c.Structure):
    _fields_ = [
        ("width", c.c_int), ("height", c.c_int), ("xoffset", c.c_int), ("format", c.c_int),
        ("data", c.c_void_p), ("byte_order", c.c_int), ("bitmap_unit", c.c_int),
        ("bitmap_bit_order", c.c_int), ("bitmap_pad", c.c_int), ("depth", c.c_int),
        ("bytes_per_line", c.c_int), ("bits_per_pixel", c.c_int),
        ("red_mask", c.c_ulong), ("green_mask", c.c_ulong), ("blue_mask", c.c_ulong),
    ]


class CursorImage(c.Structure):
    _fields_ = [
        ("x", c.c_short), ("y", c.c_short), ("width", c.c_ushort), ("height", c.c_ushort),
        ("xhot", c.c_ushort), ("yhot", c.c_ushort), ("serial", c.c_ulong),
        ("pixels", c.POINTER(c.c_ulong)),
    ]


class Cookie(c.Structure):
    _fields_ = [
        ("type", c.c_int), ("serial", c.c_ulong), ("send_event", c.c_int),
        ("display", c.c_void_p), ("extension", c.c_int), ("evtype", c.c_int),
        ("cookie", c.c_uint), ("data", c.c_void_p),
    ]


class XEvent(c.Union):
    _fields_ = [("type", c.c_int), ("cookie", Cookie), ("padding", c.c_long * 24)]


class EventMask(c.Structure):
    _fields_ = [("device", c.c_int), ("length", c.c_int), ("mask", c.POINTER(c.c_ubyte))]


def binding(lib, name, result, *arguments):
    call = getattr(lib, name)
    call.restype = result
    call.argtypes = arguments
    return call


def x_libraries():
    x = c.CDLL("libX11.so.6")
    # The input and capture connections are used by separate service threads.
    if not x.XInitThreads():
        raise RuntimeError("Xlib thread support unavailable")
    return x


class XCapture:
    def __init__(self, x, name):
        self.x = x
        pointer, xid, integer = c.c_void_p, c.c_ulong, c.c_int
        int_out, id_out = c.POINTER(integer), c.POINTER(xid)
        self.damage = c.CDLL("libXdamage.so.1")
        self.fixes = c.CDLL("libXfixes.so.3")
        xi = c.CDLL("libXi.so.6")
        self.connection = binding(x, "XOpenDisplay", pointer, c.c_char_p)(name.encode())
        if not self.connection:
            raise RuntimeError("X capture display unavailable")
        d = self.connection
        self.root = binding(x, "XDefaultRootWindow", xid, pointer)(d)
        self.fd = binding(x, "XConnectionNumber", integer, pointer)(d)
        self.pending = binding(x, "XPending", integer, pointer)
        self.next_event = binding(x, "XNextEvent", integer, pointer, c.POINTER(XEvent))
        self.geometry = binding(x, "XGetGeometry", integer, pointer, xid, id_out, int_out, int_out,
                                int_out, int_out, int_out, int_out)
        self.image = binding(x, "XGetImage", c.POINTER(XImage), pointer, xid, integer, integer,
                             c.c_uint, c.c_uint, xid, integer)
        self.destroy_image = binding(x, "XDestroyImage", integer, c.POINTER(XImage))
        self.free = binding(x, "XFree", integer, pointer)
        self.damage_event, self.cursor_event, self.input_opcode = integer(), integer(), integer()
        error = integer()
        if not binding(self.damage, "XDamageQueryExtension", integer, pointer, int_out, int_out)(
                d, c.byref(self.damage_event), c.byref(error)):
            self.close()
            raise RuntimeError("XDamage unavailable")
        if not binding(self.fixes, "XFixesQueryExtension", integer, pointer, int_out, int_out)(
                d, c.byref(self.cursor_event), c.byref(error)):
            self.close()
            raise RuntimeError("XFixes unavailable")
        event = integer()
        if not binding(x, "XQueryExtension", integer, pointer, c.c_char_p, int_out, int_out,
                       int_out)(d, b"XInputExtension", c.byref(self.input_opcode), c.byref(event),
                                c.byref(error)):
            self.close()
            raise RuntimeError("XInput2 unavailable")
        v_major, v_minor = integer(2), integer(0)
        if binding(xi, "XIQueryVersion", integer, pointer, int_out, int_out)(
                d, c.byref(v_major), c.byref(v_minor)) != 0:
            self.close()
            raise RuntimeError("XInput2 unavailable")
        # XI_RawMotion is event 17. It works even when a child owns the pointer grab.
        raw_motion = (c.c_ubyte * 3)(0, 0, 2)
        mask = EventMask(1, len(raw_motion), raw_motion)
        if binding(xi, "XISelectEvents", integer, pointer, xid, c.POINTER(EventMask), integer)(
                d, self.root, c.byref(mask), 1) != 0:
            self.close()
            raise RuntimeError("XInput2 pointer subscription failed")
        binding(x, "XSelectInput", integer, pointer, xid, c.c_long)(d, self.root, 1 << 17)
        binding(self.fixes, "XFixesSelectCursorInput", None, pointer, xid, xid)(d, self.root, 1)
        self.cursor = binding(self.fixes, "XFixesGetCursorImage", c.POINTER(CursorImage), pointer)
        self.pointer = binding(x, "XQueryPointer", integer, pointer, xid, id_out, id_out, int_out,
                               int_out, int_out, int_out, int_out)
        self.subtract = binding(self.damage, "XDamageSubtract", None, pointer, xid, xid, xid)
        self.region = binding(self.fixes, "XFixesCreateRegion", xid, pointer, pointer, integer)(
            d, None, 0)
        self.rectangles = binding(self.fixes, "XFixesFetchRegion", c.POINTER(Rectangle), pointer,
                                  xid, int_out)
        self.damage_id = binding(self.damage, "XDamageCreate", xid, pointer, xid, integer)(
            d, self.root, 3)  # XDamageReportNonEmpty
        self.serial = None
        self.position = None
        self.reads = 0
        self.bytes = 0
        self.next_frame = 0
        self.flush()

    def flush(self):
        self.x.XFlush(self.connection)

    def close(self):
        self.x.XCloseDisplay(self.connection)

    def size(self):
        root = c.c_ulong()
        x, y, width, height, border, depth = (c.c_int() for _ in range(6))
        if not self.geometry(self.connection, self.root, c.byref(root), c.byref(x), c.byref(y),
                             c.byref(width), c.byref(height), c.byref(border), c.byref(depth)):
            raise RuntimeError("X root geometry unavailable")
        return width.value, height.value

    def events(self):
        damage = geometry = shape = motion = False
        event = XEvent()
        while self.pending(self.connection):
            self.next_event(self.connection, c.byref(event))
            damage |= event.type == self.damage_event.value
            geometry |= event.type == 22  # ConfigureNotify on the root
            shape |= event.type == self.cursor_event.value + 1
            motion |= (event.type == 35 and event.cookie.extension == self.input_opcode.value
                       and event.cookie.evtype == 17)
        return damage, geometry, shape, motion

    def cursor_update(self, shape, motion):
        if shape:
            image = self.cursor(self.connection)
            if image:
                try:
                    i = image.contents
                    self.position = (i.x, i.y)
                    self.hotspot = (i.xhot, i.yhot)
                    self.serial = i.serial
                    rgba = bytearray(i.width * i.height * 4)
                    for index in range(i.width * i.height):
                        argb = i.pixels[index]
                        alpha = argb >> 24 & 255
                        if alpha:
                            offset = index * 4
                            rgba[offset:offset + 4] = bytes((
                                min(255, (argb >> 16 & 255) * 255 // alpha),
                                min(255, (argb >> 8 & 255) * 255 // alpha),
                                min(255, (argb & 255) * 255 // alpha), alpha))
                    return [i.x - i.xhot, i.y - i.yhot, i.width, i.height], rgba
                finally:
                    self.free(image)
        if motion and self.serial is not None:
            root, child = c.c_ulong(), c.c_ulong()
            x, y, wx, wy, mask = (c.c_int() for _ in range(5))
            if self.pointer(self.connection, self.root, c.byref(root), c.byref(child), c.byref(x),
                            c.byref(y), c.byref(wx), c.byref(wy), c.byref(mask)):
                position = (x.value, y.value)
                if position != self.position:
                    self.position = position
                    return [position[0] - self.hotspot[0], position[1] - self.hotspot[1]], b""
        return None, b""

    def read(self, region):
        x, y, width, height = region
        image = self.image(self.connection, self.root, x, y, width, height, c.c_ulong(-1), 2)
        if not image:
            raise RuntimeError("X screen read failed")
        try:
            i = image.contents
            if (i.bits_per_pixel, i.byte_order, i.red_mask, i.green_mask, i.blue_mask) != (
                    32, 0, 0xff0000, 0x00ff00, 0x0000ff):
                raise RuntimeError("X capture requires a 24-bit TrueColor display")
            if i.bytes_per_line != width * 4:
                raise RuntimeError("unexpected X image row stride")
            source = c.string_at(i.data, i.bytes_per_line * height)
            pixels = bytearray(source)
            pixels[0::4] = source[2::4]
            pixels[2::4] = source[0::4]
            pixels[3::4] = b"\xff" * (width * height)
            self.reads += 1
            self.bytes += len(source)
            return pixels
        finally:
            self.destroy_image(image)

    def update(self, full, enabled, wake):
        end = time.monotonic() + 25
        damage = geometry = shape = motion = full
        while enabled():
            changes = self.events()
            damage |= changes[0]
            geometry |= changes[1]
            shape |= changes[2]
            motion |= changes[3]
            now = time.monotonic()
            ready = damage or geometry or shape or motion
            if ready and now >= self.next_frame:
                break
            if now >= end:
                return b""
            wait = min(end, self.next_frame) - now if ready else end - now
            observed, _, _ = select.select([self.fd, wake], [], [], wait)
            if wake in observed:
                wake.recv(4096)
        else:
            return b""
        self.next_frame = time.monotonic() + 1 / 15
        size = self.size() if geometry else self.dimensions
        full |= geometry and size != getattr(self, "dimensions", None)
        self.dimensions = size
        regions = []
        if damage or full:
            self.subtract(self.connection, self.damage_id, 0, self.region)
            count = c.c_int()
            rects = self.rectangles(self.connection, self.region, c.byref(count))
            try:
                if full:
                    regions = [(0, 0, *size)]
                else:
                    for i in range(count.value):
                        r = rects[i]
                        left, top = max(0, r.x), max(0, r.y)
                        right, bottom = min(size[0], r.x + r.width), min(size[1], r.y + r.height)
                        if left < right and top < bottom:
                            regions.append((left, top, right - left, bottom - top))
            finally:
                if rects:
                    self.free(rects)
        cursor, pixels = self.cursor_update(shape or full, motion)
        if not (regions or cursor):
            return b""
        metadata = json.dumps([size, regions, cursor]).encode()
        return b"".join([struct.pack(">I", len(metadata)), metadata,
                         *(self.read(region) for region in regions), pixels])


class XDisplay:
    def __init__(self, x, name):
        self.x = x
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
        self.resize(self.x.XDisplayWidth(self.display, self.screen),
                    self.x.XDisplayHeight(self.display, self.screen))
        self.keys = set()
        self.buttons = set()

    def resize(self, width, height):
        self.width = width
        self.height = height
        self.capture_width = max(1, min(WIDTH, HEIGHT * self.width // self.height))
        self.capture_height = max(1, min(HEIGHT, WIDTH * self.height // self.width))
        self.left = (WIDTH - self.capture_width) // 2
        self.top = (HEIGHT - self.capture_height) // 2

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
        context = ssl.create_default_context()
        if ca:
            context.load_verify_locations(cafile=ca)
        self.http = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=context))
        xlib = x_libraries()
        self.x = XDisplay(xlib, display)
        self.capture = XCapture(xlib, display)
        self.lock = threading.Lock()
        self.capture_lock = threading.Lock()
        self.demand = 0
        self.demand_epoch = 0
        self.wake, self.notify = socket.socketpair()
        self.notify.setblocking(False)
        self.epoch = 0
        self.lost = False
        self.ticket = secrets.token_hex(32)
        self.digest = hashlib.sha256(self.ticket.encode()).hexdigest()
        self.previous_digest = None
        self.rotation = threading.Event()
        self.sequence = 0
        self.last_exchange = time.monotonic()
        self.active = False
        self.retired = threading.Event()
        self.input_until = 0

    def set_demand(self, mask):
        if bool(self.demand) != bool(mask):
            self.demand_epoch += 1
            try:
                self.notify.send(b"!")
            except BlockingIOError:
                pass
        self.demand = mask

    def update(self, full):
        generation = self.demand_epoch
        with self.capture_lock:
            def enabled():
                return self.demand and self.demand_epoch == generation and not self.retired.is_set()

            update = self.capture.update(full, enabled, self.wake)
            if update and enabled():
                with self.lock:
                    self.x.resize(*self.capture.dimensions)
                return update
            return b""

    def close(self):
        self.retired.set()
        with self.lock:
            self.set_demand(0)
        with self.capture_lock:
            self.capture.close()
            self.wake.close()
            self.notify.close()
        self.x.close()

    def rotate(self, expected):
        with self.lock:
            if expected == self.previous_digest:
                return
            if expected != self.digest:
                raise RuntimeError("desktop rotation digest mismatch")
            self.previous_digest = self.digest
            self.ticket = secrets.token_hex(32)
            self.digest = hashlib.sha256(self.ticket.encode()).hexdigest()
            self.active = False
            self.last_exchange = time.monotonic()
            self.input_until = 0
            self.epoch = self.sequence = 0
            self.lost = False
            self.x.release()
            self.set_demand(0)
            self.rotation.set()

    def apply_input(self, reply, now):
        epoch = int(reply["epoch"])
        if epoch < self.epoch or (self.lost and epoch == self.epoch):
            return
        if epoch > self.epoch:
            self.x.release()
            self.epoch = epoch
            self.sequence = 0
            self.lost = False
        for stroke in reply["events"]:
            sequence = int(stroke["sequence"])
            if sequence <= self.sequence:
                continue
            if sequence != self.sequence + 1:
                self.x.release()
                self.lost = True
                break
            event = stroke["event"]
            if event == "Release":
                self.x.release()
            elif "Key" in event:
                self.x.key(*event["Key"])
            elif "Pointer" in event:
                self.x.pointer(*event["Pointer"])
            self.sequence = sequence
        self.x.x.XFlush(self.x.display)
        self.input_until = now + 1.5

    def exchange(self, body):
        packet = json.loads(body)
        with self.lock:
            ticket = self.ticket
            packet["epoch"] = str(self.epoch)
            packet["ack"] = str(self.sequence)
            packet["lost"] = self.lost
        req = urllib.request.Request(self.origin + "/ocean/boat-guest", json.dumps(packet).encode(),
                                     {"Authorization": "Bearer " + ticket, "Origin": self.origin,
                                      "Content-Type": "application/json"})
        # A Pulse changes nothing until its ack is read, so a lost reply is resent once
        # with the same ack and the harbour redelivers the unacknowledged input.
        attempts = 2 if set(packet.get("action") or {}) == {"Pulse"} else 1
        for attempt in range(attempts):
            try:
                with self.http.open(req, timeout=5) as response:
                    reply = json.loads(response.read(65536))
                break
            except urllib.error.HTTPError as error:
                with self.lock:
                    if ticket == self.ticket and self.active and error.code in (404, 409):
                        self.retired.set()
                raise
            except OSError:
                if attempt + 1 == attempts:
                    raise
        with self.lock:
            if ticket != self.ticket or self.retired.is_set():
                raise RuntimeError("guest admission retired")
            now = time.monotonic()
            self.last_exchange = now
            self.active = True
            self.set_demand(reply["media"]["demand"])
            self.expire_input(now)
            self.apply_input(reply, now)
        return json.dumps(reply["media"]).encode()

    def expire_input(self, now):
        if self.input_until and now >= self.input_until:
            self.x.release()
            self.input_until = 0
            self.lost = True

    def idle(self):
        with self.lock:
            self.expire_input(time.monotonic())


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
        if self.path in ("/damage", "/damage?full=1"):
            try:
                frame = self.server.desktop.update(self.path.endswith("=1"))
            except (OSError, RuntimeError):
                self.server.desktop.retired.set()
                return self.respond(502)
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


def helper_digest():
    with open(__file__, "rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def listen_path(display):
    path = Path("/tmp") / f"fleet-desktop-{os.getuid()}"
    path.mkdir(0o700, exist_ok=True)
    identity = path.lstat()
    if not stat.S_ISDIR(identity.st_mode) or identity.st_uid != os.getuid() or identity.st_mode & 0o077:
        raise RuntimeError("unsafe helper runtime directory")
    return path / (display.split(".")[0].lstrip(":") + ".sock")


def resolve_display(explicit):
    display = explicit or os.environ.get("DISPLAY")
    if display:
        if not re.fullmatch(r":\d+(?:\.\d+)?", display):
            raise RuntimeError("a local X display is required")
        return display
    x = x_libraries()
    open_display = binding(x, "XOpenDisplay", c.c_void_p, c.c_char_p)
    close_display = binding(x, "XCloseDisplay", c.c_int, c.c_void_p)
    reachable = []
    for entry in Path("/tmp/.X11-unix").glob("X*"):
        if not re.fullmatch(r"X\d+", entry.name):
            continue
        name = ":" + entry.name[1:]
        connection = open_display(name.encode())
        if connection:
            close_display(connection)
            reachable.append(name)
    if len(reachable) != 1:
        raise RuntimeError("expected one accessible X desktop")
    return reachable[0]


def control_request(listener, desktop, artifact):
    peer, _ = listener.accept()
    with peer:
        peer.settimeout(1)
        with peer.makefile("rwb") as pipe:
            try:
                request = json.loads(pipe.readline(512))
                if request["origin"] != desktop.origin or request["helper"] != artifact:
                    return
                if request["rotate"] is not None:
                    desktop.rotate(request["rotate"])
                pipe.write(readiness(desktop, artifact) + b"\n")
                pipe.flush()
            except (OSError, KeyError, ValueError, RuntimeError):
                pass


def readiness(desktop, artifact):
    return json.dumps({"helper": artifact, "ticket": desktop.digest}).encode()


def launch_browser(origin, display, chrome, ca, ready, control, lease):
    with ExitStack() as stack:
        stack.callback(os.close, lease)
        listener = stack.enter_context(socket.socket(fileno=control))
        desktop = Desktop(origin, display, ca)
        stack.callback(desktop.close)
        server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Loopback))
        server.desktop = desktop
        server.authority = f"127.0.0.1:{server.server_port}"
        environment = capture_environment(display)
        artifact = helper_digest()
        while not desktop.retired.is_set():
            desktop.rotation.clear()
            with tempfile.TemporaryDirectory(prefix="fleet-chrome-") as profile:
                browser = subprocess.Popen(
                    [chrome, "--headless", "--no-first-run", "--disable-backgrounding-occluded-windows",
                     "--disable-background-timer-throttling", "--disable-extensions",
                     f"--user-data-dir={profile}", "http://" + server.authority + "/"],
                    env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
                try:
                    if ready is not None:
                        with os.fdopen(ready, "wb") as pipe:
                            pipe.write(readiness(desktop, artifact) + b"\n")
                        ready = None
                    while browser.poll() is None and not desktop.retired.is_set():
                        active, _, _ = select.select([listener, server], [], [], 0.1)
                        if listener in active:
                            control_request(listener, desktop, artifact)
                        if desktop.rotation.is_set():
                            break
                        if server in active:
                            server.handle_request()
                        desktop.idle()
                        if time.monotonic() - desktop.last_exchange > 45:
                            desktop.retired.set()
                finally:
                    stop(browser)
            if not desktop.rotation.is_set():
                break


def existing(path, origin, artifact, rotate):
    with socket.socket(socket.AF_UNIX) as remote:
        remote.settimeout(12)
        remote.connect(str(path))
        with remote.makefile("rwb") as pipe:
            pipe.write(json.dumps({"origin": origin, "helper": artifact, "rotate": rotate}).encode() + b"\n")
            pipe.flush()
            return pipe.readline(512)


def print_readiness(reply, artifact):
    data = json.loads(reply)
    if data["helper"] != artifact or not re.fullmatch("[0-9a-f]{64}", data["ticket"]):
        raise RuntimeError("invalid desktop readiness")
    print(json.dumps({"helper": artifact, "ticket": data["ticket"]}), flush=True)


def start(origin, display, chrome, ca, rotate):
    artifact = helper_digest()
    path = listen_path(display)
    lease = os.open(path.with_suffix(".lock"), os.O_CREAT | os.O_RDONLY | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print_readiness(existing(path, origin, artifact, rotate), artifact)
            return
        if rotate is not None:
            raise RuntimeError("no running helper to rotate")
        path.unlink(missing_ok=True)
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(path))
            listener.listen(4)
            read_fd, write_fd = os.pipe()
            command = [sys.executable, str(Path(__file__).resolve()), origin, "--display", display,
                       "--chrome", chrome, "--ready", str(write_fd), "--control", str(listener.fileno()),
                       "--lease", str(lease)]
            if ca:
                command += ["--ca", ca]
            try:
                child = subprocess.Popen(
                    command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    env=capture_environment(display), start_new_session=True,
                    pass_fds=(write_fd, listener.fileno(), lease),
                )
            except OSError:
                os.close(read_fd)
                raise
            finally:
                os.close(write_fd)
            try:
                with os.fdopen(read_fd, "rb") as pipe:
                    if not select.select([pipe], [], [], 12)[0]:
                        raise RuntimeError("desktop helper startup timed out")
                    print_readiness(pipe.readline(512), artifact)
            except (OSError, ValueError, RuntimeError):
                stop(child)
                raise
    finally:
        os.close(lease)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("origin")
    parser.add_argument("--display")
    parser.add_argument("--chrome", default=shutil.which("google-chrome-stable"))
    parser.add_argument("--ready", type=int)
    parser.add_argument("--control", type=int)
    parser.add_argument("--lease", type=int)
    parser.add_argument("--ca")
    parser.add_argument("--rotate")
    args = parser.parse_args()
    origin = urllib.parse.urlsplit(args.origin)
    if (origin.scheme != "https" or not origin.hostname
            or origin.username is not None or origin.path or origin.query or origin.fragment
            or not args.chrome or args.rotate and not re.fullmatch("[0-9a-f]{64}", args.rotate)):
        parser.error("a bare HTTPS harbour origin, local X display and sandboxed Chrome are required")
    display = resolve_display(args.display)
    if args.ready is None:
        start(args.origin, display, args.chrome, args.ca, args.rotate)
    elif args.control is not None and args.lease is not None:
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        launch_browser(args.origin, display, args.chrome, args.ca, args.ready, args.control, args.lease)
    else:
        parser.error("missing inherited helper descriptors")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError):
        sys.exit("Fleet desktop helper unavailable (X11, XDamage, XFixes, XInput2, XTest, or sandboxed Chrome)")
