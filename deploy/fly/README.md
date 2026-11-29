# One ocean on Fly

Build from a committed Fleet revision with the Linux x86-64 Hirsel release
prefix matching `HIRSEL-PIN`. The build verifies and packs the unkernel release
through `vm/pack.py`. Install Python 3.12 and
Zig 0.15.2 on the build host. Set `ZIG` to the Zig executable if it is outside
`PATH`. The Docker context comes from Git and the selected Hirsel prefix.

```sh
deploy/fly/build /path/to/hirsel /path/to/hirsel-toolchain hirsel-fleet:local
```

The Machine needs one encrypted `fleet_store` volume in the configured region,
a dedicated public IPv4, and a certificate for `PUBLIC_HOST`. For an owner-hosted
app, set the app, region, hostname and dedicated IPv4 in `fly.toml`. Keep a
single Machine attached to the Store. The UDP ports must match the SFU's local
ports. TURN/TCP uses the same public and internal port as TURN/UDP.

Keep a single Ed25519 issuer key in a private directory on the operator host.
Initialize it once and stage its public JWKS. The Machine signs its own
loopback credentials with an ephemeral key and restarts the three Hirsel
processes every 55 minutes to renew them. Returning browsers rejoin with their device credential. The Store remains attached across restarts.

```sh
python3 deploy/fly/issuer.py --key /private/issuer.pem init
python3 deploy/fly/issuer.py --key /private/issuer.pem stage --app hirsel-fleet
fly deploy --config deploy/fly/fly.toml --image hirsel-fleet:local \
  --local-only --ha=false --no-public-ips --yes
```

The public page asks first-time captains for a name. Nearby screens stream
automatically. Issue an operator credential with `issuer.py --key
/private/issuer.pem owner /private/operator.jwt`. The operator credential
expires in one hour. The `/licenses` page links to the matching VM sources.

Captains can open `/measure` after claiming a name. Signed records in
`ocean-volume/harbour-private/measure-results` include the captain and
device class. Set `FLEET_REFERENCE_CAPTAINS` in fly.toml to a JSON array
of display names. The harbour and `python3 measure/report.py PRIVATE_DIR`
use records whose captain matches a listed name. The default list is
`["Sam"]`. Software-rendered measurements are recorded under `PROXY`.
