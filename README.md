# Fleet

Fleet serves a browser Linux sail from a Hirsel harbour.

## Run locally

On Linux x86-64, install nginx, Python 3.11 or later, Zig 0.15.2,
`setsid` from util-linux and a C linker. Use a Fleet commit and the Hirsel toolchain built from its
`HIRSEL-PIN`.

From the checkout root, generate an Exec policy for the installed tools:

```sh
export FLEET_HIRSEL_SOURCE=/path/to/hirsel
export FLEET_HIRSEL_PREFIX=/path/to/hirsel-toolchain
export FLEET_CAPTAIN_POLICY=.local/captain-tools.hcfg
mkdir -p .local
"$FLEET_HIRSEL_PREFIX/hirsel" run launcher --locked \
    --entry hirsel.ai/fleet/captain@1/policy/setup --dir / --grant Stdout --grant Stderr -- \
    "$(pwd -P)" "$FLEET_HIRSEL_PREFIX" "$(realpath "$(command -v git)")" \
    "$(realpath "$(command -v python3)")" "$(realpath "$(command -v setsid)")" > "$FLEET_CAPTAIN_POLICY"
./captain up --local
```

Regenerate the policy if the checkout moves or a pinned tool changes.
Captain grants the compiled services separately, using their build outputs.
Set `ZIG` if Zig is outside PATH, or set `FLEET_NGINX` to the absolute path
of another nginx executable. Open `http://127.0.0.1:8080/` and choose a
captain name. The ocean uses the `hirsel-fleet-local` volume under
`.local/captain/`. Set `FLEET_LOCAL_VOLUME` to choose another directory
name. Press Ctrl-C to stop and reap the local services.

`web/vm/sail.js` exports `SailVm`. Call `SailVm.boot({ canvas, diskKey,
report, onDisplay })` with a stable owner/ship key. The returned instance
provides the origin-clean `canvas`, `focus()`, `blur()`, `releaseAll()`
and asynchronous `close()`. Pass `target` and `projectPointer` to `focus()`
to send input from rendered sailcloth. The projection returns normalized
coordinates inside the display or null outside it.

The packer downloads and verifies the release, corresponding source and
notices against `vm/unkernel.lock.json`, `vm/alpine-sources.lock.json` and
`vm/manifest.json`. It publishes the immutable release and its gzip sidecars
under `vm/dist/`. The `/licenses` page links to the GitHub release with
the corresponding-source tar and its SHA-256 checksum. Run
`python3 vm/pack.py --source-output DIRECTORY` to stage both release assets.

## Audio credits

The game's music and sound effects in `web/game/audio/` were supplied by the
Fleet project owner. No license is stated for them here.

- `fleet-shanty-instrumental.mp3`: music supplied by the Fleet project owner
- `fleet-shanty-wordless-crew.mp3`: music supplied by the Fleet project owner
- `fleet-theme-harbour-dusk.mp3`: music supplied by the Fleet project owner
- `fleet-theme-open-sea.mp3`: music supplied by the Fleet project owner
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
profile. It checks the length and SHA-256 of a throttled suffix Range
on the Alpine image. It also downloads the GitHub release's matching
source archive, verifies its checksum and rebuilds the terminal.
Browser captures and server logs are written under `.local/`.

## Placement drill

With the pinned release toolchain on `PATH`, run the seeded placement drill
from an empty directory:

```sh
hirsel fleet sim --placement --seed 8004
```

The JSON report should show `desk_recovery.double_redemptions` equal to `0`.

## Shared ocean

The browser keeps the device credential for its ship. The Store compares
names after NFKC and Unicode full case folding. Lost browser storage means
losing the credential.

Weigh anchor to leave the lighthouse. Every nearby guest display streams
automatically, with up to eight incoming VP8 sails per connection. Enter
focuses your own guest, and double Shift returns to the helm. The SFU
sends 640×480 within 70 m, 320×240 within 160 m, and 160×120 beyond that.
A new subscription starts within 250 m and ends at 280 m.

The SFU takes `--origin` with the page origin, followed by the UDP bind IPv4,
advertised IPv4 and TURN/TCP bind IPv4. The media port is 17810 and TURN uses
13478. The service credential joins the private signaling Room on the SFU
loopback listener at port 18005.
The harbour checks the captain's authenticated ship generation for every
signaling request. The gateway retires seats after five seconds without
a fresh authorized heartbeat. TURN credentials last five minutes.

Build the harbour
with permission to listen on loopback ports 0–65535 so the harness can
request an ephemeral port. From the Fleet checkout run:

```sh
python3 harbour/trial/check-playable.py --ocean .local/ocean --sfu .local/sfu \
  --harbour .local/harbour --ocean-dir . --chrome ~/.local/share/hirsel-browser/current/chrome \
  --chromedriver ~/.local/share/hirsel-browser/current/chromedriver \
  --evidence .local/voyage
```

The harness creates a fresh ocean and two browser profiles for each route.
Each captain's screenshots and decoder statistics are under `direct/` and
`tcp/` in the evidence directory.

## Multi-sail voyage

The multi-sail voyage uses `--route multi` and a test build with
`MAX_WATCHES` set to four in `harbour/media/admission.hirsel`. Run the viewer and five publisher profiles together on Boat.
Each publisher captures a different animated canvas. The voyage checks
the colors and decoded sizes on the viewer, the fifth hull's pennant,
and the remaining textures when a publisher leaves.
