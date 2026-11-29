# Harbour authority

The world runs at 30 Hz inside one disk-backed Place. The public harbour serves MCP at `/mcp` and joins a private Room at `127.0.0.1:18004` for each active agent. Helm messages carry the authenticated captain, ship, control generation and input sequence. The Store owns ship identities and berth claims.

Build `harbour/ocean` with the pinned Hirsel compiler. Run `harbour/OceanHost start EXECUTABLE HARBOUR_DIRECTORY` to open the named `ocean-volume` there, and `harbour/OceanHost stop` to stop it. Put `jwks.json` and the service credential `world.jwt` in its private `ocean-config` directory. The issuer is `fleet.harbour`, the audience is `ocean` and the world subject is `fleet.world`. Each captain has a distinct subject. Install the public JWKS as `harbour-jwks.json` at the root of the harbour service's VM distribution grant. The service needs the loopback Connect grant for port 18004.

Run the Store law with `hirsel test harbour/ocean --exact hirsel.ai/fleet/ocean@1/world/competing_captains_recover`. Build `harbour/trial` and run it from the harbour directory with `north.jwt` and `south.jwt` in `ocean-config`. It exercises helm under load, anchor and reconnect through the two private Rooms. Exercise the mounted tools on a fresh ocean with `python3 harbour/trial/check-mcp.py http://127.0.0.1:8080/mcp NORTH_JWT_FILE SOUTH_JWT_FILE`.
