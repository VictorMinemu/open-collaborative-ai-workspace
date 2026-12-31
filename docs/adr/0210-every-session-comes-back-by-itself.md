# 0210. Every session comes back by itself, and a dead agent never keeps a folder

- **Status:** Accepted
- **Date:** 2026-12-31
- **Extends:** [ADR-0080](0080-physical-checkout-ownership.md), [ADR-0209](0209-what-a-dead-agent-leaves-is-ended.md)
- **Supersedes in part:** [ADR-0200](0200-work-zone-sessions-go-on-after-a-restart.md) (the four points named below)

## Context

A person closed the app and opened it again, and seven sessions of one repository ended as failed with "folder busy".
Nothing worked in their folders. Try again did not help, and neither did another restart.

One signal had reached every process of the app. The native helpers that hold a folder's lease ended without giving it
back. Their records stayed, and a record without a holder refused the folder for ever: that was the rule of ADR-0080,
because nobody looked at whether the agent below that helper still ran. "Folder busy" was final for every session that
had no turn at work.

The review of the whole life of a session found more waits that nobody ended: a start without an answer, a queue without
a reason, a thread that a connected computer cannot prove, a hello that came too late because an agent was slow.

## Decision

**Every state that waits has an owner that ends it.** With the computer connected no session waits for another
connection. It fails only for a reason that will not end by itself.

### The folder

**A lease whose holder is gone is cleared once nothing of it can be alive.** The kernel says that nobody holds the record.
Then the daemon looks at every process of this user:

- What carries the lease's own mark in its environment (`OCW_CHECKOUT_LEASE`), and what hangs from it, is the old agent.
  Its supervisor is gone, so nobody can read or stop it: it is ended, first asked and then killed.
- What may be of it is never ended, and the folder waits: a program in the folder that hides its environment and that
  nobody holds, an agent of a runtime from before this mark, or a command that Codex gave a bare environment. What started
  before the lease, or hangs from somebody's terminal or app, is not of it.
- An application that the agent opened on macOS has the agent's whole environment, but the system runs it and the person
  uses it. It is never ended, here or by Stop, and keeps no folder. Only the system's own list of applications says so:
  a path or an environment is passed on, so an agent could have the same.
- The person's own terminals, servers and agents keep no folder. A record made by this runtime says so in its generation
  (a UUID of version 8), so an agent without the mark is known to be another one's.
- A record of an earlier start of the computer is dead, unless a program with its own mark says that only the clock moved.
- If the system does not say what runs, nothing is cleared.

Only Tandem's own records are read, under the same lock that gives a folder. One writer per working tree stays as it was.

**The helpers live apart from the app.** They have their own process group and do not end by a signal that is meant for the
app. The end of their pipe makes them give the folder back.

**The notes of ADR-0209 cover repositories too**, so the next daemon ends the old agent and what it left in the
background, and the supervisor then frees the folder.

### The session

**A session that comes back waits for a busy folder, for its agent or for its project's folder, and never fails for it.** It
says for which. After a crash a folder is free within seconds, so the first tries come after 3, 10, 30 and 60 seconds,
and later ones every ten minutes at most. The first start of a new session, and one that a person asked for, still answer
that person at once. A start that fails for a reason nobody knows is tried four times, and each reason has its own tries.
A waiting change of agent goes before anything is asked about the old one. Full access that the owner withdrew meanwhile
lowers the session, as it does while the computer is connected.

**Whoever waits asks again at once** when another session of the computer ends, when the computer says what its agents can
do, and at each new connection. *(ADR-0200 kept the time of the next try through a new link.)*

**A message that the device never confirmed goes on.** The agent gets it again with a text that says that it may already
have reached it, and that it must look at what is done before it acts. A `/` command and a message with files
chosen in the project cannot carry such a text, so they are still left to the person. *(ADR-0200 left every such message to the person.)*

**A conversation that cannot be proven is replaced, not parked.** With the computer connected no other proof will come. The
new conversation carries the session's history, and the timeline says so. What is only missing for now (the agent's CLI
is not ready) is waited for, and nothing is decided while the computer is off. *(ADR-0200 parked the session.)*

**A start or a queue that nobody looks at is found by the minute's scan.** A start without an answer for five minutes is sent
again with the same id, so a device that has it does not start twice. A queue of an idle session is offered to the
arbiter whatever it waited for.

**Going and coming back is no activity.** A quiet session keeps its time and its place in the list, stays in Settled, and
reads "Reconnecting" or "Waiting", never "Starting". *(ADR-0200 brought it back as a session at work.)*

**Sessions that this fault had ended in the last seven days come back by themselves.** A migration parks them, and the next
connection of their computer starts them with every right decided again. One whose waiting message is older than two days
stays as it is.

### The link

- Hello carries what is already known. An agent's list of models, which can take many seconds, follows once the link is
  ready.
- The next credential is obtained while the link still works, so a renewal is a gap of a moment. A question that an agent
  asks in that gap waits for the new link, for eight seconds at most, and is not refused.
- A command whose link dropped before it had any effect has no outcome. The next link brings it again with its id.

### The end

- Every part of the daemon's shutdown has a time limit, so one that hangs does not leave the agents running.
- The app never holds up a shutdown or a sign-out of the computer.
- On Linux one command that takes all the memory ends alone, not with every session (`OOMPolicy=continue`).

## What T3 Code does, and what we took

Read in its public source. It has no lock per folder: two agents may write in one. One lock per state folder, which the
system releases by itself, tells two servers apart.

| T3 Code | Here |
| --- | --- |
| Nothing dead ever blocks a start | Taken: a record alone is no holder |
| Ends the old agents, then settles every open state, then accepts commands | Taken: the notes first, then one owner per wait |
| First new try within a quarter of a second | Taken as seconds, for a folder |
| Renews its token on the open socket | Taken in part: the next link is ready before the old one closes |
| Several agents may write in one folder | Not taken: one writer per working tree is principle 4 |
| Starts an agent only when somebody writes | Not taken: other people see and use the same session, and its options come from the live agent |

## Consequences

- A message can reach an agent twice in one case: the process died after it had read it and before it said so. The agent is
  told, and the turn itself never runs twice on the device.
- A folder can stay busy after a crash while something that may be the old agent's still runs in it. The session says so
  and goes on by itself when that ends.
- Older runtimes work with this server. They clear no dead record, so their sessions wait until the runtime is updated.
- Old and new helpers share the records of one computer and understand each other.

## Limits

- The workspace and connector tools of a turn at work belong to the link. After a renewal or a drop they come back with the
  next message, as before. The remedy is to renew the credential on the open link, which changes the sign-in of devices
  and has its own decision to make.
- Approvals of the session's browser and of a folder session are still refused when the link renews.
- A session of a computer that is offline for more than a day is listed as offline, as before.
- **Windows** hosts no sessions today. Its helper keeps the rule of ADR-0080.
