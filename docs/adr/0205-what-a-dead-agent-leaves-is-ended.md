# 0205. What a dead agent leaves behind is ended, and proven to be ours

- **Status:** Accepted
- **Date:** 2026-12-30
- **Extends:** [ADR-0203](0203-stop-ends-what-the-turn-started.md), [ADR-0200](0200-work-zone-sessions-go-on-after-a-restart.md)

## Context

Stop ends what its turn started (ADR-0203). Nothing did so when nobody pressed Stop. Measured with the real CLIs (Claude
Code 2.1.282 and 2.1.332, Codex 0.172.0) and a fake model:

- **The daemon is killed, folder without Git.** Claude Code goes on alone. It ran eight more commands and made nine more
  requests to the model, with nobody watching. After ADR-0200 the session starts again by itself, so two CLIs would work
  for one session in one folder.
- **The CLI dies, folder without Git.** Its command goes on with nobody above it.
- **The CLI dies, repository.** ADR-0203 said that the native supervisor already prevents this. That was only half right.
  The supervisor holds the folder until the command ends by itself: Claude Code's turn stayed "running" for 51 seconds
  in the test and would stay so for ever with a server. With Codex the turn failed and the command went on.

## Decision

**The rule is the one of Stop.** What was born in the turn that was cut ends, and so does the old CLI if it is alive. What
earlier turns left in the background stays.

**One note for each CLI outlives the daemon.** It lies in the daemon's private folder (`runs/`, mode 0600) and is replaced
atomically. It holds the session's id, this start of the computer, the CLI, the processes that were there before the turn
and those that the turn started, each by pid and start time. Never a path, a text, a command line or an environment. It
is written before each message goes to the CLI, when a command starts and every two seconds while a turn runs, only if
it changed. It is deleted once the CLI is closed with proof. All the sessions of a daemon share one reading of the
processes per round.

**The CLI dies.** The daemon ends what the turn had started before it says that the turn failed. In a repository it closes
the supervised CLI with everything below it, older background work too, and the session says so in one sentence.

**The daemon dies.** The next one reads every note as soon as it holds its lock and before it admits any session, so
archived sessions are cleaned too. Notes are handled at the same time and hold the start up for three seconds at most.
What takes longer goes on, and only its own session waits for it.

**Only what is proven to be ours is ended.** Proof is a pid with the same start time as in the note, or the mark that the
CLI's environment gives to everything below it. Never a pid alone. A note of another start of the computer is deleted and
nothing is touched. If the system does not say which start this is, only the mark counts.

**In doubt the work goes on.** A program in the session's folder that could be the agent's or the person's is left alone.
The session starts and says so in one sentence, once.

**Only certainty blocks, and only that session.** If something that is certainly ours survives SIGKILL, that session does not
start (`session_still_running`). The server tries again later. Two CLIs never work for one session.

**A late end does not take the tools away.** The end of an earlier delivery (ADR-0203) no longer removes the connector
tools of the message that runs now.

## Consequences

- An orphaned Claude Code stops spending the account when the daemon is back, not before. While the daemon is gone
  nothing watches it.
- Cost of the notes, whole process tree over 40 seconds: 0.54 s of CPU with no turn, 0.88 s with one, 1.06 s with ten.
  That is 0.9 % and 1.3 % of one core, so the two seconds stay.
- Start times are read in UTC, so a change of the clock's zone between two daemons does not turn ours into a stranger.
- On Linux, what a server of an earlier turn starts later belongs to that server, not to the running turn. This corrects
  Stop there as well.

## Limits

- On macOS a command that detaches itself is looked for 250 ms after it is announced. If everything dies before that and
  the program hides its environment, it is only a doubt: it is left alone and said.
- A note that is damaged is removed and nothing is touched.
- The note names the pid and start time of the programs that the person had open. It never leaves the computer.
- **Windows** hosts no sessions today. Before it does, two things have to be reviewed: this cleaning, and the full close
  of the CLI in every Stop (ADR-0203).
