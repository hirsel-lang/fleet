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
from the same Fleet commit. Only Fly receives the token through its Env grant.
On the existing volume, Fly stops the old Machine process before starting
the new image. Ocean first checks Runner's ordinary open. An identity
refusal runs `bin/ocean --hirsel-install` once, waits for it to close the
Store, then starts Ocean normally. A same-release restart uses ordinary
open. An install refusal leaves the release unhealthy and records Runner's
diagnostic in the Machine log.

The Machine needs one encrypted `fleet_store_v21` volume in the configured region,
a dedicated public IPv4, and a certificate for `PUBLIC_HOST`. For an owner-hosted
app, set the app, region, hostname and dedicated IPv4 in `fly.toml`. Keep a
single Machine attached to the Store. The UDP ports must match the SFU's local
ports. TURN/TCP uses the same public and internal port as TURN/UDP.

For a Store format cutover, create an empty volume with a new name in the same
region and commit that mount source in `fly.toml`. Fly rejects a mount name
change while the existing Machine has a volume attached. When ready for the
cutover, stop and remove the old Machine to detach its Store volume, then run
`./captain up --fly`. Keep the detached volume with its original image revision
for rollback.

The Machine creates three private loopback credentials at startup. Runner uses
the same credentials when its sockets reconnect. Browsers authenticate with
their device credential and receive authoritative snapshots over the Room
WebSocket.

Hirsel embeds grants at image build time. At startup the SFU narrows its
Net grant to the configured Room, TURN and media endpoints, including the
IPv4 of `fly-global-services` for UDP binds.

The public page asks first-time captains for a name. Nearby screens stream
automatically. The `/licenses` page links to the matching VM sources.

Captains can open `/measure` after claiming a name. Signed records in
`ocean-volume/harbour-private/measure-results` include the captain and
device class. Set `FLEET_REFERENCE_CAPTAINS` in fly.toml to a JSON array
of display names. The harbour and `python3 measure/report.py PRIVATE_DIR`
use records whose captain matches a listed name. The default list is
`["Sam"]`. Software-rendered measurements are recorded under `PROXY`.
