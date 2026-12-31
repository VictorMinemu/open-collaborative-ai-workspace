---
status: complete
date: 2026-12-30
---

# Stop ends its turn, and proves it

**Seen.** With the real CLIs: Codex said "stopped" with the command alive more than nine seconds later, Claude Code after
up to 1.6 s. A frozen CLI, a Stop pressed just as the message was sent and a message that Claude Code drops left the turn
open for ever.

**Changed** (decision and limits in ADR-0207)

- Stop ends what its turn started, background work included, and only then closes the turn and sends the next message.
  What earlier turns left running stays.
- No answer in ten seconds, a second Stop or any doubt closes the whole CLI. The session says so, and the conversation
  goes on with the next message.
- Without proof the turn stays open and the session says what to do. The other sessions of the computer go on.
- Stop while the session starts takes back the message that waits. It is never sent and stays as "Not sent".
- Closing, archiving and ending the daemon never wait for a frozen CLI or for one that starts and says nothing.
- A dropped message fails with a reason and **Try again**.
- A late end of an earlier delivery no longer ends the newer one.
- The deliveries of a prompt are looked up by computer too.

**Measured**

- A normal Stop with a command at work: 0.13 to 0.21 s, 24 times, nothing alive.
- Deliveries with 100,000 commands: a unique index served the query already. A session with 500 commands went from 0.40
  to 0.13 ms. One with 25,000 did not change (8 ms).

**Checked with the real CLIs** (`stop.test.ts`; Claude Code 2.1.282 and 2.1.332, Codex 0.172.0, a fake model)

- macOS, in a folder and in a repository below the native supervisor.
- Linux, in a folder. Codex there ends its background work with each command by itself, before any Stop.

**Not checked**

- Windows, at all. Every Stop there closes the whole CLI with its process tree, and a program that left the tree is not
  seen.
- The native supervisor on Linux.
- The new button and the "Not sent" line in a browser: only their rendered markup.

**Separate.** A CLI that dies by itself, or a daemon that is killed, in a folder without Git can leave a command running.
It needs a note that outlives the daemon.
