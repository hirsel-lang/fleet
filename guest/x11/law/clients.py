"""Independent X clients the laws use as witnesses: one draws, one receives input."""
import ctypes as c
import json
import sys


def fn(lib, name, result, *arguments):
    call = getattr(lib, name)
    call.restype = result
    call.argtypes = arguments
    return call


class KeyEvent(c.Structure):
    _fields_ = [
        ("type", c.c_int), ("serial", c.c_ulong), ("send_event", c.c_int), ("display", c.c_void_p),
        ("window", c.c_ulong), ("root", c.c_ulong), ("subwindow", c.c_ulong), ("time", c.c_ulong),
        ("x", c.c_int), ("y", c.c_int), ("x_root", c.c_int), ("y_root", c.c_int),
        ("state", c.c_uint), ("detail", c.c_uint), ("same_screen", c.c_int),
    ]


class XEvent(c.Union):
    _fields_ = [("type", c.c_int), ("key", KeyEvent), ("pad", c.c_long * 24)]


def open_display(name):
    x = c.CDLL("libX11.so.6")
    d = fn(x, "XOpenDisplay", c.c_void_p, c.c_char_p)(name.encode())
    if not d:
        raise SystemExit("XOpenDisplay failed")
    return x, d


def draw(name, rect, colour):
    """Fill one rectangle of the root window with a solid colour, then exit."""
    x, d = open_display(name)
    p, xid = c.c_void_p, c.c_ulong
    root = fn(x, "XDefaultRootWindow", xid, p)(d)
    gc = fn(x, "XCreateGC", p, p, xid, c.c_ulong, p)(d, root, 0, None)
    fn(x, "XSetForeground", c.c_int, p, p, c.c_ulong)(d, gc, colour)
    fn(x, "XFillRectangle", c.c_int, p, xid, p, c.c_int, c.c_int, c.c_uint, c.c_uint)(
        d, root, gc, *rect)
    fn(x, "XSync", c.c_int, p, c.c_int)(d, 0)
    fn(x, "XCloseDisplay", c.c_int, p)(d)


def receive(name, rect, count):
    """Map a focused window over `rect`, print `ready`, then print each key and button event
    it receives as one JSON line, until `count` events arrived."""
    x, d = open_display(name)
    p, xid, i = c.c_void_p, c.c_ulong, c.c_int
    root = fn(x, "XDefaultRootWindow", xid, p)(d)
    window = fn(x, "XCreateSimpleWindow", xid, p, xid, i, i, c.c_uint, c.c_uint, c.c_uint,
                c.c_ulong, c.c_ulong)(d, root, *rect, 0, 0, 0xFFFFFF)
    # KeyPress, KeyRelease, ButtonPress, ButtonRelease, Exposure.
    fn(x, "XSelectInput", i, p, xid, c.c_long)(d, window, 1 | 2 | 4 | 8 | (1 << 15))
    fn(x, "XMapWindow", i, p, xid)(d, window)
    event = XEvent()
    next_event = fn(x, "XNextEvent", i, p, c.POINTER(XEvent))
    while True:
        next_event(d, c.byref(event))
        if event.type == 12:  # Expose: the window is viewable and can take focus.
            break
    fn(x, "XSetInputFocus", i, p, xid, i, c.c_ulong)(d, window, 1, 0)
    fn(x, "XSync", i, p, i)(d, 0)
    print("ready", flush=True)
    names = {2: "KeyPress", 3: "KeyRelease", 4: "ButtonPress", 5: "ButtonRelease"}
    seen = 0
    while seen < count:
        next_event(d, c.byref(event))
        if event.type in names:
            k = event.key
            print(json.dumps([names[event.type], k.detail, k.x_root, k.y_root]), flush=True)
            seen += 1
    fn(x, "XCloseDisplay", i, p)(d)


if __name__ == "__main__":
    if sys.argv[1] == "draw":
        draw(sys.argv[2], json.loads(sys.argv[3]), int(sys.argv[4]))
    else:
        receive(sys.argv[2], json.loads(sys.argv[3]), int(sys.argv[4]))
