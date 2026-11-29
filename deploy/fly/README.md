# Invite harbour on Fly

Build from a committed Fleet revision with the Linux x86-64 Hirsel release
prefix matching `HIRSEL-PIN`. The build verifies and packs the unkernel release
and its corresponding sources through `vm/pack.py`. Install Python 3.12 and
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
processes every 55 minutes to renew them. Captains can rejoin with a valid
invite after renewal. The Store remains attached across restarts.

```sh
python3 deploy/fly/invites.py --key /private/issuer.pem init
python3 deploy/fly/invites.py --key /private/issuer.pem stage --app hirsel-fleet
fly deploy --config deploy/fly/fly.toml --image hirsel-fleet:local \
  --local-only --ha=false --no-public-ips --yes
```

Issue an invite to a named captain and send the resulting private file through
the operator's chosen secure channel. Use the same name to renew access to
that captain's ship. Each invite is valid for up to an hour. The recipient
pastes the token into the invite field.

```sh
python3 deploy/fly/invites.py --key /private/issuer.pem invite Captain /private/captain.jwt
```

The origin exposes the invite form and `/licenses`. Login and media admission
require a signed invite. The licence page links to the matching VM source
archive on the same origin.
