# Source for the Fleet VM release

`SOURCE-INDEX.json` links to the versioned VM manifest and its `/licenses`
page. That page links to this GitHub release. The index records the exact
SHA-256 values of the distributed binaries and the contents of this archive.
`THIRD-PARTY.md`, `COPYING` and `LICENSE-MIT` are the upstream notices.

- `unkernel-source.tar.gz` contains the exact unkernel checkout, including its
  kernel patches, build configuration, initramfs, guest sources including
  glimmer, Alpine overlay, disk template recipe and release build workflow.
  See its `kernel/README.md`, `guest/README.md`, `setup.sh` and
  `.github/workflows/release.yml`.
- `linux-source.tar.gz` is the Linux base commit set in unkernel's
  `kernel/build.sh`. Apply the patch sets from the unkernel archive using
  that script. The upstream build also pins its patched linker inputs there.
- `alpine/` contains each packaged origin's sources, patches, configuration
  and Alpine APKBUILD at the exact commit recorded in the package metadata.
  Both the initramfs's aarch64 `busybox-static` and Alpine's `busybox` come
  from the same BusyBox packaging commit. For the static recipe, see
  `alpine/busybox/APKBUILD` and unkernel's `guest/base/pins.sh`.
  The unkernel distro recipe uses Alpine 3.24.4 and installs the two pinned
  doas packages on top of the minirootfs.

## Framebuffer terminal

The AArch64 `fleet-terminal` executable uses GPL-2.0-only. It links libvterm
0.3.3 under the MIT license in `terminal/libvterm-0.3.3.tar.gz` and uses
the VGA bitmap in `lib/fonts/font_8x16.c` from the pinned Linux archive.
The build generates the font header from that file. It applies no patches.
The executable uses the Alpine image's dynamic musl loader and libc.

With Zig 0.15.2 on PATH, or with `ZIG` set to that executable, run
this command from the extracted corresponding source:

```sh
python3 terminal/build.py terminal/libvterm-0.3.3.tar.gz linux-source.tar.gz fleet-terminal
sha256sum fleet-terminal
```

Compare the hash with the `guest_terminal` lock entry and the manifest
binary entry. The build script sets the target and all compiler options.
`terminal/guest.js` fetches the published file and mounts it read-only at
`/tmp/fleet-display/fleet-terminal` in Alpine. The pinned EROFS image stays
byte-for-byte as published upstream.

The sail display menu has Glimmer Meadow, Framebuffer terminal and Scrolling
text. For automation, pass `workload: "terminal"` or `workload: "scroll"`
to `SailVm.boot`, call `sail.start("scroll")`, or open
`/vm/boot.html?workload=scroll`. The scrolling workload writes one numbered
line every 100 ms on the guest's monotonic clock. The shell uses a US keyboard
layout and displays ASCII and the extended code page 437 glyphs.
