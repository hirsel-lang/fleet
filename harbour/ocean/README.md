# Harbour authority

The world runs at 30 Hz inside one disk-backed Place. The ocean serves private Rooms at the address given by `--listen ADDR` (port 0 takes a free one) and prints `Ocean listening ADDR`; `--listen` and `--origin` are serving arguments, so `bin/ocean --hirsel-install` takes neither. The harbour serves MCP at `/mcp` and sends verified captain requests to the ocean authority. Helm messages carry the authenticated captain, ship, control generation and input sequence. The Store owns ship identities and berth claims.

The world tick never waits. A writer task owns the Store client; the tick hands it each claim, mooring, cast-off and detach and applies the answer on a later tick. A ship is shown seated, moored or cast off only once its commit has returned, and its command is marked processed in the same image. A refused or failed commit leaves the ship as it was and answers that captain with the refusal. When a reply is lost or late the commit may have landed, so the seat detaches and the captain reopens from the committed row. Once the world holds a Boat captain's seat it commits that fact, and that commit is what starts the account's desktop capture step; a seat whose record does not commit detaches the same way. A seat lasts as long as its captain's session, and the Store says when that is. The commit that ends a session (disconnecting Boat, an account's inactivity expiry, or signing in from a guest session) raises that captain's generation and writes one trigger; when it fires the world takes the ship out of the water at once and ends its Room peer, whether or not the captain's connection has closed. An Attach that committed before the end seats nobody, and the Store refuses an Attach for a Boat captain whose account is disconnected. A captain who is out of the Room keeps the seat, pose and helm for ten seconds (`world.AWAY_NS`), which covers a reload or a short network drop. After ten seconds away, guest or Boat captain, the world commits the end of that seat: the same generation raise and trigger, so the ship leaves the water about ten seconds after a closed tab and a captain who comes back later joins afresh. A return inside the ten seconds cancels it, and a late end is refused as stale. A ship that is not moored enters at the first free arrival (`world.arrival`): places on two circles around the lighthouse, 60 m and 120 m out, each facing straight out with 300 m of open water ahead. The inner circle fills first, due west and then 13 degrees either side in turn; the outer one uses the bearings between. An arrival is free when no hull lies within 12 m of it, so no new ship touches another hull, and none is within reach of a mooring ring. Forty bearings are arrivals and thirty hulls cannot block them all, which is what bounds the ship cap from this side. Each tick takes at most 16 gateway requests, within a visit budget, and leaves the rest queued. A stalled loop replays the ticks it lost, up to 30 (one second); time beyond that is dropped. A helm message names the tick it aims at. The world holds it until that tick, applies a late one at once, refuses one more than 60 ticks ahead, and reports in the captain's state how many ticks early the last processed message arrived (negative when late).

Build `harbour/ocean` with the pinned Hirsel compiler. Run `harbour/OceanHost start EXECUTABLE HARBOUR_DIRECTORY` to open the named `ocean-volume` there, and `harbour/OceanHost stop` to stop it. In its private `ocean-config` directory, put `origin` with the serialized page origin and `world.token` and `gateway.token` with distinct 32-byte random values. Each browser generates its own 256-bit credential and claims a name on first entry. A digest identifies the device. The Store claims the canonical name and ship in the same recovered transaction. Peers take the ocean's address as an argument and need a loopback Connect grant for it.

Run the Store law with `hirsel test harbour/ocean --exact hirsel.ai/fleet/ocean@1/world/competing_captains_recover`, and the tick law with `--exact hirsel.ai/fleet/ocean@1/world/a_slow_moor_commit_does_not_stop_the_other_ships`. Build `harbour/trial` and run it from the harbour directory with the ocean's address as its argument and `north.device` and `south.device` in `ocean-config`, each containing 32 random bytes encoded as 64 lowercase hex digits with no trailing newline. It exercises helm under load, anchor and reconnect through the two private Rooms. Exercise the mounted tools on a fresh ocean with `python3 harbour/trial/check-mcp.py ORIGIN/mcp NORTH_DEVICE_FILE SOUTH_DEVICE_FILE`.

The ocean seats `ocean_route.CAPACITY` ships (24). The world, its Rooms and
their wire sessions all run on one thread; on a Ryzen 9 5950X core the release
build's tick p95 is 0.2 ms at 24 ships against its 33 ms budget, the process
uses 8 % of the core and 33 MiB, and each captain is sent 17 kB/s (lane 8068's
sweep at 8 to 24 ships). The arrival rule carries 30 ships, and a larger cap
needs more arrivals first. Fleet ships release builds (`hirsel build --release`); each Place's
`build.root_limit` is in its package's `hirsel.hcfg`. The Room, session and SFU limits are derived from the
same constant. New devices wait in arrival order and their queue entries expire
after 15 seconds without a retry.

`harbour/trial/load` drives N native guest captains through the real wire:
`hirsel build harbour/trial/load -o load` then `load ADDRESS SHIPS SECONDS SEED`
against an ocean started with `--listen 127.0.0.1:0`. It prints one `ship` line
per captain (join time, refusal, images, bytes, ticks) and one `gaps` line of
image arrival gaps in microseconds.

For the browser check run
`python3 harbour/trial/check-ocean.py --origin ORIGIN --chrome CHROME --chromedriver DRIVER`
from an off-host browser sandbox. When it prints `RESTART`, stop the ocean and
restart it against the same Store. Send `READY` on
stdin when the ocean listener is accepting connections.
