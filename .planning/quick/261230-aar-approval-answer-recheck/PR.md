fix(api): a person's message approves only while it is still their last word (ADR-0150)

Merge after v0.8.3, behind #266.

## What changes

ADR-0150 lets the person's own message stand for the tap on a card: a written yes under a waiting card, the
message's own permission for a server-applied action, and a tool call's chat permission. Each route proved the message
(it is theirs, current, and nothing newer from them) **before** the decision took the chat's stream lock. A message they
posted in that gap, such as "wait", committed unseen, and the action went ahead anyway.

`decide` now proves the claimed message again once it holds the chat's lock (`lockDecisionStreams`), before it
approves anything. That one point covers every route that approves with a message (`answerWaiting`, `decideWith` for
the request and pending paths, and through it the tool-call chat permission). If the person wrote again, the card keeps
waiting: the written yes answers `message` and the permission reports `card;message`. A refusal is never held back.

- No migration, no ADR, no prompt change.
- The proof carries its own claim (`ConsentProof.claim`), so the second proof is the same check as the first.

## Tests

`apps/api/src/modules/approval/chat-consent-apply.int.test.ts`, "the person's last word":

- A written yes and the message's own permission, each crossed with a real post through the chat route. The post
  commits after the proof and before the lock, and the card keeps waiting. Both are red without the fix.
- The post and the decision reach the chat's lock in both orders. Neither deadlocks: the post waits on the stream behind
  the decision, or the decision behind it. When the post goes first, the decision sees the post and refuses.
- A yes to two cards approves both in a chat no outside content reached. Once outside content reached the chat, it
  approves neither (`answersOnly`).
- Mutations: without the second proof, 3 tests fail. With the second proof but without taking the lock first, the
  post-first case fails.

It also adds Work Zone start check eval cases (ADR-0181) in a tests-only commit: doubt, a condition, a refusal and a
question to the assistant, in Spanish, English and Catalan. The judge's prompt is unchanged.
