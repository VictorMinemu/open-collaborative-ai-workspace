# 261230-oca: One agent after the runtime dies

**Problem.** In a folder without Git, a CLI whose daemon is killed goes on alone. Since ADR-0200 its session starts again by
itself, so two agents work in one folder.

**Must hold** (ADR-0205)

- The old CLI, with what hangs from it, has ended before the daemon takes any session.
- While it lives, its session opens no other. The other sessions are not held up.
- A pid alone is never proof. A reused pid, another start of the computer and a broken note touch nothing.
- Repositories with their supervisor do not change. No periodic work.

**Tasks**

1. `cli-notes.ts`: write, delete, clean at the start, admit a session.
2. `cli-run.ts` and both adapters: the note's life. `daemon.ts`: clean before anything else, block or say it once.
3. Server: `session_still_running` is tried again later.
4. Real CLIs with a killed host (`orphans.test.ts`), and the real API with a killed daemon (`dead-daemon.int.test.ts`).

**Not here:** what a turn started and detached, a CLI that dies with the daemon alive, repositories.
