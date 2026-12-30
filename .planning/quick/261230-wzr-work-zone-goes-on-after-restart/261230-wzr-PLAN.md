---
status: complete
---

# 261230-wzr: Work Zone sessions go on by themselves after a restart

Decision: [ADR-0200](../../../docs/adr/0200-work-zone-sessions-go-on-after-a-restart.md). Not touched here: the runtime's
singleton lock, checkout binding and native code (ADR-0199, another branch), which also declares `CHECKOUT_GONE`.

## Tasks

1. **Failing tests first** (`work-session/restart.int.test.ts`): a running turn is cut by an inventory without its
   session; the turn waits, the session starts, the runtime gets the continuation once and the queue follows.
2. **Data.** Migration: `work_prompts_pause_ck` also accepts `restart`; `work_sessions.start_wait`;
   `work_zone_policies.continue_after_restart`. New `app.due_work_start_orgs`. Closed lists:
   `OURS`, the upgrade test, the policy keys.
3. **The cut turn** (`continuity.ts`, new `restart.ts`): `cutTurn` decides and calls `requeueCut`. Callers: `onHello`,
   "lost the running turn", and `session.state: failed` straight after the turn's own error. The times of the last cuts
   stay on the prompt; an answer from the model does not clear them.
4. **A few at a time.** `onHello` starts nothing: it marks the sessions that wait. One distributor for each device
   (`runReturns`, `nextReturn`), in the background and one transaction for each item, starts sessions and lets turns go on
   (3 on a person's computer, 6 on a server). It runs when a turn or a start ends, and from `work_session.pause_scan`.
5. **Starts that fail.** One function gives transient or final and the sentence. The scan repeats due starts. Trying again
   works from `failed`.
6. **Contract and web.** Optional `WorkSession.resuming`; the session's line, **Continue now**, **Stop waiting** and
   **Try again**; the switch in the Work Zone rules. An older schema still reads a session that has the field.
7. **Children, bots and automations.** Tests that a child, a bot's session and an automation report only the end.

## Cases that need a test

Stop asked; approval open (goes on; the late answer is refused); a short network drop; owner changed; agent change waiting; folder session; launch from outside content; author or
device owner lost the right while it was off; sent but never started; joined and unjoined steers; two restarts in a row;
three cuts in an hour; 14 sessions with a limit of 3 until all finish, people first; a server's 6; Continue now; disk late, then back; folder gone; old runtime with the
folder gone; switch off; another organization's sessions.

## Separate

**Open at login** (macOS and Windows): a check item in the Runtime menu, off by default, offered once after pairing, with
`app.setLoginItemSettings`. It starts in the tray without a window. Own PR.
