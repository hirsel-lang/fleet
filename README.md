# Fleet

Fleet serves a browser Linux sail from a Hirsel harbour.

## Run locally

Use the Hirsel toolchain built from the commit in `HIRSEL-PIN`, Python 3.11
or later and Zig 0.15.2. Set `ZIG` if that Zig executable is outside PATH.
From the Fleet checkout:

```sh
python3 vm/pack.py
hirsel run harbour --locked --set build.root_limit=536870912 \
  --dir web --dir vm/dist --dir vm \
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

## Invite harbour

The ocean, SFU and harbour run on the same host. Create the private
`ocean-config` and `ocean-volume` directories described in
[the ocean instructions](harbour/ocean/README.md). Keep `world.jwt` in
the private directory. Use the same issuer to sign two service credentials
with audience `fleet.media`. Put subject `fleet.gateway` in `gateway.jwt`
and subject `fleet.sfu` in `sfu.jwt`. Only the public verification keys go in `vm/dist`.
Build and run the three programs from the Fleet checkout:

```sh
mkdir -p .local
hirsel build harbour/ocean --locked -o .local/ocean
hirsel build harbour/sfu --locked -o .local/sfu --dir ocean-config \
  --grant Clock --grant Tasks --grant Random --grant Stdout \
  --grant 'Net=Connect 127.0.0.1/32 18005-18005;Listen 127.0.0.1/32 18005-18005;Listen 127.0.0.1/32 13478-13478;UdpBind 127.0.0.1/32 0-65535;UdpSend 127.0.0.1/32 1-65535' \
  --set build.root_limit=1610612736
hirsel build harbour --locked -o .local/harbour --dir web --dir vm/dist --dir ocean-config \
  --grant Clock --grant Tasks --grant Random --grant Stdout \
  --grant 'Net=Listen 127.0.0.1/32 8080-8080;Connect 127.0.0.1/32 18004-18005' \
  --set build.root_limit=536870912
```

Start `.local/ocean`, then `.local/sfu`, then `.local/harbour`. Open
`http://127.0.0.1:8080/` and enter a captain's invite token. Weigh anchor
to sail. **Share my sail** publishes the Alpine display. Select a captain
and choose **Watch** to admit their publication. **Hide** clears its pixels.
A viewer can watch up to eight remote sails on one peer connection. Select
another captain and choose **Watch** to add their sail. Hulls beyond the
limit show pennants. The SFU sends
640×480 within 70 m, 320×240 within 160 m and 160×120 beyond that. A new
subscription can start through 250 m and ends at 280 m. Focus, the spyglass
and the projected sail size can request a higher layer within that range. Select **TCP relay
only** before reconnecting media to force that route. Closing the display
or losing media leaves the helm available.

The SFU's three optional IPv4 arguments are the UDP bind IP, advertised IP
and TURN/TCP bind IP. The media port is 17810 and TURN uses 13478. The
service credential joins the private signaling Room on the SFU loopback listener at port 18005.
The harbour checks the captain's authenticated ship generation for every
signaling request. The gateway retires seats after five seconds without
a fresh authorized heartbeat. TURN credentials last five minutes.

For the two-browser voyage, put two distinct captain invites in
`ocean-config/north.jwt` and `ocean-config/south.jwt`. Build the harbour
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

## Raft handover and stage

Choose **Disposable disk for handover** when entering the harbour. Share that
guest and anchor within 30 m of another anchored captain. The viewer watches
the publication and chooses **Request control**. Select their name and choose
**Hand over**. Both captains see the controller and expiry. The viewer can
open **Use keyboard**. Either captain can release control. A handover lasts
15 seconds and requires a new request after expiry or reconnect. The
persistent disk and Boat desktops stay under owner control.

To vet a stage publisher, write the exact authenticated subject into
`ocean-config/stage-subject` before starting the ocean (for example,
`printf %s south > ocean-config/stage-subject`). That captain can choose
**Show on stage** while sharing at lighthouse berth 3. Each nearby viewer
chooses **Watch stage**. **Mute sail** removes the display locally. **Block**
applies to the selected captain in both directions and persists across
reconnects. **Report sail** records the two ship IDs, publication identity,
time and reason in Store. Repeated reports for the same publication count
once.

Run the Boat voyage command above with `--route raft-stage`, four invites
named `north.jwt`, `south.jwt`, `east.jwt` and `west.jwt`, and the vetted
subject `south`. Its measurements are in `raft-stage/ending-check.json`.

## Multi-sail voyage

The multi-sail voyage uses `--route multi` and a test build with
`MAX_WATCHES` set to four in `harbour/media/admission.hirsel`. Give
`viewer.jwt` and `paint0.jwt` through `paint4.jwt` distinct captain
subjects. Run the viewer and five publisher tabs together on Boat.
Each publisher captures a different animated canvas. The voyage checks
the colors and decoded sizes on the viewer, the fifth hull's pennant,
and the remaining textures when a publisher leaves.
