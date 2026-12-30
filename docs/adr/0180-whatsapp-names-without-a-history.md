# ADR-0180 · WhatsApp names without a history, and a reason when it is missing

**Status** Accepted. Extends [ADR-0145](0145-personal-whatsapp.md) and [ADR-0170](0170-whatsapp-history-by-the-path-the-phone-announced.md),
which are not changed.

**Date** 2026-12-29

## Context

A member linked again with ADR-0170 in place. The link was connected and synced, and still had no chats. The server could
not say why: the release tells only its logger, which is silent because its lines carry numbers, chat ids and keys.

Run against the pinned release, three things were lost without a trace:

- A history notice the worker refuses for its type, size or path.
- A history that was downloaded but is damaged.
- A phone that sends no notice. The release waits 20 seconds and goes on.

Without a history the member has nothing to choose, so the agent can read nothing, not even new messages. WhatsApp sends
the first history once. The release did not ask for the contacts either, and the transport would have refused them: it
knows one path shape (`/mms/md-app-state/…`), a guess like the one ADR-0170 replaced.

## Decision

1. **Names without a history.** When a pairing gets no history (it was refused, could not be read, or did not come 45
   seconds after the worker drained), the worker asks WhatsApp for the names: the account's synced contacts (only the
   collection `critical_unblock_low`) and the groups the member is in. They fill the chat list like the names of a history,
   under the same rules (ADR-0145): owner only, nothing allowed until the member chooses it, no number shown, no message,
   picture, description or participant kept. The history stays "unavailable".
2. **An existing link repairs itself.** While a link has no contact name or group subject, each sync tells the worker to
   ask. Nobody has to link again.
3. **The exact path, again.** A download of names passes only by the path in WhatsApp's own answer for that collection, and
   only while the worker is asking. Same host. No pattern is added.
4. **Where a collection stands is kept in memory.** It grows with the contacts, past what the key store takes in one value,
   and a refused write ends the link.
5. **A reason in fixed words.** The worker counts what it saw (notices by type, refusals, failures, messages that could not
   be decrypted, names found) and the window's audit keeps the counts. The logger recognises four reviewed sentences of the
   release and passes on a word, never a line. A test fails when a new release changes those sentences.
6. **One lost part does not end the wait.** The pairing keeps its five minutes for the rest of the history.

## Consequences

- The list can hold contacts the member never wrote to. They have no last activity and sort last.
- Without a history, reading starts with the messages that arrive after a chat is chosen.
- What stopped the history of that phone is not known yet. The next pairing leaves the reason in its audit.
- Checked with the pinned release and a local server, not with a real phone.
