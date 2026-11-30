"""Reference tile painter, written from GUEST-SPEC §1 alone (§9 "Format").

Replays the streams in guest/tiles/fixtures with zlib for `Deflate` and Pillow (libjpeg)
for `Jpeg`, and checks each case:

- every message is a well-formed `Tiles` (0x01) or `Cursor` (0x02) message of at most
  16,384 bytes (§1.2, §1.4, §1.7);
- every `Jpeg` record is a baseline 4:2:0 JFIF image of exactly `w × h` (§1.2);
- at every `LAST`, the painted image shows one source frame, in order: `Deflate` tiles
  exactly, `Jpeg` tiles within the tolerance below (§1.5, §4.3);
- after the stream, it shows the last source frame the same way (§9 quiescent equality).

Tolerance. A `Jpeg` record's squared error against its source rectangle may be at most
1.5 times that of Pillow's own baseline 4:2:0 encode of the same rectangle at the
same quality (§4.5: 40 for `Full` and `Half`, 60 for `Quarter`), plus 2 per sample. It
is measured over the tiles the record still paints. A wrong rectangle, tier image or
scale costs orders of magnitude more; an encoder as good as libjpeg costs nothing.

With --write, each case's `tierT-final.rgba` is written from this painter. Without it,
the file must equal what this painter paints.
"""
import argparse
import io
import json
import struct
import sys
import zlib
from pathlib import Path

import numpy as np
from PIL import Image, JpegImagePlugin

MSG_MAX = 16384
QUALITY = (40, 40, 60)
RATIO, SLACK = 1.5, 2.0


class Broken(Exception):
    pass


