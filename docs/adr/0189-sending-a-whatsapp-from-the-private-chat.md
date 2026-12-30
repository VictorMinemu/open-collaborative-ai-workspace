# ADR-0189 · Sending a WhatsApp from the private chat

**Status** Accepted. Refines point 8 of [ADR-0145](0145-personal-whatsapp.md) ("Sending is off by default and always
approved") and brings `whatsapp.send` under [ADR-0150](0150-permission-given-in-the-chat.md). The rest of ADR-0145 and
ADR-0150 stands.

**Date** 2026-12-30

## Context

A member asks their personal agent, in their private chat, to send or answer a WhatsApp: "tell the product group I am
late", "answer Ana that yes". Three things stopped it:

1. `allow_send` starts false. With it off, `reply` answered `draft_only` (`send_disabled`): the text went back to the
   chat, and nothing in the chat could turn sending on. The member had to find a switch in Settings.
2. `whatsapp.send` declared no `needsCard`, `answerable` or `sameAction` and was not in the chat-consent kinds, so the
   member's own words never approved it: every send waited on a card, even right after "send it".
3. `replyTo` was validated against the chat and then dropped: it never reached `proposePersonalSend`.

There is also a reading trap. To send to "the product group" the agent read the chat list first, which taints the turn
(ADR-0145 point 7), and a tainted turn always shows a card. The normal case therefore never benefited from consent.

## Decision

1. **The chat is named by the member's words, found by the server.** `reply` takes `to`, the chat's name as the member
   wrote it, or a `chatRef` from an earlier read, never both. The API finds the chat among the chats the member allowed:
   the same name skeleton first, then a whole-word match. Several matches answer `several_chats`, none `no_chat_named`,
   a match only among chats that are not allowed `chat_not_allowed`. The answer never carries a name or a number. The
   model reads nothing to send, so the turn stays clean and consent can apply.
2. **The member's words approve one send (ADR-0150).** `whatsapp.send` joins the consent kinds. The model decides what
   the member meant, including when it wrote the words ("saying that…"). The server proves, as for every kind: the
   member's own fresh message in their private chat, a live owner turn (never an automation or follow-up run), one use
   per message and action, the org switch `messaging.personal` and the limits. The destination must be the chat's whole
   name, in the consent message itself or in what the agent showed just before it (`saidNow`), and only where no other
   chat of the link answers to it. A first name, a part of a group's name, a name without a letter or a name said in an
   earlier message does not count; the card settles it with one tap. The person's own address is not part of "this
   message".

   Where that name appears, the rule fails closed (`messaging/name-alone.ts`, through the `namedAlone` hook, so other
   kinds are unchanged): emphasis marks (`* _ ~` and backticks) are dropped first, and every place the name appears, in
   every text of that evidence, must stand alone, else the card waits. A side stands alone at a known end: the text's
   edge, a line break, or only `, . ! ? : ;`, closing brackets (and `¿ ¡` before it), but never a full stop after a
   one-letter word ("J. García" is an initial). Plain spaces and a word stand alone only when the name is written in its
   own case and starts with a capital, the word beside it starts with a small letter, and no capitalised word stands
   between it and the next end, after it or before it (the first word of a sentence aside). So "María José", "Ana
   García", "José-Luis", "O'Neill", "Ana de la Torre", "**Ana** García", "ana garcía" or a script without case beside
   other words never name "José", "García", "Ana" or "Ana García": only the card does. The price is accepted: a message
   with another capitalised word in the same sentence ("Mándale un WhatsApp a Bea Ruiz…", "a Bea Ruiz y a Leo…") shows
   the card, and so does a name the member writes in small letters. No word list, phrase or per-language rule decides
   anything. After outside content reached the chat earlier, the text itself must stand in the same evidence (the
   consent message, or what the agent showed just before it), else the card waits: what the agent read cannot write the
   message the person's words then send.
3. **Some sends always keep the card (`needsCard`).** Turning sending on; a name the other person chose (`self_named`),
   a group whose name changed (`name_changed`) or a name another chat shares (`same_name`); a name that is part of
   another chat's name ("Ana" and "Ana María"); and the same text to the same chat whose earlier send is still queued,
   attempting or unknown in the last 24 hours. A group's name alone (`group_named`) is a warning on the card, not a
   reason for it.
4. **`answerable` and `sameAction`.** A yes in the chat may answer a waiting `whatsapp.send` card only without a
   doubtful recipient and without a possible earlier send; after outside content, only when the whole text fits on the
   card (200 characters, 5 lines), so the member read every word. A turn that read WhatsApp keeps the card. `sameAction`
   binds every field `hashInput` binds except the proposal's identity, so a duplicate waiting card is closed when one is
   approved.
5. **Turning sending on happens on the message.** With sending off, `reply` keeps the draft on a card that turns sending
   on and sends it, marked `enable_send`. The hash binds that effect as it is when decided, and the card's view carries
   the hash of what it showed, so a press on a view that did not say it turns sending on is refused. Once approved, the
   message goes out only while sending is still on: turned off again on the page, nothing leaves. The agent tells the
   member ADR-0145's risk sentence (`WHATSAPP_RISK_SENTENCE`, the same words as the page) and the card shows it. A tap
   on the card, or the member's own yes through `ocw_approval_answer`, turns it on through the same function the page's
   switch uses (`applySettings`), audited `messaging.personal_settings_changed` with the approval id, and the prepared
   message goes out without asking again. Nothing else turns it on: never the member's first request alone, never
   outside content.
6. **Default for new links: off, asked at first use.** A new link keeps `allow_send` false and the link flow is
   unchanged; existing links are unchanged. The first time the member asks for a send, the question comes with the
   message ready, in the chat, with the risk. Asking at link time would ask before the member wants to send anything,
   and turning it on silently would hide the risk.
7. **Several chats, corrections and outcomes.** One call per chat; one message may approve each of them. The same text
   to the same chat in one turn is one send. A newer draft to the same chat in the same conversation replaces the older
   waiting one (its card closes, its text is erased). The answer says `sending` (approved, going out; the card tells
   sent, not sent or not confirmed) or `card_posted`; the agent never sends the same message again, and an unknown
   result is never retried.
8. **Replies are new messages.** `replyTo` must still be a readable message of that chat; the reply goes to the chat as
   a new message and the answer says so. Quoting needs, per stored message, the WhatsApp message id and, in groups, the
   author's WhatsApp id. ADR-0145 keeps only an HMAC of the author, so quoting is left to a later decision.

## Consequences

- The ordinary request ("send X to the product group") is one call, no read and no card, when the chat's name is
  unambiguous and sending is on. With sending off it is one card with the risk, decided once.
- Outside content never approves a send, adds a recipient or turns sending on. Reading WhatsApp still taints the turn.
  Recipient warnings still count, nothing unattended sends, and `messaging.personal` and the limits still rule.
- A migration adds `messaging_personal_drafts.enable_send` (boolean, false on every existing row).
- Every draft still carries the "drafted after reading WhatsApp messages" notice, as ADR-0145's follow-up rule says.
- Not built: attachments and voice notes (a send of a file needs the storage → API → worker path of ADR-0167, a sealed
  media upload per send and a card that shows the file: about 3 to 4 days with tests; a voice note adds recording or
  speech synthesis on top, about 2 more), quoting (point 8, about 2 days plus the data decision), and turning sending
  on from the chat without a message to send (the page's switch stays the way).
