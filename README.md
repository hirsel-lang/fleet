# Fleet

Fleet is a shared sailing game. Sign in with Boat to put a remote desktop on your sail.

## Run locally

On Linux x86-64, install nginx, Python 3.11 or later, OpenSSL and a C linker. Use the Hirsel toolchain built from the checkout
named by `HIRSEL-PIN`.

From the checkout root, generate an Exec policy for the installed tools:

```sh
export FLEET_HIRSEL_SOURCE=/path/to/hirsel
export FLEET_HIRSEL_PREFIX=/path/to/hirsel-toolchain
export FLEET_CAPTAIN_POLICY=.local/captain-tools.hcfg
mkdir -p .local
"$FLEET_HIRSEL_PREFIX/hirsel" run launcher --locked \
    --entry hirsel.ai/fleet/captain@1/policy/setup --dir / --grant Stdout --grant Stderr -- \
    "$(pwd -P)" "$FLEET_HIRSEL_PREFIX" "$(realpath "$(command -v git)")" \
    "$(realpath "$(command -v python3)")" "$(realpath "$(command -v nginx)")" > "$FLEET_CAPTAIN_POLICY"
./captain up --local
```

Regenerate the policy if the checkout moves or a pinned tool changes.

Open the address captain prints (http://localhost:8040) and choose a captain name. The
page origin is fixed because the workspace dev members take it as `--origin`; every other
listener takes a free loopback port. Hirsel dev supervises
Ocean, the SFU and the HTTP gateway, generates the Ocean browser SDK and records
each member's address in `<member>/.hirsel-dev/addresses.json`. Captain writes
nginx's config from those addresses, runs nginx and shuts down both jobs on Ctrl-C. Use the TLS fixture for
local Boat OAuth qualification.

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

## Cutover checks

See [Boat desktop qualification](docs/boat-qualification.md) for the Store,
browser, OAuth and guest capture checks.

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

Weigh anchor to leave the lighthouse. Nearby Boat desktops stream
automatically, with up to eight incoming VP8 sails per connection. Enter
focuses your desktop. Double Shift returns to the helm. The SFU
sends 960×540 within 70 m, 480×270 within 160 m, and 240×135 beyond that.
A new subscription starts within 250 m and ends at 280 m.

The SFU takes its signaling listen address, the UDP bind IPv4, advertised IPv4,
TURN/TCP bind IPv4, media port and TURN port; a port of 0 takes a free one. It
takes the page origin as `--origin URL` and prints `SFU listening ADDR`.
Fly runs media on 17810, TURN on 13478 and signaling on 127.0.0.1:18005. The
gateway takes its port, the Ocean and SFU addresses and `--origin URL`, and its service credential
joins the private signaling Room at the SFU address.
The harbour checks the captain's authenticated ship generation for every
signaling request. The gateway retires seats after five seconds without
a fresh authorized heartbeat. TURN credentials last five minutes.

## Guest media checks

`python3 harbour/trial/boat_media.py --suite capture` runs the guest helper on
local X displays and checks capture, tiers, the decoder cap, pennants, offer
limits and control. `--suite real` repeats the helper and two viewers on one
Boat sandbox and deletes it afterwards.
