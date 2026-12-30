---
status: planned
---

# 261230-wzr: Work Zone sessions go on by themselves after a restart

Decision: [ADR-0200](../../../docs/adr/0200-work-zone-sessions-go-on-after-a-restart.md). Not touched here: the runtime's
singleton lock, checkout binding and native code (ADR-0199, another branch), which also declares `CHECKOUT_GONE`.

## Tasks

1. **Failing tests first** (`work-session/restart.int.test.ts`): a running turn is cut by an inventory without its
   session; the turn waits, the session starts, the runtime gets the continuation once and the queue follows.
2. **Data.** Migration: `work_prompts_pause_ck` also accepts `restart`; `work_sessions.start_retry`;
   `work_zone_policies.continue_after_restart`. `app.due_work_pause_orgs` also lists due start retries. Closed lists:
   `OURS`, the upgrade test, the policy keys.
3. **The cut turn** (`continuity.ts`, new `restart.ts`): `cutTurn` decides and calls `pauseTurn`. Callers: `onHello`,
   "lost the running turn", and `session.state: failed` straight after the turn's own error. The times of the last cuts
   stay on the prompt; an answer from the model does not clear them.
4. **A few at a time.** `onHello` orders the sessions; starts beyond the limit wait. The arbiter counts the device's turns
   under a transaction lock that is only tried, never waited for (`onHello` holds many sessions). The next one is offered
   when a turn or a start ends, and by `work_session.pause_scan` every minute.
5. **Starts that fail.** One function gives transient or final and the sentence. The scan repeats due starts. Trying again
   works from `failed`.
6. **Contract and web.** Optional `WorkSession.resuming`; the session's line, **Continue now**, **Stop waiting** and
   **Try again**; the switch in the Work Zone rules. An older schema still reads a session that has the field.
7. **Children, bots and automations.** Tests that a child, a bot's session and an automation report only the end.

## Cases that need a test

Stop asked; approval open; owner changed; agent change waiting; folder session; launch from outside content; author or
device owner lost the right while it was off; sent but never started; joined and unjoined steers; two restarts in a row;
three cuts in an hour; 14 sessions with a limit of 4, people first; disk late, then back; folder gone; old runtime with the
folder gone; switch off; another organization's sessions.

## Separate

**Open at login** (macOS and Windows): a check item in the Runtime menu, off by default, offered once after pairing, with
`app.setLoginItemSettings`. It starts in the tray without a window. Own PR.
