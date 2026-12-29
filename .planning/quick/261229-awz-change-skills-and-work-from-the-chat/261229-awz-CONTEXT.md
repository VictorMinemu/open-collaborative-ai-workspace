# Quick task 261229-awz: change skills and work in Work Zone from the chat (meeting 2026-12-28, point 14b)

## Boundary
The person says it in the chat and it happens. Skills change by talking. Work Zone runs behind and reports back in the chat. A long task never blocks the conversation.

## Findings
- The agent never sees a skill id, so it could not update any skill. An update replaced every file. A team, company or catalog skill was a dead end. Nothing undid a saved change.
- A session started from a proposal, or prompted through `ocw_work_zone_control`, never told the chat anything: no end, no failure, no question. Only sessions of a bot with its own Work Zone profile did.
- A runtime permission request could only be answered in Work Zone (ADR-0129).
- The turn already ends after a start (ADR-0154), so the chat is free. What was missing is the state in the chat and the report.
- Runtimes have no question tool here (`AskUserQuestion` is off). A question is the text a turn ends with.

## Decisions (recommended option taken, no questions asked)
- D-1 `ocw_skill_draft` also takes `changes` (find and replace, or add) or `undo` for a skill named as listed. The API resolves the name among the person's effective skills, never the model. Other files and frontmatter stay.
- D-2 A skill of a team, the company, a colleague or the catalog is never changed. The person gets their own copy, with the same name and the change, that applies to them at once. A Required skill would still win, so it is refused with a clear sentence. Publishing for others keeps its review.
- D-3 The copy keeps the outside-content mark unless the source is trusted for that person.
- D-4 After outside content earlier in the chat, only what the change adds and removes is compared with the person's own words. In the turn that read it, a card.
- D-5 The receipt can be undone while the saved version is still the current one. Undo of an update goes back a version. Undo of a new skill or copy deletes it if nobody else has it.
- D-6 Saved drafts do not count on the 10 a day. One draft per turn stays.
- D-7 A session the personal agent started or prompted for its owner from their private chat is followed with a `bot_work_sessions` row. The session stays the person's (`started_by_agent_id` null), so the bot gains no control.
- D-8 Only what the agent asked for is reported: its prompt ended or failed, a permission is needed or the device went offline while it is pending. The person's own work in Work Zone makes no noise.
- D-9 The wake turn is offered `ocw_work_zone_read` only. It tells, it does not act.
- D-10 New change `answer_approval` (once or deny, never for the session): the person's words count only if they saw the exact request in the chat. Otherwise a card with it. Supersedes that sentence of ADR-0129.
- D-11 No migration.

## Limits kept
ADR-0085 and 0154 owner consent, shared skill review, scanner, outside-content mark, tenant isolation, permission mode never raised.
