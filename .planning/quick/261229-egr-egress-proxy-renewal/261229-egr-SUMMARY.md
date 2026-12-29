# 261229-egr: an upgrade renews the egress proxy

**Found** while installing personal WhatsApp on an installation upgraded several times: its `ocw-egress-<ns>` container
still ran an image from releases ago, without the rules WhatsApp needs. `sandboxd` created the proxy once and only ever
started it again; Compose does not own it, so no upgrade replaced it.

**Fix** (`apps/sandboxd/src/egress-attach.ts`): when `sandboxd` starts, or the proxy is stopped, an image other than the
one the configured tag names now means remove, create, start and reconnect to every bot network it was on. A proxy this
`sandboxd` already serves with is never cut. An image Docker cannot inspect changes nothing. The policy starts closed
and opens when the API pushes it, as after any restart.

**Checked**
- Four new tests; the three that describe the change failed first.
- `apps/sandboxd/src`: 356 passed. Types and Biome clean.
- Real Docker (29.8.2), the proxy image built twice, two running shells: renewed in 0.8 s, both addresses unchanged, both
  shells refused until the policy push and then answered 200 without a restart.

**Not checked**: gVisor, and `pnpm verify` (it runs once on the integrated tree).
