# 261230-ftc: a first turn that was cut before it was saved goes on in a new conversation

**Problem.** Claude Code saves a conversation with its first turn. When the process is lost before that, every resume
ends with "No conversation found", the session stops after three attempts and only a new session helps. ADR-0200 names
it as a known limit. Codex already answers such a resume with a new thread, and the server then carries the history.

**Must hold**

- Same outcome as Codex: the session goes on in a new conversation that carries the request. **Try again** does the same
  for a session that an older app left stopped.
- Only that answer of the CLI, for that very conversation, and with nothing of it saved in any project folder, starts a
  new one. A saved conversation is always resumed, never replaced. Any other error stays as it was.
- The new conversation is reported before the session is ready, so its first message carries the history once.
- A session that is stopping starts nothing, and two processes never run in one folder.
- No decision of ADR-0200 changes, so there is no new ADR.

**Tasks**

1. Claude Code adapter: read what the resuming CLI answers at launch, and start anew when it has no conversation.
2. `service.ts` `session.started`: the rule for Codex holds for every runtime.
3. Tests: adapter, server, whole path with the real CLI, and the manual probe with both pinned CLIs.
