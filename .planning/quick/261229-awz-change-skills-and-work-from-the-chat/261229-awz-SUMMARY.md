---
quick_id: 261229-awz
status: complete
date: 2026-12-29
adr: 0160
migration: none
---

# Skills and Work Zone from the chat

"Don't write posts like this, write them like these" changes the skill at once, with a receipt and Undo. Work Zone runs
behind the chat: the assistant tells how a session ended, failed or what it asks, and the person answers there.

## Cause

The assistant never saw a skill's id, an update replaced the whole folder, and a team or catalog skill was a dead end.
A session it started had no link back to the chat: only sessions of a bot with its own Work Zone profile reported.

## What was built

- **contracts** skill `changes` and `undo`, `mayUndo` and `undone` in the card view, `answer_approval` of a session.
- **api** `skills/changes.ts` (find the skill in effect, apply the change, copy, restore), the Undo route, saved drafts
  out of the daily limit.
- **api** `work-session/chat-follow.ts`, wakes for followed sessions, the one-session read on a wake, `answer_approval`
  in `session-control.ts`.
- **api** `approval`: `consentText` of a kind, `exactlyShown` and "now" evidence. Beside `said` (ADR-0161).
- **openclaw-channel** tool parameters, guidance, wake text and consent evaluation cases.
- **web** receipt with Undo, live session card, review of a session's request.

## Known limits

- A person's own copy of a team skill does not get the team's later improvements.
- A request that the runtime shortened, or that the assistant paraphrased, costs one card.
- The API recognises a shortened request by the marks today's runtimes leave.
- A masked request, or one about a path outside the project, is allowed only in the session.
- The API comes before the plugin.
