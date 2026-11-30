# One ocean on Fly

From a committed Fleet revision, use the same Linux x86-64 build setup
as [the local launcher](../../README.md). Install Fly's CLI and sign in.

```sh
./captain up --fly
```

Captain builds the image and deploys it with this directory's `fly.toml`
from the same Fleet commit.

The Machine needs one encrypted `fleet_store` volume in the configured region,
a dedicated public IPv4, and a certificate for `PUBLIC_HOST`. For an owner-hosted
app, set the app, region, hostname and dedicated IPv4 in `fly.toml`. Keep a
single Machine attached to the Store. The UDP ports must match the SFU's local
ports. TURN/TCP uses the same public and internal port as TURN/UDP.

The Machine signs its loopback service credentials with an ephemeral
Ed25519 key. It renews them every 55 minutes by restarting the three native
processes. Returning captains rejoin with their browser device credentials.

The public page asks first-time captains for a name. Nearby screens stream
automatically. The `/licenses` page links to the matching VM sources.

Captains can open `/measure` after claiming a name. Signed records in
`ocean-volume/harbour-private/measure-results` include the captain and
device class. Set `FLEET_REFERENCE_CAPTAINS` in fly.toml to a JSON array
of display names. The harbour and `python3 measure/report.py PRIVATE_DIR`
use records whose captain matches a listed name. The default list is
`["Sam"]`. Software-rendered measurements are recorded under `PROXY`.
