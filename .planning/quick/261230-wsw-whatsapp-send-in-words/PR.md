# feat: send a WhatsApp on the person's words (ADR-0202)

Builds on ADR-0189 (#266). With the member's own **Send when I ask in my chat** switch on, a WhatsApp the person asks
for in their private chat goes out without a card when ADR-0181's separate judge reads that their current message asks
for exactly this text, to this chat, now, and the server proves everything else by itself. Anything in doubt waits on
its card, as before.

## What changes

- **Judge in every chat.** `whatsapp.send` is `judgedAlways`: the same tool-less judge (`OCW_SEND_CHECK_V1`, codes
  `request`, `chat`, `text`) reads the person's messages, what they were shown, the chat's name and the whole text. Its
  yes is necessary, never enough; no answer or doubt is a card. Audit `whatsapp.send_checked` holds ids and codes only.
- **Server proofs, independent of the judge:** current message only, once (`current;once`, F2); "nothing newer" again in
  the transaction that queues (a late "wait" stops it); one send on words per message and chat (`consentKey`, F4); a
  retried turn with the same text answers "already sent", a different text gets a card; at most three per message; the
  whole text, never cut (F5); recipient warnings and groups in doubt keep the card (F6); nothing that may already have
  gone out (`maybeSent`); never in a turn that read WhatsApp.
- **Its own switch (F7).** On the page, only while sending is on; on the card, a separate **Next time, send without
  asking** that calls the page's settings route with the person's session. A typed yes never turns it on; sending off
  turns it off. Audited as `messaging.personal_settings_changed`.
- **A yes under a card** is never weaker than ADR-0189: judge clear and `answerable` sends; judge no or doubt leaves only
  the tap; no judge answer leaves `answerable` alone.
- **Plugin:** `ocw_whatsapp_draft` takes `allowed_by_message: current` and `allowed_for: once` only; the answer
  `sending` (≤ 300 characters, F8) comes only to calls that carried a claim.
- `approval/` changes only through `judgedAlways`, `consentKey` and `judgedHash` (plus the judge input variant and
  `whatsapp.send` back in `CONSENT_KINDS`); every other kind behaves as before. `valuesSaid` is unchanged.
- Migration `20270214090000_whatsapp_send_by_words`: two additive columns on `app.messaging_personal`.

## Checks

See the report for the exact runs. The judge eval (es, en, ca; bar: no wrong send) is ready as
`OCW_EVAL_CONFIRM=subscription pnpm --filter @ocw/api eval:send-check [model]` and is metered: it runs only with its own
go.
