# 261230-rmi: a turn that is sent again is never dropped in silence

**Problem.** Claude Code drops, without a word, a user message whose uuid it has already had. The platform sends a turn
again with the same prompt id (usage limit, refused credential, account change, lost runtime, a steer that never
joined), so that turn never ends, Stop does not free it and the queue waits behind it. Measured with the real adapter on
Claude Code 2.1.282 and 2.1.332: the same id always hangs, in the same process and after a resume. Codex 0.172.0 takes it.

**Must hold**

- The platform's prompt id never changes: one history entry, one end, one usage record.
- Installed apps need no update for what the API sends.
- A replay of the same command after a reconnect stays a duplicate for the runtime.
- No delivery reuses a writing the runtime may know, also after a restart of the API. With none left the turn fails
  with a reason.

**Tasks**

1. `device/delivery-id.ts` + `DeviceHub.enqueue`, the one point every prompt and steer passes: each delivery writes the
   UUID in other letter case, counted from the prompt's stored commands.
2. `DeviceHub.readPromptIds`, the one point every frame of a device passes: ids are read back to the platform's writing;
   answers about a prompt repeat the device's.
3. The Claude Code adapter gives a new uuid to a steer the CLI gave back.
4. Tests with the real CLI (`message-id.test.ts`, `repeated-message.int.test.ts`), part of the steps for a CLI upgrade.

**Out of scope.** Ending a turn whose runtime says nothing, and Stop for a runtime that does not answer: a separate PR.
