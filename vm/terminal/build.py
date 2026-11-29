#!/usr/bin/env python3
"""Build the aarch64 framebuffer terminal from its corresponding source."""
import argparse
import os
import re
import subprocess
import tarfile
import tempfile
from pathlib import Path

ZIG_VERSION = "0.15.2"


def make_font(linux, target):
    with tarfile.open(linux, "r|gz") as archive:
        for member in archive:
            if member.name.endswith("/lib/fonts/font_8x16.c"):
                source = archive.extractfile(member).read()
                break
        else:
            raise ValueError("The Linux source lacks lib/fonts/font_8x16.c")
    bitmap = re.findall(rb"^\s+(0x[0-9a-f]{2}), /\* [01]{8} \*/$", source, re.MULTILINE)
    if len(bitmap) != 256 * 16:
        raise ValueError("Expected 256 eight-by-sixteen glyphs in the Linux font")
    rows = (b"    {" + b", ".join(bitmap[i:i + 16]) + b"},\n"
            for i in range(0, len(bitmap), 16))
    # The upper half of the Linux VGA font uses IBM code page 437.
    codepoints = ", ".join(hex(ord(c)) for c in bytes(range(128, 256)).decode("cp437"))
    target.write_bytes(b"static const uint8_t font[256][16] = {\n" + b"".join(rows) + b"};\n" +
                       f"static const uint16_t cp437_upper[128] = {{{codepoints}}};\n".encode())


def build(vterm, linux, output):
    zig = os.environ.get("ZIG", "zig")
    if subprocess.check_output([zig, "version"], text=True).strip() != ZIG_VERSION:
        raise ValueError(f"The terminal build needs Zig {ZIG_VERSION}. Set ZIG to its executable.")
    source = Path(__file__).with_name("terminal.c")
    with tempfile.TemporaryDirectory() as work:
        work = Path(work)
        with tarfile.open(vterm, "r:gz") as archive:
            archive.extractall(work, filter="data")
        lib = work / "libvterm-0.3.3"
        make_font(linux, work / "font.h")
        cc = [zig, "cc", "-target", "aarch64-linux-musl", "-mcpu=baseline", "-O2",
              "-fno-ident", "-I", str(lib / "include"), "-I", str(work)]
        obj = work / "terminal.o"
        subprocess.run([*cc, "-Wall", "-Wextra", "-Werror", "-c", source, "-o", obj], check=True)
        subprocess.run([*cc, "-dynamic", "-s", "-Wl,--build-id=none", obj,
                        *sorted((lib / "src").glob("*.c")), "-o", output], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("libvterm", type=Path)
    parser.add_argument("linux", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    build(args.libvterm, args.linux, args.output)


if __name__ == "__main__":
    main()
