---
quick_id: 261230-wsc
mode: quick-full
date: 2026-12-30
adr: 0189
branch: feat/whatsapp-send-from-chat
---

# A WhatsApp asked for in the private chat goes out

Planned and executed inline. Touches approvals (ADR-0150) and a setting that widens what the agent may do, so the plan is
written first and the refusals are tested before the code.

## What happened

The person asked their personal agent, in its private chat, to send a test message to a WhatsApp group. The agent found
the group and answered that nothing was sent "because WhatsApp sending is disabled", and stopped.

Root causes to confirm in the code:

1. `messaging_personal.allow_send` starts false. With it off, `ocw_whatsapp_draft` `reply` answers `draft_only` with the
   `send_disabled` sentence. Nothing in the chat can turn it on.
2. With it on, `whatsapp.send` is not in the approval service's `CONSENT_KINDS` and declares no `sameAction`,
   `needsCard` or `answerable`: the person's own words never count, the card is always needed. And the agent finds the
   chat by reading (`chats`), which taints the turn, so ADR-0150 would refuse the words anyway.
3. `replyTo` is checked in the `reply` action and then dropped: a reply goes out as a new message. The API cannot quote
   at all: it keeps only an HMAC of the WhatsApp message id and of a group sender's address, never the values the
   worker needs.

## Tasks

1. **Plan and failing tests** (`messaging/personal-send-consent.int.test.ts`, plugin and web unit tests).
2. **Contracts.** `reply` takes `to` (the chat's name as the person wrote it) or `chatRef`; refusals `no_chat_named`,
   `several_chats`; answer `sending`; `PersonalSendView.turnsOnSending`; `WHATSAPP_SEND_KIND` moves to contracts.
3. **The name is resolved by the API.** `to` is matched against the owner's allowed chats in the API (exact name first,
   then the one chat whose name contains it as whole words). Nothing from WhatsApp reaches the model, so the turn stays
   clean. Several or none: a fixed sentence with no names.
4. **`whatsapp.send` takes permission in the chat** (ADR-0150): in `CONSENT_KINDS`; `said` = the chat's name, whole or
   its first word, only the ways no other chat of the link also answers to; `needsCard` when sending is off, when a
   warning means real doubt (`same_name`, `name_changed`, `self_named`), when no way of the name is unique, or when the
   same text to the same chat may already have arrived; `answerable` = no such warning and, after outside content, the
   whole text on the card; `sameAction` = everything `hashInput` binds but the draft id.
5. **Sending off.** The draft is kept with `enable_send`, the card says it turns sending on and sends, with ADR-0145's
   risk sentence. The asking message never approves it (`needsCard`); a yes to that card, or a tap, approves it.
   `apply` turns sending on through `applySettings`, the function the page's switch uses (audited
   `messaging.personal_settings_changed`), then queues the one send.
6. **Natural use.** One call per chat (several destinations, 20 per message). A new draft to a chat replaces this agent's
   older waiting drafts to that chat from earlier turns (a correction). The same call again in one turn never makes a
   second send. The answer says sending, card or refused; the card shows sent, not sent or unconfirmed.
7. **Quoting** if it fits: seal the WhatsApp message id and the group sender's address per message at ingest (inline
   AES-GCM with the messaging key, AAD bound to organization, link, chat and message), bind `reply_to` into the hash,
   pass `quoted` in the permit, the worker quotes. Otherwise the answer says it goes as a new message, and the cost is
   reported.
8. **Plugin.** `ocw_whatsapp_draft` takes `allowed_by_message`; one guidance line; the tool's parameters gain `to`.
9. **Web.** The send card words a draft that turns sending on (risk sentence, button "Turn on sending and send").
10. **ADR-0189**, the AGENTS.md rows, PR draft.

## Must hold

- The model decides, the API proves. No word lists, phrases or per-chat cases.
- Outside content never grants permission, adds a recipient or turns sending on. A turn that read WhatsApp leaves a card.
- Recipient warnings still count. A send whose outcome is unknown is never resent. Nothing unattended sends.
- The organization switch, the `messaging.personal` grain, the chat scope and the pending cap still rule.
- New links keep sending off; existing links are unchanged.

## Verification

Focused: the new integration file, `personal-send.int.test.ts`, `personal-whatsapp.int.test.ts`,
`chat-consent*.int.test.ts`, contracts/plugin/web unit tests, typecheck, Biome on touched files, `pnpm guard` once.
