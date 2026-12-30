# feat: send a WhatsApp asked for in the private chat, always on its card (ADR-0189)

## Why

A member who asks their personal agent "tell the product group I'm late" got a draft back and nothing sent:

1. `allow_send` starts false, and with it off `reply` answered `draft_only` / `send_disabled`. Nothing in the chat could
   turn sending on.
2. Finding "the product group" meant reading the chat list, which taints the turn: a yes to the card never counted, so
   the member always had to find and tap it.
3. `replyTo` was validated and then dropped before `proposePersonalSend`.

## What changes

- **`reply` takes `to`**, the chat's name as the member wrote it (or a `chatRef`, never both). The API finds it among
  the allowed chats: same name skeleton first, then a whole-word match; several → `several_chats`, none →
  `no_chat_named`. Nothing is read, so the turn stays clean. No names or numbers in any answer.
- **Every message waits on its card.** The call never sends, whatever permission comes with it: `whatsapp.send` is not
  a chat-consent kind, the plugin claims none for `ocw_whatsapp_draft`, and the answer is always `card_posted`. The
  card shows the chat, the word "Group" next to a group's name, the warnings and the text.
- **A yes typed under the card** (`answerable`, through `ocw_approval_answer`) counts only when the card shows the whole
  text (`wholeOnCard`, always), no warning leaves doubt about the recipient (`self_named`, `name_changed`,
  `same_name`), a group is one the member chose (scope `chosen`, allowed) or already sent to once from a card (scope
  `all` with no earlier send: tap only), and nothing with the same text to that chat may already have gone out. Else
  only the tap. The one change in `approval/` is `ANSWERED_KINDS` (the waiting cards a yes may answer: consent kinds
  plus `whatsapp.send`). `sameAction` binds every hashed field but the proposal identity, so a twin card closes.
- **Send time.** An approved draft that turned sending on goes out only while sending is still on; the hash binds the
  live turn-on effect and the card's view carries the hash of what it showed.
- **Sending off.** `reply` keeps the draft on a card that turns sending on and sends (`enable_send`, bound into the
  hash). The agent is given ADR-0145's risk sentence and the card shows it with "Turn on sending and send". The tap, or
  the member's yes under the card, turns sending on through the page switch's own function (`applySettings`), audited
  with the approval id, then queues the send without asking again.
- **Default for new links:** unchanged (off). The question comes at first use, in the chat, with the message ready and
  the risk shown. Existing links are unchanged.
- **Several chats and corrections:** one call and one card per chat. The same text to the same chat in one turn is one
  draft (asked again after it was approved, the answer says so); a newer draft to the same chat in the same
  conversation replaces the waiting one. Unknown results are never retried.
- **Replies** go as a new message in that chat and the answer says so; quoting is left out (see below).
- **Plugins from before this change** parse the answer with their own contract: no new status, every sentence ≤ 300
  characters (tested for every sentence the API can send).
- Plugin: `ocw_whatsapp_draft` takes `to` and a guidance line that says every message waits on its card; no
  chat-permission fields. Web: the send card shows "Group", the turn-on note and button.
- Migration `20270209090000_whatsapp_send_from_chat` (after ADR-0190's `20270207100000`):
  `messaging_personal_drafts.enable_send boolean not null default false` (additive).
- ADR-0189 refines ADR-0145 point 8; AGENTS.md rows updated in place.

## Must still hold (tested)

The call never sends, even with a consent claim; outside content never approves, adds a recipient or turns sending on;
a yes in a turn that read WhatsApp is refused; a long text, a doubtful recipient, a group under scope `all` never sent
to, and a text that may already have gone out all keep the tap; an automation turn and the org switch off refuse;
recipient warnings still count.

## Left out

- Sending without a card (a separate decision).
- Quoting a message: needs the WhatsApp message id and, in groups, the author's WhatsApp id per stored message, which
  ADR-0145 keeps only as an HMAC. About 2 days plus that data decision.
- Attachments: about 3–4 days (storage → API → worker path, sealed media per send, a card that shows the file).
  Voice notes: about 2 more on top.
- Turning sending on from the chat with no message to send (the page's switch stays the way).
- Every draft still carries the "drafted after reading WhatsApp messages" notice (ADR-0145 rule).

## Verification

Local only (no CI): focused unit (contracts, plugin, API sentences), web, focused integration (consent, send, draft
route, chat consent, chat-consent apply, isolation, migration order, upgrade), typecheck, Biome; one-line mutations of
each guard turn their tests red.
