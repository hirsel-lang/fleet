# Captain

Run the launcher from the Fleet checkout with the toolchain in `HIRSEL-PIN`.
Use a private journal directory for each armada. Use the same directory and
scoped Boat key for its teardown. Keep the key in a mode-600 file outside the
checkout. The key must stay valid through teardown.

```sh
umask 077
state=$(mktemp -d)
install -m 600 /private/my-captain.device "$state/owner-0.device"

export FLEET_CAPTAIN_STATE="$state"
export FLEET_BOAT_KEY_FILE=/home/sam/.config/hirsel/boat-fleet.key
printf '%s\n' 'https://fleet.hirsel.ai' > "$state/harbour-origin"
./captain armada --ships 1
./captain down
```

Claim a captain name, select **Boat desktop** and save the launcher credential before
running Captain. Keep that generation connected during the run. For N ships,
supply a distinct claimed device credential in each file from `owner-0.device` through
`owner-(N-1).device`. For another HTTPS origin, set `FLEET_CAPTAIN_NET` to
authorize that HTTPS destination alongside Boat. For a private CA, configure the client CA trust
and put the public CA certificate in `harbour-ca.pem` in the journal directory.

`armada --ships N` checks the personal wallet's current capacity and start
limits. It reports the price of running the requested VMs through the full
600-second TTL before included credit. The fresh default image receives
`noEnv:true`. Captain syncs the run and exact create request, including its
idempotency key, before sending it. Bounded retries within the invocation
reuse those bytes and the same key. Captain installs the helper after
readiness. The helper captures display `:0` and publishes through Fleet's VP8
sender. It generates its short-lived ticket in memory and gives Captain only
a digest. Use **Control my Boat desktop** from the owning device to send keys
and pointer events. The Boat credential and device credential stay on the host.

`./captain attach ID --display :0` borrows an existing running sandbox and
publishes the selected X display. Choose a display you intend to share with
the ocean. For a mixed armada, run `attach` and `armada` in the same
journal directory. Supply claimed credentials in slot order. An attachment
uses the next free slot, and `armada` reserves one slot per intended ship.
For attachment-only use, start at `owner-0.device` and use a key restricted
to that sandbox.

`down` retires all recorded guest tickets and deletes journaled owned
sandboxes. Borrowed sandboxes stay running. Their helpers exit when the
retired tickets stop authorizing requests. A deletion counts only after
Boat returns a matching completed operation. Run `down` again with the same
journal and key to recover an interrupted create or finish a deletion.
Captain replays the journaled request within Boat's idempotency window.
Afterward it looks for a unique account-owned sandbox matching both labels.
Inspect the journal and Boat inventory if a slot still reports unresolved.

Use `./captain up --local` or `./captain up --fly` from the checkout root
to build and start the ocean. The HTTPS fixture checks pairing, retirement,
interrupted creates and deletion with synthetic credentials.

```sh
python3 launcher/check-lifecycle.py --hirsel "$(command -v hirsel)"
```
