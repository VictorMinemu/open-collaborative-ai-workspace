---
status: complete
---
# 261229-wnh: a linked WhatsApp lists the chats even when the phone sends no history

**Seen** in production with v0.7.10: linked again, connected and synced, no chats, and nothing on the server to say why.

**Found** with the pinned release: a refused notice, a damaged download and a phone that sends nothing were all silent. The
contacts were never asked for, and the transport would have refused their path. Which of these happened to that phone is
not known.

**Changed** (ADR-0180)
- Worker: without a history it reads the contact and group names. Counts of fixed words say what happened.
- API: a link without names asks for them at each sync, so an existing link needs no new pairing. A lost part of the history
  no longer ends the wait. The window audit has `trace`.

**Checked**
- New worker tests run the pinned release against a local media server, with an encrypted contact list as WhatsApp keeps it
  (1,500 contacts in one of them). The silent cases failed first.
- Worker and messaging contract: 81 passed. Messaging and WhatsApp integration: 192 passed in 50 files. Types, Biome and
  Semgrep clean. `pnpm verify` was not run.

**Not checked**: a real phone.

**Deploy**: the messaging worker and the API together (`start` has a new field the old worker refuses).
