# Source for the Fleet VM release

`SOURCE-INDEX.json` in this bundle links to the versioned manifest and
`/licenses` on the origin that supplied the bundle. It records the exact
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
