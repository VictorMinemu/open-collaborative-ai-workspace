# Quick task 261228-wcf: chat titles, archiving and stuck chats — context

**Gathered:** 2026-12-28. Source: point 15 of the 2026-12-28 review, coordinated in waves (no plan approval, no push).

## Boundary

A. Chats named automatically with the accounts a company normally has. B. Archiving that people can find.
C. A chat never stays stuck after a deploy, a dead connection, a sleep or a lost turn.

## Decisions (locked)

- D-01 Title order: the owner's model, the organization's pool, then the chat's own agent through OpenClaw's
  `llm.complete` in the cell. No credential leaves its holder.
- D-02 No model: the title taken from the first message stays, and the chat is retried later. Never settled for good.
- D-03 Admin warning in Account pool when nothing can write titles; the option texts say what each account does.
- D-04 Archiving keeps ADR-0059's rules (any new message brings the chat back, nothing is deleted). One tap on the row
  and in the header, an always visible "Archived" entry, and the first chat (the DM) is never archived.
- D-05 Only a real 401 or a different session stops the realtime client. Everything else is retried.
- D-06 A message that did not reach the server waits in the tab and is sent once, in order, with its own
  `clientMessageId`. A refusal (4xx) stays "failed" as today.
- D-07 A turn whose cell gives no sign of life ends as lost, frees the queue and offers "Try again".
- D-08 ADR-0156 and one migration, `20270113090000`.

## Out of scope

Restructuring `DirectChatBody` (the onboarding branch owns that refactor), AGENTS/STATUS/STATE/ROADMAP, any server.
