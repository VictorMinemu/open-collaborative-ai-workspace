# ADR-0195: A credential stays with the server it was given for

- Status: Accepted
- Date: 2026-12-30
- Amends: [ADR-0044](0044-subscription-account-pool.md) (how the Claude accounts of the pool reach the bots)

## Context

An organization can give a model provider an address of its own. Two places treated that address as the provider's,
not the key's: the bots' runtime also used it for the Claude accounts of the pool, and a saved key followed the
provider to whatever address was saved next. The model proxy (ADR-0057) already uses the pool only at Anthropic.

## Decision

1. **The pool's Claude accounts are used only at Anthropic** (or the operator's test override), for bots as in the
   model proxy. The address in Settings › Models belongs to the organization's key.
2. **A working Anthropic key with an address of its own serves the bots alone.** The runtime has one address per
   provider, so the pool's Claude accounts are left out of it meanwhile, and Settings › Account pool says "Bots use the
   Anthropic API key". The key wins because the organization chose that address for its Claude traffic, and the models
   it allows may exist only there. Without a working key, bots run on the pool, at Anthropic.
3. **A saved key is not reused at another server.** Changing a provider's scheme, host or port needs the key again
   (400 `api_key_required`, nothing is changed). The provider's usual address counts as one more. Models, the switch,
   the path and the same address do not ask for it.

## Consequences

- Nothing is checked when a key is used, only when an address is saved: an installation that has an address of its own
  today keeps working and saves its other settings as before. No migration.
- An organization with both a working key at its own address and Claude accounts in the pool changes: its bots used the
  accounts first and now use the key, which is billed. To use the accounts, switch the key off or remove its address.
- The path is not compared, so two tenants of one gateway that differ only in the path count as the same server.
- Two addresses for Claude in one runtime (accounts at Anthropic, key elsewhere) would need a second provider entry in
  the cell. Not built.
