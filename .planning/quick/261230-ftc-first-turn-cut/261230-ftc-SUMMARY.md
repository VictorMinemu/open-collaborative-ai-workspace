---
status: complete
date: 2026-12-30
---

# A first turn that was cut before it was saved goes on in a new conversation

**Seen.** A Claude Code session whose very first turn was cut by a restart failed three times and stayed stopped.

**Changed**

- The adapter reads the CLI's answer at launch. With no conversation to resume it starts a new one and says so first.
- Only when nothing was ever saved: the adapter also reads what is on disk, so a saved conversation is always resumed.
- The server carries the request (and the history, if any) into it, as it already did for Codex (ADR-0200).
- **Try again** brings back a session that had stopped for this.

**Needs the new app** on the computer: the old one still ends the session. Its **Try again** works after the update.

**Checked.** Adapter and server tests, the whole path with the real CLI, and `probe-resume-approvals.ts` with Claude Code
2.1.332 and Codex 0.172.0.

**Not checked on a real computer**: a restart in the first second of a first turn.
