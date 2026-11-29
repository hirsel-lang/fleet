# Captain

Run the launcher from the Fleet checkout with the toolchain in `HIRSEL-PIN`.
Use a private journal directory for each armada. Use the same directory and
scoped Boat key for its teardown. Keep the key in a mode-600 file outside the
checkout. The key must stay valid through teardown.

```sh
umask 077
state=$(mktemp -d)
printf '%s\n' 'https://fleet.example' > "$state/harbour-origin"
install -m 600 /private/my-captain.device "$state/owner-0.device"
boat_grant='Secret:boat=file:/home/sam/.config/hirsel/boat-fleet.key to boat.dev'
boat_net='Net=Resolve boat.dev;Resolve fleet.example;Connect 0.0.0.0/0 443-443 public;Connect ::/0 443-443 public;Tls boat.dev 443-443 System;Tls fleet.example 443-443 System'

captain() {
  hirsel run launcher --locked --dir "$state" \
    --dir guest --grant "$boat_grant" --grant "$boat_net" \
    --grant Clock --grant Tasks --grant Random --grant Stdout -- "$@"
}

captain armada --ships 1
captain down
```

Claim a captain name, select **Boat desktop** and save the launcher credential before
running Captain. Keep that generation connected during the run. For N ships,
supply a distinct claimed device credential in each file from `owner-0.device` through
`owner-(N-1).device`. For a private HTTPS origin, configure the client CA trust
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

`attach ID` inspects a running sandbox and records it as borrowed. Use a key
restricted to that sandbox for an attachment-only run. `down` detaches borrowed
sandboxes and deletes journaled owned sandboxes. It reports a deletion only
after Boat returns a matching completed operation. Run `down` again to resume
a journaled deletion. If the process dies before it records the create
response, the journal retains the unresolved slot for reconciliation. The
`fleet.run` and `fleet.slot` request labels identify it. Keep that journal and
resolve the slot before starting a replacement run.

The `up` branch is reserved for local and Fly launch in lane 8009. The HTTPS
fixture checks upload, pairing, retirement and deletion with synthetic
credentials.

```sh
python3 launcher/check-lifecycle.py --hirsel "$(command -v hirsel)"
```
