# 0205. A session never has two agents after the runtime dies

- **Status:** Accepted
- **Date:** 2026-12-30
- **Extends:** [ADR-0200](0200-work-zone-sessions-go-on-after-a-restart.md), [ADR-0203](0203-stop-ends-what-the-turn-started.md)

## Context

When the daemon is killed in the middle of a turn, its CLI can go on alone. In a folder without Git nothing holds it back.
Measured with the real Claude Code and a fake model: it ran eight more commands and made nine more requests to the model,
with nobody watching.

Before ADR-0200 the cut session waited for a person. Now it goes on by itself as soon as the daemon is back. The test with
the real API, a killed daemon and the real Claude Code shows the new CLI starting while the old one still runs. Two agents
would work in one folder for one session without anybody asking for it.

## Decision

**One small note for each CLI outlives the daemon.** It is written when the CLI starts and is on disk before the first
message is sent. It is deleted when the CLI has ended for certain. It holds the session's id, this start of the computer,
and the CLI's pid with its start time in UTC. Its file name is the mark that the CLI carries in its environment. Never a
path, a text or a command line. It lies in the daemon's private folder (`runs/`, mode 0600) and is replaced atomically.

**The next daemon ends the old CLIs before it takes any session.** It does so for every note as soon as it holds the
installation's lock, so sessions that nobody opens again, such as archived ones, are covered too. All notes are handled at
the same time and hold the start up for three seconds at most. What takes longer goes on.

**Frozen first, then closed.** The CLI gets SIGSTOP, so that it neither asks the model again nor starts anything while the
daemon reads what hangs from it. Then the CLI gets SIGKILL, and the rest gets SIGTERM, five seconds and SIGKILL.

**Everything that hangs from the CLI at that moment ends, also what an earlier turn had left in the background.** This is
wider than Stop, which keeps it. After a crash that is acceptable, and the session says so once when it starts again.

**Only the CLI that the note names is touched.** The pid must have the same start time, in the same start of the computer.
If the system does not say which start this is, the process must carry the mark. A pid alone is never enough. A note of
another start of the computer, or one that cannot be read, is deleted and nothing is touched. The daemon never ends itself
or what it has started, even when an agent had started it from its terminal.

**While the old CLI lives, its session opens no other.** If it survives, or the processes cannot be read, the start fails
with `session_still_running` and the server tries again later (ADR-0200). The other sessions work as before.

## Limits

- **What the old CLI spends between the crash and the daemon's return is not covered.** Nothing watches it in that time.
- **A command that detached itself** (`nohup`, `setsid`, `&`) no longer hangs from the CLI and goes on. Codex starts its
  commands like that. So does a CLI's command when the CLI dies alone, with the daemon alive. Both come next.
- **Repositories do not change here.** ADR-0203 said that the native supervisor already prevents this. That was half right:
  it holds the folder, so there are never two agents, but it does not end the old CLI. That one finishes its command first.
  If the daemon is back sooner, the session does not start, keeps its message in the queue and asks the person to try
  again.
- If the note cannot be written, because the disk is full for example, it is tried again before each message, and the turn
  goes on without it.
- **Windows** hosts no sessions today. Before it does, two things have to be reviewed: this cleaning, and the full close of
  the CLI in every Stop (ADR-0203).
