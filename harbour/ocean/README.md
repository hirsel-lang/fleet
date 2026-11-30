# Harbour authority

The world runs at 30 Hz inside one disk-backed Place. The ocean serves private Rooms at the address given by `--listen ADDR` (port 0 takes a free one) and prints `Ocean listening ADDR`. The harbour serves MCP at `/mcp` and sends verified captain requests to the ocean authority. Helm messages carry the authenticated captain, ship, control generation and input sequence. The Store owns ship identities and berth claims.

Build `harbour/ocean` with the pinned Hirsel compiler. Run `harbour/OceanHost start EXECUTABLE HARBOUR_DIRECTORY` to open the named `ocean-volume` there, and `harbour/OceanHost stop` to stop it. In its private `ocean-config` directory, put `origin` with the serialized page origin and `world.token` and `gateway.token` with distinct 32-byte random values. Each browser generates its own 256-bit credential and claims a name on first entry. A digest identifies the device. The Store claims the canonical name and ship in the same recovered transaction. Peers take the ocean's address as an argument and need a loopback Connect grant for it.

Run the Store law with `hirsel test harbour/ocean --exact hirsel.ai/fleet/ocean@1/world/competing_captains_recover`. Build `harbour/trial` and run it from the harbour directory with the ocean's address as its argument and `north.device` and `south.device` in `ocean-config`, each containing 32 random bytes encoded as 64 lowercase hex digits with no trailing newline. It exercises helm under load, anchor and reconnect through the two private Rooms. Exercise the mounted tools on a fresh ocean with `python3 harbour/trial/check-mcp.py ORIGIN/mcp NORTH_DEVICE_FILE SOUTH_DEVICE_FILE`.

On the two-shared-CPU, 4 GiB Fly size, twelve moving ships ran at a median
29.90 world ticks per second over 20 seconds, without media. The default
cap is nine. The SFU allows one publication per ship and a separate viewer for Boat captains. Set `ocean-config/ocean-cap` before
startup to override admission. New devices wait in arrival order and their
queue entries expire after 15 seconds without a retry.

`python3 harbour/trial/ocean-capacity.py ENDPOINT --origin ORIGIN --counts 3 6 9 12`
uses fresh devices to move and sample each ship. For the browser check run
`python3 harbour/trial/check-ocean.py --origin ORIGIN --chrome CHROME --chromedriver DRIVER`
from an off-host browser sandbox. When it prints `RESTART`, stop the ocean,
set its cap to two, and restart against the same Store. Send `READY` on
stdin when the ocean listener is accepting connections.
