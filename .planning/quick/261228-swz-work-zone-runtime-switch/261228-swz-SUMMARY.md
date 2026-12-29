---
quick_id: 261228-swz
date: 2026-12-29
status: complete
---

# Summary: a Work Zone session changes agent and starts child sessions (ADR-0158)

- A started session offers the models of Codex and Claude Code. The change applies between turns, keeps the conversation
  and shows a line in the timeline.
- A session's agent starts, follows, writes to and stops child sessions on either agent. Their answers come back by
  themselves while the conversation goes on.
- Children show under their parent in the sidebar and inside its conversation.
- Migration `20270118090000`. New job queue `work_session.child_result`, last in both catalogs.

## Not in this change

- Nobody merges a child's branch automatically.
- A child has no children, and bot sessions have neither feature.
- The real Codex and Claude Code were not run: the tests use the fake device and the daemon's fake runtime.
