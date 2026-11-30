# Harbour authority

The world runs at 30 Hz inside one disk-backed Place. The ocean serves private Rooms at the address given by `--listen ADDR` (port 0 takes a free one) and prints `Ocean listening ADDR`. The harbour serves MCP at `/mcp` and sends verified captain requests to the ocean authority. Helm messages carry the authenticated captain, ship, control generation and input sequence. The Store owns ship identities and berth claims.

The world tick never waits. A writer task owns the Store client; the tick hands it each claim, mooring, cast-off and detach and applies the answer on a later tick. A ship is shown seated, moored or cast off only once its commit has returned, and its command is marked processed in the same image. A refused or failed commit leaves the ship as it was and answers that captain with the refusal. When a reply is lost or late the commit may have landed, so the seat detaches and the captain reopens from the committed row. Once the world holds a Boat captain's seat it commits that fact, and that commit is what starts the account's desktop capture step; a seat whose record does not commit detaches the same way. Each tick takes at most 16 gateway requests, within a visit budget, and leaves the rest queued. A stalled loop replays the ticks it lost, up to 30 (one second); time beyond that is dropped. A helm message names the tick it aims at. The world holds it until that tick, applies a late one at once, refuses one more than 60 ticks ahead, and reports in the captain's state how many ticks early the last processed message arrived (negative when late).

Build `harbour/ocean` with the pinned Hirsel compiler. Run `harbour/OceanHost start EXECUTABLE HARBOUR_DIRECTORY` to open the named `ocean-volume` there, and `harbour/OceanHost stop` to stop it. In its private `ocean-config` directory, put `origin` with the serialized page origin and `world.token` and `gateway.token` with distinct 32-byte random values. Each browser generates its own 256-bit credential and claims a name on first entry. A digest identifies the device. The Store claims the canonical name and ship in the same recovered transaction. Peers take the ocean's address as an argument and need a loopback Connect grant for it.

Run the Store law with `hirsel test harbour/ocean --exact hirsel.ai/fleet/ocean@1/world/competing_captains_recover`, and the tick law with `--exact hirsel.ai/fleet/ocean@1/world/a_slow_moor_commit_does_not_stop_the_other_ships`. Build `harbour/trial` and run it from the harbour directory with the ocean's address as its argument and `north.device` and `south.device` in `ocean-config`, each containing 32 random bytes encoded as 64 lowercase hex digits with no trailing newline. It exercises helm under load, anchor and reconnect through the two private Rooms. Exercise the mounted tools on a fresh ocean with `python3 harbour/trial/check-mcp.py ORIGIN/mcp NORTH_DEVICE_FILE SOUTH_DEVICE_FILE`.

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
