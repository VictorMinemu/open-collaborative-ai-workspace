---
status: resolved
trigger: "Outlook connected in the chat, but the agent only has Gmail tools; several accounts of the same provider."
created: 2026-12-29
updated: 2026-12-29
---

## Reproduction

`apps/api/src/modules/connectors/advanced/outlook-accounts.int.test.ts`, real PostgreSQL and Redis with the fake
provider. Connect one Outlook in the chat: its tools are offered. Then either connect a second one whose session does
not answer, or let the second one expire. Before the fix both cases left the next turn with no Outlook tool at all.

## Cause

1. `probeFailure` set the shared server to `error` whenever one account's listing failed, although other accounts had
   already filled its catalog. Turn policy only offers `ready` servers.
2. `connectedTools` required every account of the service to be connected and to hold a receipt of this assistant.

Discarded: the tool limit of a turn (connector tools take no provider slot) and a new chat being needed (the sign-in
already starts a new turn in the same chat, with its tools computed again).

## Missing 2FA notice

Not caused by OCW. The sign-in and its second step happen on Microsoft's own page, and OCW neither sends nor sees that
notice. No code path touches it.

## Resolution

ADR-0166. Production was not read. How to confirm the cause there is in the quick task's summary.
