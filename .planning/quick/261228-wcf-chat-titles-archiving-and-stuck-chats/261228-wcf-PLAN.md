---
quick_id: 261228-wcf
mode: quick-full
date: 2026-12-28
must_haves:
  truths:
    - A company with only a "For bots" account gets its chats named and iconed.
    - A chat without a model keeps a readable title and is named later without anyone asking.
    - Archive is one tap on a row and in the header, desktop and mobile; Archived is always one tap away.
    - The agent's first chat is never archived.
    - After a restart, a sleep or a dead socket the open chat catches up without reloading.
    - A message written during the outage is delivered exactly once.
    - A lost turn ends as lost, frees the queue and can be tried again once.
    - Nobody reads "Request failed" during a deploy.
  artifacts:
    - docs/adr/0156-*.md
    - migration 20270113090000
---

# Chat titles, archiving and stuck chats

Three code commits, one per block, plus the GSD documents.

## Task 1 (block C): stuck chats

1. `realtime-client`: pong deadline, connect and token timeouts, `verifySession` on 4401/1008, re-subscribe after a
   transient refusal or an unanswered sub, `wake()`.
2. Gateway: an authorizer that throws answers `subscribe_failed`; a Redis subscriber reconnect closes the sockets (1012).
3. Desktop main: only 401 or another identity is 4401; a non-JSON proxy answer is unavailable.
4. Web: one "unavailable" error, request timeouts, refetch what failed on reconnect, a "Reconnecting…" pill, a
   message outbox for private chats, channels and threads.
5. Cell: `done` is retried for minutes. API: signs of life per turn, a sweep that ends lost turns, "Try again".

## Task 2 (block A): titles

1. Cell: `chat.title` command → `llm.complete` with the chat's agent → `POST /chat-titles/:conversationId/result`.
2. API: owner → pool → cell; keep the chat waiting instead of settling; bounded retry sweep, old chats included.
3. Account pool: warning and corrected option texts. ADR-0156.

## Task 3 (block B): archiving

1. API refuses to archive the first chat; the migration restores the ones already archived.
2. Row and header buttons, "Archived" entry with restore, pending view, search.

## Verification

Focused vitest per block, typecheck of touched packages, biome on touched files, one `pnpm guard`, browser proof on
desktop and mobile. `pnpm verify` is not run (coordination rule).
