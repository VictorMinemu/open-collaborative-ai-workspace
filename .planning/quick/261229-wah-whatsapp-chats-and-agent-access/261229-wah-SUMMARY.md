# 261229-wah: a linked WhatsApp shows its chats, and the agent may read them

**Seen** in production: WhatsApp linked, "connected" and "synced", with no chats. The agent said that the workspace policy
blocked its access to WhatsApp.

**Causes**
- No chats: the transport refused the regional media host and part of the history paths, and more than about 500 contacts
  broke the key write (ADR-0170).
- Agent blocked: `ocw_whatsapp_read` and `ocw_whatsapp_draft` were missing from the cell's list of tools decided by their
  own routes. The gate asked `/tool-calls`, which does not know them and answers `policy_changed`. It failed for everyone.

**Changed**
- Worker: ADR-0170.
- Cell plugin: both tools go to their own routes. A draft after a read does too (the route claims it with outside content,
  and only the owner's tap sends). A test now checks every turn-scoped tool for the same gap.
- API: a pairing waits up to five minutes for the first history and marks it unavailable when none came.
- Web: the chat list says that WhatsApp did not send the chats and how to try again.

**Checked**
- New tests failed first. The worker tests run the pinned release against a local media server.
- Worker, cell plugin and web messaging suites: 1,892 passed. Personal WhatsApp, key store and WhatsApp integration suites:
  112 passed (one test matched "600" inside a random id; its pattern is fixed). Types and Biome clean.

**Not checked**: a real phone. Members linked before this must disconnect and link again.

**Deploy**: the messaging worker, the API, the web and the OpenClaw cell image.
