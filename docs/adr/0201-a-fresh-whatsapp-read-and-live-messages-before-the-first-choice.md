# ADR-0201 · A fresh WhatsApp read, and live messages before the first choice

**Status** Accepted. Refines [ADR-0145](0145-personal-whatsapp.md), [ADR-0180](0180-whatsapp-names-without-a-history.md)
and [ADR-0190](0190-whatsapp-chats-allowed-after-linking-and-late-contacts.md); none of them is changed.

**Date** 2026-12-30

## Context

Two reports from v0.8.2. When the owner asked their agent "any new message?", the call was refused with
`not_owner_turn`, because the owner's own chat did not offer `new` at all. When the agent did read, the answer was
empty. Between sync windows the worker is stopped, so WhatsApp queues new messages on the phone. The sync was requested
after the read, and never on a refusal, so the first answer could never contain them. Separately, someone who wrote
between linking and choosing chats was lost: ADR-0190 holds history of chats not chosen yet, but drops live messages.

## Decision

1. **`new` in the owner's own chat.** The owner's turn offers `chats`, `new`, `read` and `search`. `new` returns the
   newest incoming messages of all allowed chats (optionally after `since`), with no cursors. Follow-up runs keep their
   cursors. An action the turn does not offer answers `action_unavailable`, which names the actions that work there, to
   a plugin that sends `x-ocw-whatsapp-view: 3`. Older plugins still get `not_owner_turn`. The tool description says
   which action works in which turn.
2. **A fresh read.** Before an owner's read on a link whose last finished sync is older than five minutes, the API opens
   the link's sync window, or joins one that is already open, and waits for the worker to drain. The wait lasts at most
   20 seconds, holds no transaction or turn lock, and is then checked again under the read's own lock. A burst of
   questions shares one window (the window's single key and the worker cap are unchanged). The plugin's HTTP timeout
   for this call is 35 seconds. The cell already allows longer tool calls: the browser call takes 65 seconds and the
   sandbox call 85. A Stop aborts the cell's request. The closed socket ends the wait at once, and nothing is read or
   claimed. The sync is also requested before every read and every refusal.
3. **The answer says how current it is.** View 3 adds `currentAt` (now, when the wait caught up, otherwise the last
   finished sync), `syncing`, `link` and the owner's `timeZone` when they set one. The plugin says the time in the
   owner's zone, and adds the date when it is not today there. Without a zone, it gives the full date-time with its
   zone for the agent to convert. While syncing, the agent is told never to say there are no messages. Linking again
   is advised only when the phone logged the link out or the link needs pairing again (ADR-0196).
4. **Live messages before the first choice.** The API starts a worker with `holdLive` only for a link whose chats were
   never chosen: first settings revision, scope `chosen`, no allowed chat. That worker holds the live messages of every
   chat in memory, as their sender left them. A delete or edit seen earlier is applied first, and a deleted one is never
   held. At the first scope frame, the chosen chats' messages are released and the rest are deleted (`discarded_live`).
   After that choice, a live message from a chat that is not allowed is dropped and counted (`out_of_scope`), as
   before. ADR-0190's held history keeps its own rule. Held live messages are never written to disk, logs, audit or
   trace (counts only). They are wiped when the window closes, on a disconnect and when the owner changes, because each
   of these ends the worker session.
5. **Counts, never content.** The ingest counts each drop by reason (`scope_none`, `no_chat`, `not_allowed`,
   `no_author`, `before_window`, `expired`, `revoked`) in the window audits. The worker counts `held_live`,
   `discarded_live` and `unpaired`, a direct message whose other id is unknown. These go only to an API that announced
   `frames: 3`. A denied call already records its action word in `bot.tool_call`.

## Consequences

- The first question after a quiet period takes up to 20 seconds longer, and it returns what WhatsApp had queued, or
  says up to when it is complete.
- Someone who writes between linking and the first choice of chats is not lost if the choice is made while that
  session runs. A choice made after the window closed finds nothing held: nothing was ever stored.
- A settings change or a relink before the first choice ends live holding for good. This is conservative, and needs no
  new column.
- **Mixed versions.** A worker image older than the API refuses a start with `frames: 3` or `holdLive`: its strict parse
  closes the wire before any frame. The worker announces no version, so the API reads such a close (within 5 s of the
  newer start, no frame, no close reason) as that refusal and not as a lost link. The lease is released as at a
  window's end, so a verified link is connected again (audit `messaging.whatsapp_closed`, reason `older_worker`). A
  pairing the member is watching still ends in attention, so they can try again at once. For ten minutes the API starts personal
  workers with the ADR-0190 frame (`frames: 2`, no `holdLive`). A read waiting on that window answers `syncing` with
  the last finished sync, never an error or "attention", and the next window works on the older image.
