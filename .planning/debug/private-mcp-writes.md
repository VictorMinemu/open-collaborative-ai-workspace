---
status: resolved
trigger: "Outlook appears connected but the assistant cannot offer draft or send."
created: 2026-12-23
updated: 2026-12-23
---

## Evidence

Two regression tests reproduced the missing tools before the change. The OAuth
fixture omitted create_record and the hosted mailbox omitted GMAIL_SEND_EMAIL.
The private defaults kept only reads. The cell name filter independently blocked
provider operations containing send or message.

## Resolution

Apply ADR-0118 to private receipts and recheck access on every invocation.
The tests cover an Outlook-style write-only catalog, a misleading read-only
annotation, an approved fake mail call, and disabling and restoring a tool.
No live mailbox was accessed.
