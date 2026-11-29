# Fleet

Fleet serves a browser Linux sail from a Hirsel harbour.

## Run locally

Use the Hirsel toolchain built from the commit in `HIRSEL-PIN` and Python 3.11
or later. From the Fleet checkout:

```sh
python3 vm/pack.py
hirsel run harbour --locked --set build.root_limit=536870912 \
  --dir web --dir vm/dist \
  --grant 'Net=Listen 127.0.0.1/32 8080-8080' --grant Clock \
  --grant Tasks --grant Random --grant Stdout
```

Open the address printed on the `LISTEN` line in a browser with JSPI. The
default port is 8080. Keep the same address to reopen the same disk. Click
the sail to focus it. Use **Close sail** to flush its disk before leaving.
A second tab for the same sail gets a snapshot whose changes are discarded.

`web/vm/sail.js` exports `SailVm`. Call `SailVm.boot({ canvas, diskKey,
report, onDisplay })` with a stable owner/ship key. The returned instance
provides the origin-clean `canvas`, `focus()`, `blur()`, `releaseAll()`
and asynchronous `close()`. Pass `target` and `projectPointer` to `focus()`
to send input from rendered sailcloth. The projection returns normalized
coordinates inside the display or null outside it.

The packer downloads and verifies the release, corresponding source and
notices against `vm/unkernel.lock.json`, `vm/alpine-sources.lock.json` and
`vm/manifest.json`. It publishes into the ignored `vm/dist/` directory. See
`/licenses` on the running harbour.

## Audio credits

The game's music and sound effects in `web/game/audio/` were supplied by the
Fleet project owner. No license is stated for them here.

- `fleet-shanty-instrumental.mp3`: music supplied by the Fleet project owner
- `fleet-shanty-wordless-crew.mp3`: music supplied by the Fleet project owner
- `fleet-theme-harbour-dusk.mp3`: music supplied by the Fleet project owner
- `sfx-ocean-bed.mp3`: sound effect supplied by the Fleet project owner
- `sfx-wind-loop.mp3`: sound effect supplied by the Fleet project owner
- `sfx-sail-flap.mp3`: sound effect supplied by the Fleet project owner
- `sfx-hull-creak.mp3`: sound effect supplied by the Fleet project owner
- `sfx-ship-bell.mp3`: sound effect supplied by the Fleet project owner
- `sfx-ship-horn.mp3`: sound effect supplied by the Fleet project owner
- `sfx-ui-click.mp3`: sound effect supplied by the Fleet project owner

## Browser check

Install Chrome and its matching ChromeDriver, then run:

```sh
python3 vm/check.py
```

Use `--hirsel`, `--chrome` and `--chromedriver` to select specific
executables. The check starts a loopback harbour and a fresh browser
profile. It reads the Alpine image's last 4 MiB (or the whole image if
smaller) and the full corresponding-source tar over throttled connections,
then checks their lengths and SHA-256 digests. The harbour accepts a positive
stream lease in milliseconds after the port. The check uses 250 ms.
Browser captures and server logs are written under `.local/`.

## Placement drill

With the pinned release toolchain on `PATH`, run the seeded placement drill
from an empty directory:

```sh
hirsel fleet sim --placement --seed 8004
```

The JSON report should show `desk_recovery.double_redemptions` equal to `0`.