def tier_image(src, rw, rh, s):
    """§1.1: each tier pixel is the rounded mean of its clipped s × s block; alpha 255."""
    w, h = -(-rw // s), -(-rh // s)
    rgb = src.reshape(rh, rw, 4)[:, :, :3].astype(np.int64)
    pad = np.zeros((h * s, w * s, 3), np.int64)
    pad[:rh, :rw] = rgb
    sums = pad.reshape(h, s, w, s, 3).sum(axis=(1, 3))
    ones = np.zeros((h * s, w * s), np.int64)
    ones[:rh, :rw] = 1
    n = ones.reshape(h, s, w, s).sum(axis=(1, 3))[:, :, None]
    out = np.full((h, w, 4), 255, np.uint8)
    out[:, :, :3] = (sums + n // 2) // n
    return out


def decode_jpeg(body, w, h):
    try:
        im = Image.open(io.BytesIO(body))
        im.load()
    except Exception as e:
        raise Broken(f"JPEG does not decode: {e}")
    if im.format != "JPEG" or im.size != (w, h) or im.mode != "RGB":
        raise Broken(f"JPEG is {im.format} {im.mode} {im.size}, record is {w} x {h}")
    if JpegImagePlugin.get_sampling(im) != 2 or im.info.get("progressive"):
        raise Broken("JPEG is not baseline 4:2:0")
    return np.asarray(im, np.uint8)


def reference_jpeg(src, quality):
    """Pillow's own baseline 4:2:0 encode and decode of `src` (h × w × 3)."""
    buf = io.BytesIO()
    Image.fromarray(np.ascontiguousarray(src)).save(buf, "JPEG", quality=quality, subsampling=2)
    return np.asarray(Image.open(io.BytesIO(buf.getvalue())).convert("RGB"), np.uint8)


class Painter:
    def __init__(self, t):
        self.t, self.tw, self.th = t, 64 >> t, 60 >> t
        self.w = self.h = 0
        self.img = None
        self.owner = None  # per tile: None, "deflate" or the index of a JPEG record
        self.records = []  # JPEG records: (x, y, w, h, decoded RGB)
        self.jpeg = 0

    def apply(self, msg):
        if len(msg) > MSG_MAX:
            raise Broken(f"message of {len(msg)} bytes")
        if msg[0] == 0x02:
            return False
        if msg[0] != 0x01 or len(msg) < 16:
            raise Broken(f"message kind {msg[0]}")
        flags, _index, _frame, w, h, count, pad = struct.unpack_from("<BHIHHHH", msg, 1)
        if flags & ~1 or pad or msg[0] != 0x01 or count == 0:
            raise Broken("reserved bits or no records")
        if (w, h) != (self.w, self.h):
            self.w, self.h = w, h
            self.img = np.zeros((h, w, 4), np.uint8)
            self.cols, self.rows = -(-w // self.tw), -(-h // self.th)
            self.owner = [None] * (self.cols * self.rows)
            self.records = []
        at = 16
        for _ in range(count):
            x, y, rw, rh, codec, zero, n = struct.unpack_from("<HHHHBBH", msg, at)
            body = msg[at + 12:at + 12 + n]
            at += 12 + n
            if zero or codec > 1 or not rw or not rh or x + rw > w or y + rh > h or len(body) != n:
                raise Broken("record header")
            if codec == 0:
                d = zlib.decompressobj(-15)
                raw = d.decompress(body, rw * rh * 4 + 1)
                if len(raw) != rw * rh * 4 or not d.eof or d.unconsumed_tail or d.unused_data:
                    raise Broken("deflate size")
                self.img[y:y + rh, x:x + rw] = np.frombuffer(raw, np.uint8).reshape(rh, rw, 4)
                owner = "deflate"
            else:
                rgb = decode_jpeg(body, rw, rh)
                self.img[y:y + rh, x:x + rw, :3] = rgb
                self.img[y:y + rh, x:x + rw, 3] = 255
                self.records.append((x, y, rw, rh, rgb))
                self.jpeg += 1
                owner = len(self.records) - 1
            for row in range(y // self.th, (y + rh - 1) // self.th + 1):
                for col in range(x // self.tw, (x + rw - 1) // self.tw + 1):
                    self.owner[row * self.cols + col] = owner
        if at != len(msg):
            raise Broken("trailing bytes")
        return bool(flags & 1)

    def tile(self, i):
        x, y = i % self.cols * self.tw, i // self.cols * self.th
        return slice(y, min(y + self.th, self.h)), slice(x, min(x + self.tw, self.w))

    def shows(self, want):
        """Deflate tiles exact; each JPEG record's live tiles within tolerance; no holes."""
        if want.shape != self.img.shape:
            return False, None
        worst = 0.0
        live = {}
        for i, o in enumerate(self.owner):
            if o is None:
                return False, None
            if o == "deflate":
                ys, xs = self.tile(i)
                if not np.array_equal(self.img[ys, xs], want[ys, xs]):
                    return False, None
            else:
                live.setdefault(o, []).append(i)
        for o, tiles in live.items():
            x, y, rw, rh, rgb = self.records[o]
            ref = reference_jpeg(want[y:y + rh, x:x + rw, :3], QUALITY[self.t])
            ours = mine = 0.0
            for i in tiles:
                ys, xs = self.tile(i)
                ys, xs = slice(ys.start - y, ys.stop - y), slice(xs.start - x, xs.stop - x)
                src = want[y:y + rh, x:x + rw, :3][ys, xs].astype(np.int64)
                ours += ((rgb[ys, xs] - src) ** 2).sum()
                mine += ((ref[ys, xs] - src) ** 2).sum() + SLACK * src.size
            if ours > RATIO * mine:
                return False, None
            worst = max(worst, ours / mine if mine else 0.0)
        return True, worst


def check_case(case, write):
    meta = json.loads((case / "case.json").read_text())
    rw, rh = meta["rw"], meta["rh"]
    sources = [np.frombuffer((case / f"source-{k}.rgba").read_bytes(), np.uint8)
               for k in range(meta["frames"])]
    report = []
    for tier in meta["tiers"]:
        t, s = tier["t"], tier["s"]
        wants = [tier_image(src, rw, rh, s) for src in sources]
        if wants[0].shape[:2] != (tier["h"], tier["w"]):
            raise Broken(f"tier {t}: case.json size disagrees with §1.1")
        p = Painter(t)
        data = (case / f"tier{t}.stream").read_bytes()
        at, k, messages, worst = 0, 0, 0, 0.0
        while at < len(data):
            (n,) = struct.unpack_from("<I", data, at)
            msg = data[at + 4:at + 4 + n]
            at += 4 + n
            messages += 1
            if p.apply(msg):
                # JPEG of noise is close to several sources; take the one it is closest to.
                fits = [(ratio, j) for j in range(k, len(wants)) for ok, ratio in [p.shows(wants[j])] if ok]
                if not fits:
                    raise Broken(f"tier {t} message {messages}: the frame shows no source frame in order")
                ratio, k = min(fits)
                worst = max(worst, ratio)
        if messages != tier["messages"]:
            raise Broken(f"tier {t}: {messages} messages, case.json says {tier['messages']}")
        ok, ratio = p.shows(wants[-1])
        if not ok:
            raise Broken(f"tier {t}: the final image is not the last source frame")
        final = case / f"tier{t}-final.rgba"
        if write:
            final.write_bytes(p.img.tobytes())
        elif final.read_bytes() != p.img.tobytes():
            raise Broken(f"tier {t}: {final.name} differs from the reference painter")
        report.append(f"t{t} jpeg {p.jpeg} worst {max(worst, ratio):.3f}")
    return report


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("fixtures", type=Path)
    ap.add_argument("--write", action="store_true")
    args = ap.parse_args()
    failed = False
    for case in sorted(p for p in args.fixtures.iterdir() if (p / "case.json").is_file()):
        try:
            print(case.name, "ok:", ", ".join(check_case(case, args.write)))
        except Broken as e:
            failed = True
            print(case.name, "BROKEN:", e)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
