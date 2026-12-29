# ADR-0179: A public address can be shared with the workspace's own site

- Status: Accepted
- Date: 2026-12-29
- Extends: ADR-0025 (decision 8, the egress guard)

## Context

The egress guard refuses the platform's own hosts by name and by the address they resolve to. A workspace published
through a CDN answers at the CDN's addresses, and so does every other site of the same account. Any MCP server or API
there was refused as if it were the workspace itself, and an admin saw a failed sign-in test with a correct URL.

## Decision

- The platform's own **sites**, the API's public URL and the MCP issuer, no longer own the **public** address they answer
  at. Another name at that address is reached.
- Still refused, with no exception:
  - the names of those sites, on the same port as before, and their bare address;
  - every private, loopback, link-local or metadata address, also when the workspace is published on one;
  - the address of a database, a store or an engine, public or not. Those own their address.
- The request always carries the name in its URL. A caller cannot send another `Host`.
- The bots' own proxy (`sandbox-egress`) did not have this rule and does not change.

Listing the ranges of known CDNs was discarded: the list ages, and two services behind one reverse proxy have the same
problem without a CDN.

## Consequences

- Services of the same company, at the same CDN or on the same server, can be connected.
- On a server without a CDN, other public sites of that server can now be reached from the API, on any port when the
  shared site is the MCP issuer (it is listed without a port). A site there that trusts a caller
  only because it comes from the same machine must ask for a sign-in, or be published on a private address. Behind a CDN this
  was already so, because the guard only knew the CDN's address.
