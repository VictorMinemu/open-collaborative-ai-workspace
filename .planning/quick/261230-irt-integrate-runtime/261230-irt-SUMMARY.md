# 261230-irt: the Work Zone runtime changes of v0.8.4, together

**Joined** by merges, so that every approved head is an ancestor: #291, #279, #284, #292, #293 and #295 (one merge, #295
holds the others), then #296 with #287. Decisions 0203 and 0205 of those branches are 0207 and 0209 here.

**Decided where #290 and #295 meet** (`claude-runtime.ts`)

- Stop first takes back a message that Claude Code has not read, then interrupts, then ends what the turn started and
  every command that a steer had moved, also in an earlier turn.
- A message is known to Claude Code by the id it was sent with (`sentAs`), which is not the prompt's own when it had been
  given back before. Compared with the prompt's id, such a message would have looked unread for ever.
- An unread message ends by its withdrawal or by the end of Claude Code's own turn, whichever comes first, and once.
- The turn's note stays at work while a moved command runs.

**Fixed on the way**

- A session in a repository goes on by itself after its daemon died (`checkout_busy` is a start to try again).
- The waiting line says why: an earlier process that does not end was shown as a missing folder.
- The clean-up spares the daemon's own processes when an agent had started that daemon.
- A process note that the disk did not take is written again.

**Tests:** the six cases with the real Claude Code (`stop.test.ts`, `orphans.test.ts`), and the crash with the real API,
daemon and Claude Code (`dead-daemon.int.test.ts`).
