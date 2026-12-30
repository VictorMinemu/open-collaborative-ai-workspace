---
status: complete
date: 2026-12-30
---

# Work Zone sessions go on by themselves after a restart

**Seen.** A computer restarted with about 14 sessions at work. All of them came back as failed, some with an internal
code on screen, and none went on.

**Changed** (decision and limits in ADR-0200)

- A turn cut by the loss of its process returns to the head of its queue and goes on once in the same conversation. The
  runtime is told to check what its last step did before it repeats anything.
- Sessions come back a few at a time (3 on a person's computer, 6 on a server), those with a person's message first.
- A start that fails for a moment waits and is tried again. A final failure shows a sentence and **Try again**.
- Rights, consent, mode, account and payer are decided again. What had been allowed "for this session" is asked again.
- A session whose conversation cannot be kept gets the bounded history of ADR-0158, and the timeline says so.
- The company can turn it off. On by default.
- The server decides all of it, so installed apps benefit without an update.

**Security.** Three independent readings. The third found that a Codex thread opened within its first turn was taken for
a lost conversation; fixed with a test. The manual probe `apps/local-runtime/scripts/probe-resume-approvals.ts` drove the
pinned CLIs offline: both ask again after a resume.

**Depends on the quick `261230-rmi`.** Claude Code silently drops a message whose id it has already had, so a turn that
goes on would have hung. With it, the whole path with the real CLI (API, daemon, adapter, a new daemon process) goes on in
the same conversation and ends once: `repeated-message.int.test.ts`, red without that fix.

**Not checked on a real computer**

- A real restart of a Mac with several Claude Code and Codex sessions at work.
- A normal quit and an update of the app.
- A restart of an own server.
- An external disk that takes a while to mount.

**Known limit.** A Claude Code conversation that was never saved (its first turn was cut at once) needs a new session.

**Separate.** "Open at login" for the desktop app.
