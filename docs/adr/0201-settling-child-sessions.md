# ADR-0201: Child sessions can be settled, by a person and by their parent

- **Status:** Accepted
- **Date:** 2026-12-30

Extends [ADR-0158](0158-work-zone-agent-switch-and-child-sessions.md) (child sessions; changes its limit of 12 open) and
[ADR-0049](0049-work-zone-session-settle.md) (settle). Neither is edited.

## Context

A parent session with twelve finished children could not tidy them up. `settle` acts only on the session that calls it,
`stop_child` archives, which cannot be undone, and asking a child to settle itself costs a turn and is refused while
four others work. A settled child still counted towards the 12 open.

## Decision

1. **`settle_child { child_id }`** on `ocw_session` marks one finished child settled in one call. It sends nothing to the
   child and uses no turn, so it works while four others do. The agent may use it only when a person asked, as `settle`.
2. **The API decides it as the author of the running turn**: a child of this parent that this person owns, not archived,
   with their `work_session.configure` on it, and not in a turn another person joined. It goes through `applySettled` and
   adds `work_session.child_settled` to the parent's audit. Settling a settled child is a success that writes nothing.
3. **A child with work in progress is refused**, with the reason: working, waiting for a person, or with queued work.
4. **A failed or completed child is refused as already in Settled**, as a person's settle is (`session_ended`).
   `settled_at` stays empty.
5. **Open means not in Settled**, by the sidebar's rule: work in progress wins, then `settled_at`, then a failed or
   completed status. Only open children count towards the 12. The limit of 4 working counts every child at work.
6. **A message brings a settled or ended child back**, so it needs a free open place as well as a free working one. A
   person who brings one back by hand is not limited.
7. **`children` lists the open ones first**, up to 12, and says which are settled. `children`, `message_child`,
   `settle_child` and `stop_child` find a child by its id, also when the list does not reach it.
8. **People** get the actions of the sidebar row on each child in the parent's list. An idle child always offers Settle,
   also after the 24 hours that move it to Settled by age, because until then it holds an open place.

## Compatibility

The frames are strict, so neither side sends a key the other could not read. No protocol version changes.

| | Older API | This API |
| --- | --- | --- |
| **Older device** | As before | The device drops `children.settle` from the grant and offers no `settle_child`. Its answers carry no `settled`. Settled children free their places, and people settle them in the web app |
| **This device** | The grant has no `children.settle`: no `settle_child`, and calls carry no `settled` | All of it |

## Consequences

- A session can have more than 12 children in all. The 16 sends without a person still end a loop.
- Settled children keep their worktrees until they are archived.
- Codex lists its tools when its process starts, so it sees `settle_child` at its next start.
