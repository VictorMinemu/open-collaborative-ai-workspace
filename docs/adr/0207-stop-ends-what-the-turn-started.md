# 0207. Stop ends what the turn started, and proves it

- **Status:** Accepted
- **Date:** 2026-12-30
- **Extends:** [ADR-0178](0178-a-work-zone-turn-is-not-cut-and-goes-on-by-itself.md), [ADR-0200](0200-work-zone-sessions-go-on-after-a-restart.md), [ADR-0202](0202-a-steer-is-read-behind-a-long-command.md)

## Context

Stop asked the CLI to stop and believed its answer. Measured with the real CLIs (Claude Code 2.1.282 and 2.1.332, Codex
0.172.0):

- Codex said "stopped" while the command still ran, more than nine seconds later. Claude Code left it for up to 1.6 s,
  and never ended what the turn had put in the background.
- A frozen CLI, or a Stop pressed just as the message was sent, left the turn open for ever, and closing the session too.
- Claude Code drops a message with an id that it has already had and says nothing that ends the turn.

A development server that an earlier turn left running survives a Stop today. People rely on that.

## Decision

**Stop means that nothing of the stopped turn runs any more. What earlier turns left in the background stays.** The turn
ends, and the next message goes, only once that is proven.

**The normal path.** Before each message the daemon notes the processes of its user, each by pid and start time, never by
pid alone. When the CLI confirms the Stop, the daemon ends what was born since: SIGTERM, five seconds, SIGKILL, and a last
look. A process belongs to the turn when it hangs from the CLI, or when it detached itself and still carries the mark that
the CLI's environment gives to everything below it. The CLI and its conversation go on.

**The other path: the whole CLI is closed.** It is taken when the CLI does not confirm in ten seconds, when a person
presses Stop again, or when it is not certain what was born in the turn. Everything that hangs from the CLI ends, older
background work too, and the session says so in one sentence. The next message starts the CLI with the same conversation.
Closing a session takes this path as well, so a frozen CLI holds nobody up.

**Without proof nothing goes on.** If something may still run, the turn stays open, the daemon keeps looking, and the
session says what to do: close and open the app, or restart the service on a server. The other sessions of the computer
work as before. Nobody's process is ended on a guess.

**A message that the agent does not have yet is not sent.** While the session starts, Stop takes back the message that
would go next, one for each press, and the rest of the queue goes on. "Nothing is running" is no answer to somebody whose
message waits. One that is already on its way to the computer is ended there before the CLI gets it. In both cases it
stays in the timeline as "Not sent" (`prompt.completed.unsent`, written by the API only). One that reached the CLI is
stopped there.

**A command that a steer moved to the background is still its turn's work (ADR-0202).** Stop ends it, also when it was moved
in an earlier turn. Until it ends, the session is at work.

**A message that Claude Code has not read yet is taken back and ends cancelled, once.** Claude Code may be on a turn of its
own, which a background command begins when it ends. Whatever that turn started ends too, and its result closes nobody's
message.

**The person's terminals are not the agent's (ADR-0203).** No Stop ends them.

**A CLI that starts and says nothing holds nobody up.** Closing the session, archiving it and ending the daemon cut that
wait instead of sitting out its twenty seconds.

**A permission that waited is refused, and the turn ends there.** The model is not asked again.

**A dropped message fails with a reason and a Try again button.** It is never repeated by itself. Try again sends the same
words with an id that the runtime has not had.

**The end of a turn counts only for the delivery that it names.** A turn can be sent again on another account after a long
loss of the link, and the end of the first delivery can arrive later. It no longer ends the second one.

## What can be told apart

| System | Hangs from the CLI | Detached (`nohup`, `setsid`, `&`, double fork) |
| --- | --- | --- |
| Linux | certain | certain |
| macOS | certain | certain for programs whose environment macOS shows (Node, Python and others that people install). The programs of the system hide it: if one works in the session's folder, the other path is taken |
| Windows | not told apart | not told apart |

On Windows every Stop closes the whole CLI with its process tree. A program that left the tree cannot be seen there.

## Consequences

- A normal Stop with a command at work takes 0.13 to 0.21 s (24 measured, both CLIs), against 0.01 to 0.07 s before,
  when the command was still running. It takes as long as five seconds when the command ignores signals.
- Stop in the first turn of a process always closes the CLI: its own helpers start with that turn. Nothing older exists.
- Codex on Linux ends its background work with each command by itself. Nothing of an earlier turn is there to keep.
- **Not covered here:** a CLI that dies by itself and a daemon that is killed. See
  [ADR-0209](0209-what-a-dead-agent-leaves-is-ended.md).
