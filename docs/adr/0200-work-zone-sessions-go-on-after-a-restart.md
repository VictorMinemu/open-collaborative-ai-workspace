# 0200. Work Zone sessions go on by themselves after a restart

- **Status:** Accepted
- **Date:** 2026-12-30
- **Extends:** [ADR-0178](0178-a-work-zone-turn-is-not-cut-and-goes-on-by-itself.md)

## Context

A computer ran out of memory and restarted with about 14 Work Zone sessions at work. When it came back, every session
was `failed` and none went on:

1. A session missing from the device's inventory had its running turn marked failed ("The device restarted").
2. All sessions of the device were started again at once.
3. A start that the device refused for a moment (`checkout_unavailable`) ended the session, with the code on screen.
4. Each child session (ADR-0158) told its parent that it had failed.

ADR-0178 already returns a turn to the head of its queue and sends a continuation, never the request again. It covers
usage, accounts and sign-ins, but not the loss of the process.

A normal quit, an app update and a runtime update close the link before they stop the sessions. The server therefore
sees all of them as it sees a crash: the next inventory lacks the session.

## Decision

**A turn cut by the loss of its process waits and goes on.** Its reason is `restart`. It applies only to a turn that the
device reported as started. It returns to the head of the queue, and the ordinary arbiter decides rights, consent, mode,
payer and account anew. The runtime gets a fixed text: the last step may have finished, stopped halfway or still be
running; check before repeating anything that changes state; say so if that cannot be known; background commands and
subagents of before are gone.

**Which losses count.** The device came back without the session, its runtime process ended by itself, or the runtime no
longer knows a turn that it had started. These stay final: a session a person ended or archived, a revoked device, a mode
nobody authorized, and a retirement (an expired approval, a new credential).

**An approval or a question that was open expires with the process.** The turn goes on, and the text says that it got no
answer and must be asked again if it is still needed. An answer to the old card is refused, so nothing runs without a new
decision. What had been allowed "for this session" ends with the process too, also when only the process ended: the new
process asks again. The conversation stays, because the allowance was never in it. Since v0.7 the server keeps it and
answers the device for one call at a time; Claude Code gets no permission update and Codex no approval for the session.
`apps/local-runtime/scripts/probe-resume-approvals.ts` proves it on the pinned CLIs (Claude Code 2.1.332, Codex 0.172.0):
both ask again in the resumed conversation, also when the project holds a rule that Claude Code had saved for itself.

**It does not go on** after a Stop; with a change of agent waiting; when the session has another owner now; in a folder
session (ADR-0072); when it was launched from outside content, whose one run is spent (ADR-0181); or when the platform
itself had stopped it. The turn then fails with a sentence that says why, and the rest of the queue continues as before.
A session that gets another owner while its cut turn already waits keeps that turn like any queued message: it runs only
if the person who wrote it may still write there today, and its use is charged to that person, never to the new owner.

**A turn the device may not have received is not sent again.** One that never left the server returns to the queue, as
today. One that left without a sign of having started is left to the person.

**One continuation for each cut.** The prompt itself returns to the queue, so two restarts in a row cannot make two. A
turn cut three times within an hour stops and waits for a person. A window of five minutes would not stop a turn that
takes the computer down, because a restart alone can take that long. **Continue now** starts the count again.

**A new conversation never starts empty.** The conversation is lost only when its folder cannot be proven, when the
session holds an approval from before v0.7 (the runtime itself was then told "for the session"), or when Codex had not
saved its thread. The first prompt of the new one then carries the bounded history of ADR-0158: in the sent copy only,
with its limits, quoted as untrusted. A cut turn gets the same fixed text as above, with its request, what had joined it
and its files. The timeline says in one line that the session goes on in a new conversation with a summary
(`runtime.thread_renewed`, written by the server; older pages ignore it).

**Sessions come back a few at a time.** The limit is 3 on a person's computer and 6 on a server (`hello.device.host`).
At most that many starts are in progress, and a cut turn goes on only while fewer turns than that run there. A place is
free when the resumed turn ends, not when it starts; a turn that waits for an approval holds none. Turns a person wrote go
first, then those of agents and child sessions, then sessions with nothing to do. The others show that they wait. A
message a person sends now is not held back, and **Continue now** passes the limit. The inventory only notes what waits;
one distributor for each device, under a lock, decides what comes next, and the minute's scan repeats it after a restart
of the API.

**A link that drops changes nothing.** Links end and return many times a day. What counts is the inventory of the next
one: a session that is in it is alive, and nothing of it is started or sent.

**A start that fails for a moment is tried again.** The device's codes decide:

| Code | Meaning | What happens |
| --- | --- | --- |
| `checkout_unavailable` | passing, or an older runtime that cannot tell | wait and try again |
| `project_folder_unavailable` | the project's folder does not appear or cannot be read (a disk not mounted) | wait and try again |
| `checkout_gone` (ADR-0199) | the folder or the copy no longer exists, or another is in its place | failed |
| no Git for a worktree, any other error | needs a person | failed |

The waits are 1, 2, 5, 10, 20 and 30 minutes, for 8 attempts in about an hour and a half. An older runtime sends
`checkout_unavailable` even when the folder is gone, so the limit is needed. The first start of a new session still fails
at once: its person is looking at it. While it waits the session is not `failed`, its queue is kept, and nobody is told
that it failed. A failed session shows a sentence and **Try again**, never a code. Trying again also continues the turn
that was cut.

**A parent hears of its child once, at the end.** A child that waits has not ended.

**The list of reasons that clients know does not change.** `WorkPauseReason` is a closed list, and a page that is already
open would discard the whole session on an unknown value. The new state travels in an optional field of its own
(`resuming`), which older clients ignore.

**The company can turn it off** (`continueAfterRestart` in the Work Zone rules, on by default). Then sessions come back,
a few at a time, and a cut turn waits for a person's message, as before.

## Consequences

- The server does this from the inventory, so installed apps and runtimes benefit without an update. Only the difference
  between a folder that is gone and one that is late needs a runtime with ADR-0199.
- With many sessions, the last ones wait for the first to finish. That is the purpose: starting all of them again would
  repeat the lack of memory.
- The limits are constants. The device does not report its memory.
- A background command that was still running after its turn had ended is lost, and that session is not woken.
- Codex says when it never saved a thread and opens a new one. Claude Code only fails the turn. A session whose first turn
  was cut before Claude Code saved anything therefore stops after three attempts, and **Try again** does not help: it
  needs a new session. This was already so; a later change can start a new conversation there too.
- Sessions that failed before this change are not continued by themselves. **Try again** brings them back.
