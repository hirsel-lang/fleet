"""The C-library side of the transcript law: libX11, libXdamage, libXfixes and libXtst
run the fixed script against a display and report what they decoded."""
import ctypes as c
import json
import sys

from script import KEY, MOTION, BUTTON, READ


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


class DamageEvent(c.Structure):
    _fields_ = [
        ("type", c.c_int), ("serial", c.c_ulong), ("send_event", c.c_int), ("display", c.c_void_p),
        ("drawable", c.c_ulong), ("damage", c.c_ulong), ("level", c.c_int), ("more", c.c_int),
        ("timestamp", c.c_ulong), ("area", Rectangle), ("geometry", Rectangle),
    ]


class XEvent(c.Union):
    _fields_ = [("type", c.c_int), ("damage", DamageEvent), ("pad", c.c_long * 24)]


def fn(lib, name, result, *arguments):
    call = getattr(lib, name)
    call.restype = result
    call.argtypes = arguments
    return call


def main():
    display_name = sys.argv[1]
    x = c.CDLL("libX11.so.6")
    damage = c.CDLL("libXdamage.so.1")
    fixes = c.CDLL("libXfixes.so.3")
    test = c.CDLL("libXtst.so.6")
    p, xid, i = c.c_void_p, c.c_ulong, c.c_int
    ip, xp = c.POINTER(i), c.POINTER(xid)
    d = fn(x, "XOpenDisplay", p, c.c_char_p)(display_name.encode())
    if not d:
        raise SystemExit("XOpenDisplay failed")
    out = {}
    root = fn(x, "XDefaultRootWindow", xid, p)(d)
    out["root"] = root
    out["size"] = [fn(x, "XDisplayWidth", i, p, i)(d, 0), fn(x, "XDisplayHeight", i, p, i)(d, 0)]
    out["depth"] = fn(x, "XDefaultDepth", i, p, i)(d, 0)
    lo, hi = i(), i()
    fn(x, "XDisplayKeycodes", i, p, ip, ip)(d, c.byref(lo), c.byref(hi))
    out["keycodes"] = [lo.value, hi.value]

    # 1. Extensions, in the order the Hirsel client asks for them.
    ev, er = i(), i()
    major, minor = i(), i()
    assert fn(damage, "XDamageQueryExtension", i, p, ip, ip)(d, c.byref(ev), c.byref(er))
    fn(damage, "XDamageQueryVersion", i, p, ip, ip)(d, c.byref(major), c.byref(minor))
    out["damage"] = {"event": ev.value, "error": er.value, "version": [major.value, minor.value]}
    assert fn(fixes, "XFixesQueryExtension", i, p, ip, ip)(d, c.byref(ev), c.byref(er))
    fn(fixes, "XFixesQueryVersion", i, p, ip, ip)(d, c.byref(major), c.byref(minor))
    out["fixes"] = {"event": ev.value, "error": er.value, "version": [major.value, minor.value]}
    ev2, er2 = i(), i()
    assert fn(test, "XTestQueryExtension", i, p, ip, ip, ip, ip)(
        d, c.byref(ev2), c.byref(er2), c.byref(major), c.byref(minor))
    out["xtest"] = {"version": [major.value, minor.value]}

    # 2. Geometry, damage, cursor events, a region.
    r, gx, gy, gw, gh, gb, gd = xid(), i(), i(), c.c_uint(), c.c_uint(), c.c_uint(), c.c_uint()
    u = c.POINTER(c.c_uint)
    fn(x, "XGetGeometry", i, p, xid, xp, ip, ip, u, u, u, u)(
        d, root, c.byref(r), c.byref(gx), c.byref(gy), c.byref(gw), c.byref(gh), c.byref(gb),
        c.byref(gd))
    out["geometry"] = [gw.value, gh.value, gd.value]
    fn(x, "XSelectInput", i, p, xid, c.c_long)(d, root, 1 << 17)
    handle = fn(damage, "XDamageCreate", xid, p, xid, i)(d, root, 3)
    fn(fixes, "XFixesSelectCursorInput", None, p, xid, c.c_ulong)(d, root, 1)
    region = fn(fixes, "XFixesCreateRegion", xid, p, p, i)(d, None, 0)
    event = XEvent()
    next_event = fn(x, "XNextEvent", i, p, c.POINTER(XEvent))
    subtract = fn(damage, "XDamageSubtract", None, p, xid, xid, xid)
    fetch = fn(fixes, "XFixesFetchRegion", c.POINTER(Rectangle), p, xid, ip)

    def damaged(key):
        while True:
            next_event(d, c.byref(event))
            if event.type == out["damage"]["event"]:
                a = event.damage.area
                out[key + "_event"] = {"level": event.damage.level,
                                       "area": [a.x, a.y, a.width, a.height]}
                break
        subtract(d, handle, 0, region)
        count = i()
        rects = fetch(d, region, c.byref(count))
        out[key] = [[rects[k].x, rects[k].y, rects[k].width, rects[k].height]
                    for k in range(count.value)]
        fn(x, "XFree", i, p)(rects)

    # 3. The server damages the whole root when the damage object is made; take that, then
    # another client draws.
    damaged("initial")
    print("ready", flush=True)
    damaged("drawn")

    # 4. Pixels of the read rectangle, as RGBA.
    rx, ry, rw, rh = READ
    image = fn(x, "XGetImage", c.POINTER(XImage), p, xid, i, i, c.c_uint, c.c_uint, c.c_ulong, i)(
        d, root, rx, ry, rw, rh, c.c_ulong(0xffffffff), 2)
    im = image.contents
    raw = c.string_at(im.data, im.bytes_per_line * rh)
    step = im.bits_per_pixel // 8
    assert step in (3, 4), "the oracle reads 24- and 32-bit pixels"
    order = "big" if im.byte_order else "little"

    def channel(pixel, mask):
        # A channel of 8 bits or more keeps its top 8 bits; a narrower one is scaled so that
        # its maximum is 255.
        shift = (mask & -mask).bit_length() - 1
        top = mask >> shift
        bits = top.bit_length()
        value = pixel >> shift & top
        return value >> (bits - 8) if bits >= 8 else value * 255 // top

    rgba = bytearray()
    for row in range(rh):
        for col in range(rw):
            at = row * im.bytes_per_line + col * step
            px = int.from_bytes(raw[at:at + step], order)
            rgba += bytes((channel(px, im.red_mask), channel(px, im.green_mask),
                           channel(px, im.blue_mask), 255))
    out["image"] = rgba.hex()

    # 5. Cursor image.
    cur = fn(fixes, "XFixesGetCursorImage", c.POINTER(CursorImage), p)(d).contents
    out["cursor"] = {"x": cur.x, "y": cur.y, "size": [cur.width, cur.height],
                     "hot": [cur.xhot, cur.yhot], "serial": cur.serial,
                     "argb": [cur.pixels[k] & 0xffffffff for k in range(cur.width * cur.height)]}

    # 6. Input through XTEST, then where the pointer is.
    fake_motion = fn(test, "XTestFakeMotionEvent", i, p, i, i, i, c.c_ulong)
    fake_key = fn(test, "XTestFakeKeyEvent", i, p, c.c_uint, i, c.c_ulong)
    fake_button = fn(test, "XTestFakeButtonEvent", i, p, c.c_uint, i, c.c_ulong)
    fake_motion(d, 0, MOTION[0], MOTION[1], 0)
    fake_key(d, KEY + 8, 1, 0)
    fake_key(d, KEY + 8, 0, 0)
    fake_button(d, BUTTON, 1, 0)
    fake_button(d, BUTTON, 0, 0)
    rr, child = xid(), xid()
    px, py, wx, wy, mask = i(), i(), i(), i(), c.c_uint()
    fn(x, "XQueryPointer", i, p, xid, xp, xp, ip, ip, ip, ip, u)(
        d, root, c.byref(rr), c.byref(child), c.byref(px), c.byref(py), c.byref(wx), c.byref(wy),
        c.byref(mask))
    out["pointer"] = [px.value, py.value]

    fn(damage, "XDamageDestroy", None, p, xid)(d, handle)
    fn(fixes, "XFixesDestroyRegion", None, p, xid)(d, region)
    fn(x, "XSync", i, p, i)(d, 0)
    fn(x, "XCloseDisplay", i, p)(d)
    print(json.dumps(out))


if __name__ == "__main__":
    main()
