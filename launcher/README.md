# Captain

Run the launcher from the Fleet checkout with the toolchain in `HIRSEL-PIN`.
Use a private journal directory for each armada. Use the same directory and
scoped Boat key for its teardown. Keep the key in a mode-600 file outside the
checkout. The key must stay valid through teardown.

```sh
umask 077
state=$(mktemp -d)
boat_grant='Secret:boat=file:/home/sam/.config/hirsel/boat-fleet.key to boat.dev'
boat_net='Net=Resolve boat.dev;Connect 0.0.0.0/0 443-443 public;Connect ::/0 443-443 public;Tls boat.dev 443-443 System'

captain() {
  hirsel run launcher --locked --dir "$state" \
    --grant "$boat_grant" --grant "$boat_net" \
    --grant Clock --grant Tasks --grant Random --grant Stdout -- "$@"
}

captain armada --ships 1
captain down
```

`armada --ships N` checks the personal wallet's current capacity and start
limits. It reports the price of running the requested VMs through the full
600-second TTL before included credit. The fresh default image receives
`noEnv:true`. Captain syncs the run and exact create request, including its
idempotency key, before sending it. Bounded retries within the invocation
reuse those bytes and the same key.

`attach ID` inspects a running sandbox and records it as borrowed. Use a key
restricted to that sandbox for an attachment-only run. `down` detaches borrowed
sandboxes and deletes journaled owned sandboxes. It reports a deletion only
after Boat returns a matching completed operation. Run `down` again to resume
a journaled deletion. If the process dies before it records the create
response, the journal retains the unresolved slot for reconciliation. The
`fleet.run` and `fleet.slot` request labels identify it. Keep that journal and
resolve the slot before starting a replacement run.

The `up` branch is reserved for local and Fly launch in lane 8009. The live
desktop path is blocked pending a scoped Boat credential. The HTTPS fixture
checks the launcher locally and uses a synthetic credential.

```sh
python3 launcher/check-lifecycle.py --hirsel "$(command -v hirsel)"
```
