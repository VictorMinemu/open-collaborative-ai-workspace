# ADR-0158: A Work Zone session changes agent and starts child sessions

- **Status:** Accepted
- **Date:** 2026-12-28

Extends [ADR-0013](0013-work-zone-session-settings-protocol.md), [ADR-0032](0032-runtime-cli-updates.md) and
[ADR-0047](0047-work-zone-session-ownership-and-agent-rename.md). Bots keep [ADR-0038](0038-bot-work-zone-orchestration.md). Private helpers
keep [ADR-0068](0068-background-work.md). None of them is edited.

## Context

A session was tied to the agent it started with. Moving from Codex to Claude Code meant a new session without the
conversation. An agent could not hand work to the other one, and a long task blocked the conversation.

## Decision

### 1. Changing agent

1. A session keeps its id, timeline, queue and people. `PUT /work-sessions/:id/runtime` changes `runtime` and `model`.
2. It applies between turns. A choice made during a turn waits in `pending_runtime`, shows as pending and can be
   cancelled by choosing the current agent. The running turn is never cut.
3. The old process leaves through the existing retirement fence. Its late events are dropped, and the new agent starts
   only when the device proves the teardown, so one tree never has two writers. The Device Link does not change.
4. The new agent always starts a fresh thread. The API builds a bounded history from the stored timeline and adds it to
   the sent copy of the first prompt only. The history is data, without tool output.
5. Policy, device cap, catalog, sign-in, account and the host's consent for that agent are checked when asked and
   again when applied. The mode never rises. "Allow for the session" does not carry over. A refused change leaves the
   session as it was, with the reason.
6. Bot sessions, private folder sessions and unsent reviewed handoffs do not change agent.

### 2. Child sessions

1. The on-device `ocw_session` server offers `start_child`, `children`, `message_child` and `stop_child` while the
   turn's grant names the agents and models its author may use. Each call is one `session.child` frame. The API decides
   it as the author of the running turn.
2. A child is an ordinary session made by `createWorkSession`: same project and device, the parent's audience at most,
   no mode above the running turn's, the author's own accounts, approvals and audit. `parent_session_id` links it.
3. In a Git repository a child works in its own worktree. In a folder without Git it shares the folder (ADR-0111).
4. The agent does not wait. When a prompt it sent ends, `work_session.child_result` queues the answer in the parent once,
   as that person's prompt marked with `source_session_id`. The conversation stays free meanwhile. If the parent is busy
   and the person may not queue, the answer goes in when the parent is free.
5. Text with a source is an agent's text. It is a report or a task, never a person's instruction: it cannot connect
   accounts, load the personal setup, be edited as the person's own or teach their style.
6. Outside content marks both directions. An answer stays in the child, and the parent says so, when the child used
   content limited to its readers or when somebody who reads the parent may not read the child. The parent's agent reads
   only what the child did for it, not what a person asked the child.
7. Limits: 4 children working and 12 open per person in a session, 16 tasks or messages without a person writing in
   between, and one level: a child has no children.
8. In a turn another person joined, the agent may list children, but not start, write to, read or stop one.

## Consequences

- The first turn after a change costs the tokens of the history. Details beyond its limit are only in the timeline.
- A child does not see uncommitted changes of its parent, and nobody merges its branch automatically.
- Each child uses the same plan or account pool as the person's other sessions.
- Codex lists its tools when its process starts, so a change of the offered tools waits for its next start.
- A session that read workspace content limited to its readers cannot start children.
- Older devices can change agent. Child sessions need a device with this version.
