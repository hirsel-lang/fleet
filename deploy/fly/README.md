# One ocean on Fly

From a committed Fleet revision, use the same Linux x86-64 build setup
as [the local launcher](../../README.md). Install Docker and Fly's CLI.
Generate the Exec policy with four extra executable paths and set
`FLY_API_TOKEN` in the environment before deploying.

```sh
"$FLEET_HIRSEL_PREFIX/hirsel" run launcher --locked \
    --entry hirsel.ai/fleet/captain@1/policy/setup --dir / --grant Stdout --grant Stderr -- \
    "$(pwd -P)" "$FLEET_HIRSEL_PREFIX" "$(realpath "$(command -v git)")" \
    "$(realpath "$(command -v python3)")" \
    "$(realpath "$(command -v tar)")" \
    "$(realpath "$(command -v cp)")" "$(realpath "$(command -v docker)")" \
    "$(realpath "$(command -v fly)")" > "$FLEET_CAPTAIN_POLICY"
./captain up --fly
```

Captain builds the image and deploys it with this directory's `fly.toml`
from the same Fleet commit. The image build compiles Ocean, the SFU and the
gateway with their packages' grants. The runtime image holds only those
executables, the web assets, nginx, Python and the `hirsel` CLI, whose
`launcher run` starts the gateway with the DNS broker its boat.dev Resolve
grant needs. A start compiles nothing. Only Fly receives the token through its Env grant.
On the existing volume, Fly stops the old Machine process before starting
the new image. Ocean first checks Runner's ordinary open. An identity
refusal runs `bin/ocean --hirsel-install` once, waits for it to close the
Store, then starts Ocean normally. A same-release restart uses ordinary
open. An install refusal leaves the release unhealthy and records Runner's
diagnostic in the Machine log.

A release whose Store format the running Store cannot open needs a fresh
volume under a new `[mounts] source` name. Fly cannot move a Machine to
another volume, so destroy the Machine (its volume stays) and deploy; the
deploy creates one Machine on the new volume.

The Machine needs one encrypted `fleet_store_v24` volume in the configured region,
a dedicated public IPv4, and a certificate for `PUBLIC_HOST`. For an owner-hosted
app, set the app, region, hostname and dedicated IPv4 in `fly.toml`. Keep a
single Machine attached to the Store. The UDP ports must match the SFU's local
ports. TURN/TCP uses the same public and internal port as TURN/UDP.

Before a cutover, record the current Machine, image, volume and activation.
Take a snapshot before installing on the active volume. If rollback is needed
after activation, restore that snapshot on a separate volume and run the
matching image. Retain the original volume and reconcile any outstanding
external effects before enabling new creates.

The Machine provisions three private loopback credentials and keeps the
32-byte Boat wrapping key and Ed25519 signing key on the private volume.
Only the gateway receives the staged Boat client ID and client secret. The
gateway's built grants allow the client secret only for TLS to boat.dev. The gateway
and SFU use https://fleet.hirsel.ai as the browser origin.

The public Ocean admits device-backed guests. A consenting Boat user may
attach a running desktop or explicitly request a new sandbox. The gateway
pairs the desktop to that captain's ship.

The receiver qualification at `/measure` renders 32 hulls and subscribes to
configured, distinct Boat sources. Supply eight ship IDs in
`FLEET_MEASURE_SOURCES` for a measurement. Signed runs live in
`ocean-volume/harbour-private/receiver-results`. The default decoder ceiling
is eight until a named reference captain records a measurement for the
device class.
