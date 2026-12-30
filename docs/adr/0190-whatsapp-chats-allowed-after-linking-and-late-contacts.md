# ADR-0190 · WhatsApp chats allowed after linking, late contacts, and a truthful agent

**Status** Accepted. Refines [ADR-0145](0145-personal-whatsapp.md) and [ADR-0180](0180-whatsapp-names-without-a-history.md),
which are not changed.

**Date** 2026-12-30

## Context

A member allowed every chat. The agent saw about 340 chats, all of them groups, with no messages and no one-to-one
chats. It told the member to link again. They had already done that, and nothing changed. The window audits of two
links (counts only) showed four causes:

1. **Contacts that come late are lost.** The phone shares the key of the contact collection on its own schedule:
   minutes or hours after the link, or after a worker restart. Without the key, the pinned release (Baileys 7.1.0)
   blocks the collection and syncs it again only when the key arrives (`Socket/chats.js`). By then the worker had
   stopped watching and closed the path it allows. The API also counted a group's `subject` as a contact name, so a
   link with groups and no contacts was never asked again. One link had 759 contacts. The other had `contacts_failed`
   and none.
2. **History of chats allowed after linking is gone.** The phone sends the first history once per linked device. The
   worker kept only the chats in scope at that moment. A chat allowed later can be asked for older messages only from
   a known message of that chat (an anchor, `HISTORY_SYNC_ON_DEMAND`), and anchors lived only in worker memory. Under
   "all", one link sent 340 requests with no anchor. Each failed, two seconds apart, for about 11 minutes, and kept the
   window open.
3. **The audit did not say why messages were missing.** Messages were decrypted and then dropped with no count for
   the reason: out of scope, no text (voice notes, stickers), the member's own, or older than the history window.
   Audio and stickers were dropped entirely, so the agent said "no messages" when there were some. The trace was
   written only when the window closed.
4. **The agent invented the relink advice.** The read answer said nothing about the link's state, so the model
   guessed.

Neither link received a history notice (`no_notice`). Both saw messages that could not be decrypted (4 and 10). In the
pinned release, a message from the member's own phone that cannot be decrypted is never retried. It is acknowledged
as delivered (`messages-recv.js`, the retry is skipped for `category: 'peer'`). Those peer messages carry the history
notices and the app-state key shares. Our worker configuration does not suppress the notice: `syncFullHistory: false`
only turns off the full sync, and `shouldSyncHistoryMessage` accepts the bootstrap, recent and on-demand types.

## Decision

1. **Late contacts.** The worker keeps watching the contact collection for the whole session when the first read
   found no contacts. It allows only the exact path WhatsApp answers for that collection (the transport allow-list is
   unchanged). When the key arrives and the release syncs the collection again, the new names go out as chat names.
   The API asks for names again on every window until a chat has a name from the member's contacts (`contact`); a
   group's subject no longer counts.
2. **History of chats not chosen yet waits in worker memory.** History of chats outside the scope is held in the
   worker's memory, never written, bounded (20,000 messages, 8 MiB of text) and only for the session. When the member
   allows a chat, its held messages within the history window are released (newest first, 500 per chat), counted as
   `held` and `released`. A delete or edit applies to the held copy too. Deletes and edits are remembered (2,000 keys,
   1 MiB) so that a history page that comes later never brings the old text back. This applies whether the chat is
   allowed or held. ADR-0145's rule stands: nothing from a chat the member has not allowed is stored or leaves the
   worker. The link screen tells the member this before they link.
3. **Anchors without text, sealed per chat.** For each chat, the worker sends the API its newest message key (chat,
   id, own flag, time; never text) in an `anchors` frame. The API stores it sealed per chat
   (`messaging_personal_chats.anchor_id`, migration `20270207100000`), keeps only the newest, and deletes it with the
   chat. The history request asks only chats that have a stored anchor, at most 50, the most recently active first,
   starting below that anchor. Allowed chats without an anchor send no request and set the history to "unavailable"
   at once. The anchor message itself is not returned (WhatsApp returns older messages only). It is the newest
   message, which the member reads from live traffic.
4. **Kinds without text.** Voice notes (`audio`), stickers and other items (contacts, places, polls, events) are kept
   by kind with empty text. The read answer carries the kind.
5. **Counts of why.** The trace now counts `kept`, `out_of_scope`, `before_window`, `own`, `no_text`, `held`,
   `released`, `anchors` and the undecrypted kinds (`undecrypted_phone`, `undecrypted_group`, `undecrypted_direct`,
   `undecrypted_session`). While a window is open, an audit `messaging.personal_window_progress` with the same
   cumulative counts is written at most once a minute. The closing audit is unchanged.
6. **The agent says what is true.** The read answer carries the link's status, built from rows and never from message
   text: the oldest message it can read, the history state, the history days, and whether contact names have arrived.
   The plugin turns these into fixed sentences outside the untrusted envelope. One sentence always says that linking
   again does not bring older messages back.
7. **Mixed versions.** The API's personal `start` frame carries `frames: 2`. A worker started by an older API (during
   a deploy that rebuilds the image under the same tag) sends no anchors, no new kinds and no new trace words. A plugin
   that reads every kind and the status sends `x-ocw-whatsapp-view: 2`. Without that header, the API answers in the
   older shape: the new kinds become `file` with empty text, and there is no status.

## Options considered for history

- **Ask scope and period before linking.** This is already the flow (the link card takes the scope and history
  period before pairing). It does not cover a chat chosen later.
- **Text-free anchors.** Chosen. They allow on-demand history after restarts, store no message content, and are sealed
  like the chat address.
- **Keep the not-chosen history encrypted on the server for a while.** Rejected. It would store text of chats the
  member has not allowed, which ADR-0145 forbids. Changing that would need a new decision and on-screen consent.

## Consequences

- Existing links repair their contacts without linking again: each window asks for the names, and a key that arrives
  later is used.
- Older history comes only for chats with an anchor. A chat gets one the first time any message of it is seen (history
  or live). Chats with no message since the link stay "unavailable" until one arrives.
- A new first history needs a new pairing, because WhatsApp sends it once per device. It still will not come if the
  phone's own messages cannot be decrypted (the pinned release does not retry them). `undecrypted_phone` makes that
  visible on the next pairing, and the agent never promises it.
- The held history uses worker memory for the session only. Its bounds hold for a member with many chats.
