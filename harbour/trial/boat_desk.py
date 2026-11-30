"""A full-screen X window for the guest media suites.

Key presses paint it blue, pointer presses yellow and the harness can repaint
it through a FIFO. Key auto-repeat is off, so a held key is one press. Every key and button transition it receives is appended to
the event log, so the suite can count releases and late operations.
"""
import ctypes as c
import os
import select
import sys

KEY_PRESS, KEY_RELEASE, BUTTON_PRESS, BUTTON_RELEASE, MOTION = 2, 3, 4, 5, 6
MASKS = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3) | (1 << 6) | (1 << 17)
COLORS = {"green": 0x00C040, "blue": 0x2040FF, "yellow": 0xFFD000, "red": 0xE02020,
          "white": 0xFFFFFF}


def main():
    display_name, log_path, fifo_path = sys.argv[1:4]
    x = c.CDLL("libX11.so.6")
    ptr, xid = c.c_void_p, c.c_ulong
    x.XOpenDisplay.restype = ptr
    x.XOpenDisplay.argtypes = [c.c_char_p]
    x.XDefaultRootWindow.restype = xid
    x.XDefaultRootWindow.argtypes = [ptr]
    x.XDisplayWidth.argtypes = x.XDisplayHeight.argtypes = [ptr, c.c_int]
    x.XCreateSimpleWindow.restype = xid
    x.XCreateSimpleWindow.argtypes = [ptr, xid, c.c_int, c.c_int, c.c_uint, c.c_uint, c.c_uint,
                                      c.c_ulong, c.c_ulong]
    x.XSelectInput.argtypes = [ptr, xid, c.c_long]
    x.XMapRaised.argtypes = x.XClearWindow.argtypes = [ptr, xid]
    x.XSetWindowBackground.argtypes = [ptr, xid, c.c_ulong]
    x.XPending.argtypes = x.XFlush.argtypes = x.XConnectionNumber.argtypes = [ptr]
    x.XNextEvent.argtypes = [ptr, c.c_void_p]
    x.XSetInputFocus.argtypes = [ptr, xid, c.c_int, c.c_ulong]
    x.XAutoRepeatOff.argtypes = [ptr]
    d = x.XOpenDisplay(display_name.encode())
    if not d:
        sys.exit("display unavailable")
    width, height = x.XDisplayWidth(d, 0), x.XDisplayHeight(d, 0)
    window = x.XCreateSimpleWindow(d, x.XDefaultRootWindow(d), 0, 0, width, height, 0, 0,
                                   COLORS["green"])
    x.XSelectInput(d, window, MASKS)
    # A held key must log one press, and must not repaint over a pointer press.
    x.XAutoRepeatOff(d)
    x.XMapRaised(d, window)
    x.XFlush(d)
    event = (c.c_char * 192)()
    fifo = os.open(fifo_path, os.O_RDONLY | os.O_NONBLOCK)
    pending = b""

    def paint(name):
        x.XSetWindowBackground(d, window, COLORS[name])
        x.XClearWindow(d, window)
        x.XFlush(d)

    with open(log_path, "a", buffering=1) as log:
        log.write(f"ready {width}x{height}\n")
        mapped = False
        while True:
            select.select([x.XConnectionNumber(d), fifo], [], [], 0.25)
            try:
                block = os.read(fifo, 256)
            except BlockingIOError:
                block = b""
            if block:
                pending += block
                *names, pending = pending.split(b"\n")
                for name in names:
                    paint(name.decode())
                    log.write(f"paint {name.decode()}\n")
            while x.XPending(d):
                x.XNextEvent(d, event)
                kind = c.c_int.from_buffer(event, 0).value
                detail = c.c_uint.from_buffer(event, 84).value
                if kind == 19 and not mapped:  # MapNotify: take the keyboard focus.
                    mapped = True
                    x.XSetInputFocus(d, window, 1, 0)
                    x.XFlush(d)
                elif kind in (KEY_PRESS, KEY_RELEASE):
                    log.write(f"key {detail} {'down' if kind == KEY_PRESS else 'up'}\n")
                    if kind == KEY_PRESS:
                        paint("blue")
                elif kind in (BUTTON_PRESS, BUTTON_RELEASE):
                    log.write(f"button {detail} {'down' if kind == BUTTON_PRESS else 'up'}\n")
                    if kind == BUTTON_PRESS:
                        paint("yellow")
                elif kind == MOTION:
                    log.write("motion\n")


if __name__ == "__main__":
    main()
