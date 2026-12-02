# One ocean on Fly

From a committed Fleet revision, use the same Linux x86-64 build setup
as [the local launcher](../../README.md). Install Docker and Fly's CLI.
Generate the Exec policy with four extra executable paths and set
`FLY_API_TOKEN` in the environment before deploying.

```sh
"$FLEET_HIRSEL_PREFIX/hirsel" run launcher --locked \
    --entry hirsel.ai/fleet/captain@1/policy/setup --dir / --grant Stdout --grant Stderr -- \
    "$(pwd -P)" "$FLEET_HIRSEL_PREFIX" "$(realpath "$(command -v git)")" \
    "$(realpath "$(command -v tar)")" \
    "$(realpath "$(command -v cp)")" "$(realpath "$(command -v docker)")" \
    "$(realpath "$(command -v fly)")" > "$FLEET_CAPTAIN_POLICY"
./captain up --fly
```

Captain builds and deploys a committed revision using this directory's `fly.toml`.
The build context's Hirsel prefix also needs its pinned standalone `hirsel-launcher` at
`libexec/hirsel/hirsel-launcher` for the runtime DNS broker. The image contains the compiled
entrypoint, Ocean, SFU, Harbour, the standalone launcher, the web assets and the CA bundle.
Harbour serves the game at `/` and forwards the `/ocean/wire` upgrade to Ocean on loopback.
Only Fly receives the deployment token.

On the existing volume, Fly stops the old Machine process before starting the new image.
Ocean first checks Runner's ordinary open. Exit 78 runs `bin/ocean --hirsel-install` once,
waits for it to close the Store, then starts Ocean normally. A same-release restart uses
ordinary open. An install refusal leaves the release unhealthy and records Runner's
diagnostic in the Machine log.

A release whose Store format the running Store cannot open needs a fresh
volume under a new `[mounts] source` name. Fly cannot move a Machine to
another volume, so destroy the Machine (its volume stays) and deploy; the
deploy creates one Machine on the new volume.

The Machine needs one encrypted `fleet_store_v24` volume in the configured region,
a dedicated public IPv4, and a certificate for `PUBLIC_HOST`. Provision the mounted
directory for UID/GID `999:999`, mode `0700`, before deployment. The runtime starts as that user. For an owner-hosted
app, set the app, region, hostname and dedicated IPv4 in `fly.toml`. Keep a
single Machine attached to the Store. The UDP ports must match the SFU's local
ports. TURN/TCP uses the same public and internal port as TURN/UDP.

Before a cutover, record the current Machine, image, volume and activation.
Take a snapshot before installing on the active volume. If rollback is needed
after activation, restore that snapshot on a separate volume and run the
matching image. Retain the original volume and reconcile any outstanding
external effects before enabling new creates.

The Machine provisions two private loopback credentials and keeps the
32-byte Boat wrapping key and Ed25519 signing key on the private volume.
Only the gateway receives the staged Boat client ID and client secret. The
gateway's built grants allow the client secret only for TLS to boat.dev. The gateway
and SFU use https://fleet.hirsel.ai as the browser origin.

The public Ocean admits device-backed guests. A consenting Boat user may
attach a running desktop or explicitly request a new sandbox. The gateway
pairs the desktop to that captain's ship.
