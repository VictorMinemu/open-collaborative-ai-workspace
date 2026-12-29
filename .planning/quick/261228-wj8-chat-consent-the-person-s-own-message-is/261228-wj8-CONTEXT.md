# Quick task 261228-wj8: chat consent — Context

**Source:** product review 2026-12-28, point 14 (top priority). Discussion decided by the owner thread (COORDINATION rule 9: choose the recommended option and document it).

## Boundary
Permission a person writes to their own personal agent is the approval. The agent's model judges whether it was given; the server proves who wrote it, where and when, and what it may cover. Everything still goes through `approvals.request` / `decide`.

## Decisions
- **D-01** The model names the message (`current` or an id from the history) and the breadth (`once`, `ongoing`). No keyword or regex ever judges consent.
- **D-02** The server accepts a message only if it is the turn human's own, typed in a signed-in app session, in this conversation, not deleted, not platform/agent/forwarded, with text of its own outside quotes, at most 24 h old. `once` = their latest message. At most 20 actions per message.
- **D-03** Only a live turn with a person present, in the private chat of a personal agent, for its owner. Automations, tasks, helpers, consults, wakes and webhooks are unchanged.
- **D-04** Consent replaces only OCW's default confirmation. Admin and personal "always ask" rules, independent reviewers, schedules and other approvers keep their card.
- **D-05** Payments, access changes, credentials, unrestricted modes and sandbox commands after a sign-in always show the card. Deleting needs `once`.
- **D-06** After outside content: a tool call runs only if every recipient or destination was written by the person, shown in the agent message they answered, or belongs to someone they named and OCW already knows. A stored proposal (`server_apply`) always shows its card.
- **D-07** "Yes" to a waiting card decides exactly that frozen action through `decide()`; refused on a turn that has itself read outside content.
- **D-08** The receipt is the approval's own card, in its final state, drawn as one quiet line that links to the message.
- **D-09** Ids only in the audit. Consent is stored on the approval row (migration 20270110090000).

## Canonical refs
ADR-0023, 0026, 0060, 0067, 0125, 0129 (this task: 0150).
