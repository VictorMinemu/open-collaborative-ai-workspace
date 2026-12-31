# 261230-rmi: a turn that is sent again is never dropped in silence

- A turn sent again carries the same UUID in other letter case: new text for Claude Code, the same id for the platform.
  The number of the delivery is the count of the prompt's `device_commands`, written under the session's lock and kept
  while the session lives. An id with n letters has 2^n writings; with none left the turn fails (`sent_too_often`) and
  says so.
- What a device sends is read back in `DeviceHub.readPromptIds`, before anything compares it. The daemon treats the id as
  opaque text and gets every mention of a turn (its own, the target of a steer or Stop, answers, receipts) in the writing
  of that delivery. The web never sees it.
- A steer that the CLI gives back is sent on by the adapter with a new uuid. Only this part needs an updated app.
- Red first: the real API, daemon, adapter and CLI with a fake model. `message-id.test.ts` goes red if a future CLI no
  longer compares ids as text; both tests are in the upgrade steps of `runtime-controls-inventory.md`.
- No ADR: it corrects ADR-0178, no decision changes. No migration.
- Known limit: a turn already hung does not go on by itself; closing and opening the app frees it.
