# Boat desktop qualification

Use the pinned Fleet toolchain and the sandboxed Chrome and ChromeDriver pair.

- `python3 harbour/trial/boat_oauth.py --suite lifecycle` runs the private TLS
  provider fixture against a native Harbour and Disk Store.
- `python3 harbour/trial/boat_media.py --suite capture` drives a real X desktop
  through the guest capture helper and checks decoded streams and input.
- `python3 harbour/trial/boat_media.py --suite real` is a host-only check that
  provisions one short-lived sandbox and verifies its deletion. Its scoped
  credential is available solely to the host Hirsel fixture through a file
  Secret grant.
- `python3 harbour/trial/boat_cutover.py --suite install` writes a Store with the
  8026 toolchain, checks that the candidate refuses that Store's older format by
  name, then runs the lifecycle on a fresh Store. Set `FLEET_8026_HIRSEL` to the
  8026 CLI and `HIRSEL` to the current CLI.
- `python3 harbour/trial/boat_cutover.py --suite deployed --origin https://fleet.hirsel.ai`
  checks the public entry and the live Boat authorization redirect. Signing in
  and viewing a desktop require a consenting Boat user.
