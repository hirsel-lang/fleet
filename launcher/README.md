# Captain

Use the tools in `HIRSEL-PIN`. Run `./captain up --local` to start the Ocean, SFU,
HTTP gateway and nginx on free loopback ports; captain prints the page address.
Hirsel dev supervises the first three and generates the Ocean SDK, and captain
generates nginx's config from the addresses dev records. Captain and dev forward shutdown to their
children.

Run `./captain up --fly` from the committed revision with the Fly Exec policy.
See [local setup](../README.md) and [Fly deployment](../deploy/fly/README.md).
