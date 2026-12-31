---
status: complete
date: 2026-12-30
---

# One agent after the runtime dies

**Seen.** Real API, real daemon in a process of its own, real Claude Code, fake model. The daemon is killed with a command at
work and starts again: the session goes on by itself and the new CLI starts while the old one still runs.

**Changed** (decision and limits in ADR-0205)

- One note per CLI in a folder without Git. The next daemon ends the old CLI, with what hangs from it, before it takes any
  session, and the session says so once.
- An old CLI that does not end blocks only its own session, which is tried again later.
- Start times of processes are read in UTC.

**Checked**

- `dead-daemon.int.test.ts`: after the crash the session goes on by itself. The old CLI has ended when the new one starts,
  its command never finishes, and the model gets one more request, the new one's. It fails without the cleaning. In a
  repository no second CLI starts beside the old one.
- `orphans.test.ts`, real Claude Code (2.1.282 and 2.1.332) and Codex 0.172.0, macOS and Linux: ended before any session,
  no more requests, the other session of the folder untouched, no note after an orderly stop.
- `cli-notes.test.ts`: reused pid, another start of the computer, unknown start with and without the mark, broken note,
  a CLI that ignores signals or never ends, processes that cannot be read.
- `daemon.test.ts`: ended though nobody opens the session again; said once; blocks only its own session.

**Not checked**

- Windows, which hosts no sessions today.
- A real restart of a computer: another start of it is only pretended in the tests.
- The end-to-end test on Linux.
