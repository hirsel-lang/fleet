# Real Boat sail qualification, lane 8008

**Result: blocked before provisioning.** The browser harbour is the qualified release path. The real Boat sail did not run.

- The release toolchain built from Fleet's pin, Hirsel `4bfca2bb`. `hirsel fleet sim --help` exited 0. `hirsel fleet armada --ships 1`, `hirsel fleet attach --help` and `hirsel fleet up --local` each exited 2 with `InvalidInput` and no effect.
- Boat's personal-wallet limits query reported `canStart: true`. The lane had no `BOAT_API_KEY` grant. A request for a short-lived key with `account.read,sandbox.create,sandbox.read,sandbox.delete-own,exec,file.write` returned HTTP 403 `api_key_action_forbidden`. The host CLI credential has 18 actions and wildcard sandbox and environment access. The lane stopped before any create request.
- VM count (intended/created/deleted): **1/0/0**. This lane owns zero VMs. There is no VM deletion operation to verify.
- X display capture, owner input, off-host VP8 over direct UDP and forced TURN/TCP, and redaction of sail receipts remain unverified. The scope refusal above concerns credential provisioning.
