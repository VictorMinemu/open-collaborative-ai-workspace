# ADR-0189 · Sending a WhatsApp from the private chat

**Status** Accepted. Refines point 8 of [ADR-0145](0145-personal-whatsapp.md) ("Sending is off by default and always
approved") and lets a yes typed under a `whatsapp.send` card answer it, as [ADR-0150](0150-permission-given-in-the-chat.md)
lets other kinds. The rest of ADR-0145 and ADR-0150 stands. A WhatsApp still always waits on its card.

**Date** 2026-12-30

## Context

A member asks their personal agent, in their private chat, to send or answer a WhatsApp: "tell the product group I am
late", "answer Ana that yes". Three things stopped it:

1. `allow_send` starts false. With it off, `reply` answered `draft_only` (`send_disabled`): the text went back to the
   chat, and nothing in the chat could turn sending on. The member had to find a switch in Settings.
2. To find "the product group" the agent read the chat list first, which taints the turn (ADR-0145 point 7). A yes in
   a tainted turn never answers a card, so the member always had to find and tap the card, even right after "yes".
3. `replyTo` was validated against the chat and then dropped: it never reached `proposePersonalSend`.

## Decision

1. **The chat is named by the member's words, found by the server.** `reply` takes `to`, the chat's name as the member
   wrote it, or a `chatRef` from an earlier read, never both. The API finds the chat among the chats the member allowed:
   the same name skeleton first, then a whole-word match. Several matches answer `several_chats`, none `no_chat_named`,
   a match only among chats that are not allowed `chat_not_allowed`. The answer never carries a name or a number. The
   model reads nothing to send, so the turn stays clean.
2. **Every message waits on its card.** The call never sends, whatever permission comes with it: `whatsapp.send` is not
   a chat-consent kind (`CONSENT_KINDS`), the plugin claims none for `ocw_whatsapp_draft`, and the call answers
   `card_posted`. The card shows the chat, the word "Group" for a group, every recipient warning and the text. It goes
   out when the member taps it, or says yes under it (point 3).
3. **A yes typed under the card (`answerable`).** The member's own fresh message in their private chat, in a live owner
   turn that read nothing from WhatsApp, may answer the one card waiting there (`ocw_approval_answer`), proved as every
   answer is (ADR-0150: author, conversation, freshness, one use). It counts only when all of these hold, else only the
   tap counts:
   - the card shows the whole text at once (`wholeOnCard`: 200 characters, 5 lines), always, so the member read every
     word they agree to;
   - no warning leaves doubt about who receives it: a name the other person chose (`self_named`), a group whose name
     changed (`name_changed`), a name another chat shares (`same_name`);
   - a group (whose name its members set, `group_named`, always warned on its card) is one the member chose among the
     chats the agent may use (scope `chosen`, allowed), or one they already sent to once from a card. With scope `all`
     and no earlier send, only the tap counts;
   - no message with the same text to the same chat is queued, attempting or of unknown outcome in the last 24 hours:
     something that may already have gone out is never sent again on words.

   The only change in `approval/` is the list of kinds whose waiting cards a yes may answer (`ANSWERED_KINDS`, the
   consent kinds plus `whatsapp.send`). `sameAction` binds every field `hashInput` binds except the proposal's
   identity, so a duplicate waiting card is closed when one is approved.
4. **Turning sending on happens on the card.** With sending off, `reply` keeps the draft on a card that turns sending
   on and sends it, marked `enable_send`. The hash binds that effect as it is when decided, and the card's view carries
   the hash of what it showed, so a press on a view that did not say it turns sending on is refused. Once approved, the
   message goes out only while sending is still on: turned off again on the page, nothing leaves. The agent tells the
   member ADR-0145's risk sentence (`WHATSAPP_RISK_SENTENCE`, the same words as the page) and the card shows it. The
   tap, or the member's yes under the card (point 3), turns it on through the same function the page's switch uses
   (`applySettings`), audited `messaging.personal_settings_changed` with the approval id, and the prepared message goes
   out without asking again. Nothing else turns it on: never the member's first request alone, never outside content.
5. **Default for new links: off, asked at first use.** A new link keeps `allow_send` false and the link flow is
   unchanged; existing links are unchanged. The first time the member asks for a send, the question comes with the
   message ready, in the chat, with the risk. Asking at link time would ask before the member wants to send anything,
   and turning it on silently would hide the risk.
6. **Several chats, corrections and outcomes.** One call and one card per chat. The same text to the same chat in one
   turn is one draft; asked again after it was approved, the answer says so and the agent never sends it again. A newer
   draft to the same chat in the same conversation replaces the older waiting one (its card closes, its text is
   erased). An unknown result is never retried.
7. **Replies are new messages.** `replyTo` must still be a readable message of that chat; the reply goes to the chat as
   a new message and the answer says so. Quoting needs, per stored message, the WhatsApp message id and, in groups, the
   author's WhatsApp id. ADR-0145 keeps only an HMAC of the author, so quoting is left to a later decision.
8. **Plugins from before this ADR.** They parse the draft answer with their own contract: no new status, and every
   sentence at most 300 characters. Every sentence the API can put there is checked against that limit
   (`personal-whatsapp.test.ts`).

## Consequences

- The ordinary request ("send X to the product group") is one call with no read, one card, and one yes or one tap.
  With sending off it is the same card with the risk, decided once.
- Outside content never approves a send, adds a recipient or turns sending on. Reading WhatsApp still taints the turn.
  Recipient warnings still count, nothing unattended sends, and `messaging.personal` and the limits still rule.
- A migration adds `messaging_personal_drafts.enable_send` (boolean, false on every existing row).
- Every draft still carries the "drafted after reading WhatsApp messages" notice, as ADR-0145's follow-up rule says.
- Not built: sending without a card (a later decision), attachments and voice notes (a send of a file needs the
  storage → API → worker path of ADR-0167, a sealed media upload per send and a card that shows the file: about 3 to 4
  days with tests; a voice note adds recording or speech synthesis on top, about 2 more), quoting (point 7, about 2 days
  plus the data decision), and turning sending on from the chat without a message to send (the page's switch stays the
  way).
