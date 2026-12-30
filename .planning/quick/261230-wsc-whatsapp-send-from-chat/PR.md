# feat: send a WhatsApp asked for in the private chat (ADR-0189)

## Why

A member who asks their personal agent "tell the product group I'm late" got a draft back and nothing sent:

1. `allow_send` starts false, and with it off `reply` answered `draft_only` / `send_disabled`. Nothing in the chat could
   turn sending on.
2. `whatsapp.send` declared no `needsCard` / `answerable` / `sameAction` and was not a chat-consent kind, so the
   member's own words never approved a send (ADR-0150).
3. `replyTo` was validated and then dropped before `proposePersonalSend`.

On top of that, finding "the product group" meant reading the chat list, which taints the turn and always leaves a card.

## What changes

- **`reply` takes `to`**, the chat's name as the member wrote it (or a `chatRef`, never both). The API finds it among
  the allowed chats: same name skeleton first, then a whole-word match; several → `several_chats`, none →
  `no_chat_named`. Nothing is read, so the turn stays clean. No names or numbers in any answer.
- **Chat consent for `whatsapp.send`, by whole name only.** The model judges what the member meant (also when it
  writes the text). The server proves author, private chat, freshness, live owner turn and one use, and, for the
  recipient, guesses nothing: no card only when (1) the agent's `to` is the chat's whole name (with a letter, and no
  `no_chat_named` or `several_chats` lookup earlier in the turn), (2) no other chat of
  the link (allowed or not, shown or not) has a name that holds it or is it, and (3) that whole name is in the consent
  message itself or in what the agent showed just before it (`saidNow`). Both sides folded the same way (NFKD, marks
  dropped, lower case, words). Everything else ("mi madre", a first name, a `chatRef`) gets the one-tap card. After
  outside content the text must stand in that same evidence too (`keeps`). `needsCard` keeps the card for turning
  sending on, doubtful recipients (`self_named`, `name_changed`, `same_name`), condition 2 and a text whose earlier
  send is still in flight or unknown. `answerable` lets a yes answer a waiting card only without those doubts and, after outside
  content, only when the whole text fits on the card. `sameAction` binds every hashed field but the proposal identity.
- **Send time.** An approved draft that turned sending on goes out only while sending is still on; the hash binds the
  live turn-on effect and the card's view carries the hash of what it showed.
- **Sending off.** `reply` keeps the draft on a card that turns sending on and sends (`enable_send`, bound into the
  hash). The agent is given ADR-0145's risk sentence and the card shows it with "Turn on sending and send". The tap, or
  the member's yes through `ocw_approval_answer`, turns sending on through the page switch's own function
  (`applySettings`), audited with the approval id, then queues the send without asking again.
- **Default for new links:** unchanged (off). The question comes at first use, in the chat, with the message ready and
  the risk shown. Existing links are unchanged.
- **Several chats and corrections:** one call per chat, one message may approve each. The same text to the same chat in
  one turn is one send; a newer draft to the same chat in the same conversation replaces the waiting one. The answer
  says `sending` or `card_posted`; the card tells sent, not sent or not confirmed. Unknown results are never retried.
- **Replies** go as a new message in that chat and the answer says so; quoting is left out (see below).
- Plugin: `ocw_whatsapp_draft` takes the chat-permission fields, the `to` parameter, a guidance line and a
  WhatsApp-specific card reason. Web: the send card shows the turn-on note and button.
- Migration `20270209090000_whatsapp_send_from_chat` (after ADR-0190's `20270207100000`):
  `messaging_personal_drafts.enable_send boolean not null default false` (additive).
- ADR-0189 refines ADR-0145 point 8; AGENTS.md rows updated in place.

## Must still hold (tested)

Outside content never consents, adds a recipient or turns sending on; a stale message, a different chat than the one
named, a second use, an automation turn and the org switch off all refuse; a read in the turn keeps the card; an
unknown earlier send keeps the card; recipient warnings still count.

## Left out

- Quoting a message: needs the WhatsApp message id and, in groups, the author's WhatsApp id per stored message, which
  ADR-0145 keeps only as an HMAC. About 2 days plus that data decision.
- Attachments: about 3–4 days (storage → API → worker path, sealed media per send, a card that shows the file).
  Voice notes: about 2 more on top.
- Turning sending on from the chat with no message to send (the page's switch stays the way).
- Every draft still carries the "drafted after reading WhatsApp messages" notice (ADR-0145 rule).

## Verification

Local only (no CI): focused unit (contracts, plugin, web), focused integration (consent, send, draft route, scope,
isolation, approval chat consent, migration order, upgrade), typecheck of the touched workspaces, Biome, guard.
