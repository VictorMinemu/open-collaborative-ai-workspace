---
quick_id: 261228-swz
title: Work Zone runtime switch and child sessions
mode: full
branch: feat/work-zone-model-switch
adr: "0158"
migration: 20270118090000
---

# Goal

Point 13a of the 2026-12-28 review. A running Work Zone session moves between Codex and Claude Code without losing the
conversation. An agent in a session starts, follows and stops child sessions on either agent while its own conversation
stays available.

# Decisions

| # | Decision |
| --- | --- |
| D-01 | One session, one row. The switch changes `runtime`, never creates a second session. |
| D-02 | The change is held in `pending_runtime` while a turn runs and applied between turns; it never cuts a turn. |
| D-03 | The old process leaves through the retirement fence of 10-11 (`work_session_retirements`): late events are dropped and the new agent starts only after the device proves the teardown. No new Device Link frame. |
| D-04 | The new agent always gets a fresh thread and a history pack built by the API from the stored timeline, on the sent copy of the first prompt only. |
| D-05 | Policy, opt-in, cap, catalog, host consent and account are decided when asked and again when applied. The mode never rises. "Allow for the session" does not carry over. |
| D-06 | A bot's session, a private folder session and an unsent reviewed handoff do not switch. |
| D-07 | A child is an ordinary session made by `createWorkSession` as the author of the running turn, with `parent_session_id`. |
| D-08 | A child in Git works in its own worktree. A folder without Git is shared (ADR-0111). |
| D-09 | A child's result arrives as a queued prompt in the parent, marked with its source session. |

# Tasks

1. Contracts, schema and migration `20270118090000`.
2. API: switch, history pack, controls. Integration test first.
3. Web: picker, chip, timeline line. Desktop and phone captures.
4. Contracts, API and daemon for child sessions. Tests first.
5. Web: nested children, source card.
6. ADR-0158, focused checks, `pnpm guard`, independent review, summary.

# Must be true

- Codex → Claude Code → Codex keeps one session, one timeline and every message.
- A switch asked during a turn waits for it; a late `completed` of the old process changes nothing.
- The first prompt after a switch carries the history; the stored prompt does not.
- A child never has more permission, audience or time than the turn that asked for it, and keeps its taint.
