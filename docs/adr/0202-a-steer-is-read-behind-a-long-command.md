# ADR-0202 · A Claude Code steer is read behind a long command, and shown when it is read

**Status** Accepted. Supersedes, for Claude Code, how a join is confirmed in
[ADR-0053](0053-work-zone-timeline-and-thinking.md) § 5 and "a steer waits for the next tool-call boundary" in
[ADR-0051](0051-steer-a-running-work-zone-turn.md) § 5. Every other rule of both stays, `"next"` and never `"now"` included.

**Date** 2026-12-30

## Context

A steer sent to Claude Code stayed at "Steer · waiting to be read". Runs of the real CLI 2.1.358 (SDK 0.3.282, our own
adapter, a temporary repository) showed two causes:

1. **The receipt came at the end of the turn.** ADR-0053 expected two replays of a steer, one on receipt and one at the
   fold, and joined on the second. This CLI replays it once, at the fold. So the adapter took the fold for the receipt and
   waited for the `result`. The model had read the steer; in a long turn nobody could see it.
2. **A long call held the steer back.** The CLI reads `"next"` messages between tool calls. Behind a 40 second command
   the steer waited 37 seconds, and behind a build or a helper it waits for minutes.

Codex 0.180.0 has neither fault: `turn/steer` was confirmed within 0.1 seconds during a command, plain text, an open
approval and the last words of a turn.

T3 Code (MIT, read as a reference, no code copied) also sends `"next"`. It takes the CLI's `command_lifecycle` `started`
as acceptance, and moves a blocking command or helper to the background after 3 seconds.

## Decision

**The CLI's own word is the join.** A `command_lifecycle` frame with state `started` for the steer's uuid, while the turn
runs, emits `prompt.steered`. The listed uuids and the replay order stay for a CLI without that frame. While a kept steer
waits for its own turn, only its own `started` begins that turn, not the end of the previous message. These frames no
longer reach the session's stream.

**A long call moves to the background.** When a steer is still unread after 5 seconds, the adapter asks the CLI to move
the call the main agent waits for (`Query.backgroundTasks`, the same as Ctrl+B in the terminal), and looks again each
second until the steer is read. It moves only:

- shell commands and helpers of the main agent, never another tool;
- a call that no later call of the same message waits for, and only once that message is complete;
- while no approval is open, and never in a read-only or local folder session.

**A result ends a prompt only once the CLI has read it.** When a background command ends, the CLI starts a turn of its
own. A prompt sent during that turn waits in the CLI's queue, or is folded into the turn at a tool call.

- A `result` that comes before the CLI took the prompt from its queue, and does not list its uuid, ends the CLI's own
  turn. Its usage is reported without a prompt, and the prompt stays open for its own answer and usage.
- A folded prompt ends with that turn's result, which lists it. The usage of both cannot be told apart.
- Stop first withdraws a prompt the CLI has not read (`cancel_async_message`), so it does not run after Stop.
- A CLI that says nothing about its queue is treated as before.

## Effect on running tools

- **Nothing is cancelled, repeated or newly allowed.** The command keeps its process and its output. Its call returns
  "moved to the background", so the agent reads the steer. When the command ends, the CLI tells the agent, which goes
  on by itself (ADR-0178 already pays for that work).
- **The turn may end while the command still runs**, exactly as when the agent itself starts one in the background. The
  next message can then start a turn beside it.
- **Stop still ends it.** Stop during the turn also stops the calls moved for a steer (`Query.stopTask`).
- **Updates wait.** A session with such a call is not idle, so its process is not replaced under it.
- `"now"` stays refused: it would cancel the call.

## Consequences

- A steer behind a long command is read in about 5 to 6 seconds, and the mark changes in that moment.
- During a reply without tools nothing changes: the steer runs as the next turn and is shown as such.
- With background tasks turned off (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`) the steer waits for the call, as before.
- The change is on the device only. It needs a new desktop app or runtime, not a new server.
