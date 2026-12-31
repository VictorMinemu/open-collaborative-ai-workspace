---
status: complete
date: 2026-12-30
---

# What a dead agent leaves behind is ended

**Seen.** With the real CLIs. The daemon killed in a folder without Git: Claude Code went on alone with eight commands and
nine requests to the model. The CLI killed in a repository: Claude Code's turn stayed "running" for 51 s, until the
command ended by itself, and Codex's command went on after the turn had failed.

**Changed** (decision and limits in ADR-0205)

- One note per CLI in the daemon's private folder says what the running turn started. The next daemon reads all of them
  before it admits a session, and ends what is proven to be ours.
- A CLI that dies by itself: what its turn had started ends before the turn fails, in a folder and in a repository.
- In doubt nothing is touched. The session starts and says so once.
- Something of ours that survives SIGKILL blocks only its own session, which is tried again later.
- A late end of an earlier delivery no longer removes the connector tools of the running message.
- Start times of processes are read in UTC.
- On Linux, what an earlier turn's server starts belongs to the server, also for Stop.

**Measured**

- Over 40 s, whole process tree: 0.54 s of CPU with no turn, 0.88 s with one, 1.06 s with ten.

**Checked with the real CLIs** (`orphans.test.ts`, `stop.test.ts`; Claude Code 2.1.282 and 2.1.332, Codex 0.172.0, a fake
model)

- macOS: the daemon killed, in a folder; the CLI killed, in a folder and in a repository. The person's own program in the
  same folder stays alive and the session starts. An archived session is cleaned too. A normal end leaves no note.
- Linux, in a folder.

**Not checked**

- Windows, which hosts no sessions today.
- The native supervisor on Linux.
- A real restart of a computer: another start of it is only pretended in the tests.
