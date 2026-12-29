# The egress proxy's own network also works past Docker's address pools

**Problem.** `ensureOutbound()` created `ocw-egress-out-<ns>` without `createBotNetwork`. A new installation on a server
whose Docker address pools were already used up could not create the proxy, so no sandbox, browser or WhatsApp worker
had a way out. Existing installations are not affected: their network is already there and is never removed.

**Change.** That network is now created like the bots' ones (ADR-0136): Docker's own pools first, then a /28 of
`198.18.0.0/15`. Based on `fix/egress-proxy-renewal` (#224), which edits the same file.

**Checked.** The new test failed first; all 357 sandboxd tests, types and Biome. On real Docker, a non-internal network
on 198.18.200.0/28 with the same options reaches the internet. Not run: the full `pnpm verify`, gVisor.
