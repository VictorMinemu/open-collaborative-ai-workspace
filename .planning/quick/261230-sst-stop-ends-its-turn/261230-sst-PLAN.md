# 261230-sst: Stop ends its turn, and proves it

**Problem.** Stop believed the CLI. Codex said "stopped" with the command alive; a frozen CLI, or a Stop pressed just as
the message was sent, left the turn open for ever. A message that Claude Code drops never ended either.

**Must hold** (ADR-0203)

- Nothing of the stopped turn runs when it ends. What earlier turns left in the background stays.
- No confirmation in ten seconds, a second Stop or any doubt closes the whole CLI, and the session says so.
- Without proof the turn stays open, says what to do, and the other sessions go on.
- A message stopped on its way is never sent. The one that waits in the queue goes out as usual.
- Closing a session never hangs on a frozen CLI.
- A dropped message fails with a reason and a way to try again, never by itself.

**Tasks**

1. `turn-processes.ts`, `cli-run.ts`: which processes a turn started, how they end, and the proof.
2. Both adapters: the two paths, permissions that wait, background tasks, dropped messages, a start that hangs.
3. Daemon: a Stop for a message that is still being prepared.
4. Server and web: a second Stop, Try again, a late end of an earlier delivery, the delivery query by device.
5. `stop.test.ts`: every case with the real CLIs, in a folder and below the native supervisor.
