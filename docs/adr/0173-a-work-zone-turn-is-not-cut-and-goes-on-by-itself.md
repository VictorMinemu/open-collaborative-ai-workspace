# 0173. A Work Zone turn is not cut by what takes no right away, and goes on by itself

- **Status:** Accepted
- **Date:** 2026-12-29
- **Extends:** [ADR-0044](0044-subscription-account-pool.md), [ADR-0057](0057-model-proxy-for-the-account-pool.md)

## Context

Long Work Zone threads stopped with a 401 from the model proxy, or when the pool's accounts ran out of usage. Tests against
the real API and runs of Claude Code 2.1.358 and Codex 0.180.0 against a fake provider found these causes:

1. The proxy compared the running turn with the session's *current* model, so choosing a model for the next turn cut it.
2. Claude Code calls the model by itself after a turn ends (a background command that finishes wakes it). The proxy
   served only a turn in flight.
3. The credential lasts 12 hours and the daemon renews it only between turns, so a longer turn lost it.
4. Two requests met the same account limit. The second had been authenticated on the account the first one left, and
   got a 401.
5. Assign to me changes the session's epoch, but the process on the server kept the old credential, so the new owner's
   turns were refused until the daemon renewed it.
6. With no usable account, or a limit inside an answer already under way, the turn failed and nothing resumed it.

Two dispatched prompts at once, the other suspicion, cannot happen: the arbiter and the device event check exclude it.

## Decision

**A turn keeps its own grant.** The proxy checks the model, payer and attempt of the turn's execution grant, not the
settings for the next turn. A model list, a token count or a start-up probe needs a live session but no turn.

**An expired credential serves only the turn it already served.** Its signature is still read for 7 days after it
expires. It is accepted only for a turn dispatched before the expiry. Every other check (device, session state, epoch,
owner, runtime) runs on each request as before. The alternative, renewing it inside a running process, needs every
installed daemon and CLI to change.

**Background work belongs to the turn that left it.** For 4 hours from the end of the last completed turn, and no longer
whatever it asks, it is served under that turn's grant and paid by its author. The author's right to that turn, in the
same mode, is decided again for each request. A stopped, failed or waiting turn leaves nothing that may spend.

**A paused turn returns to the queue.** The proxy notes on the running prompt (`work_prompts.pause`) why it refused it:
`usage`, `account` or `access`. If the device then reports that the turn failed, the prompt goes back to `queued`, ahead
of everything but a pinned one. The ordinary arbiter sends it again and so decides rights, consent, mode, payer and
account anew. The runtime keeps the conversation, so it gets a fixed continuation, never the request again. Messages
that had joined the turn end with it; one that had not keeps its place. A prompt that never ran waits with its own text.

**No account means waiting.** The prompt is held with the first known reset. `work_session.pause_scan` offers waiting
sessions to the arbiter every minute. It reads rows only and asks no provider, so it also covers a restart of the API
and an account that was added or reconnected.

**A new credential means a new process.** `work_sessions.relaunch` marks a process whose credential is stale (Assign to
me, a refused credential). Before the next turn the existing retirement fence replaces it, with the same conversation.

**Attempts are bounded.** Attempts in a row without an answer from the model wait longer each time: at most 3 for
`access` and 20 for the others. Then the turn fails with a sentence that says to send a message.

**Loss of a right is never recovered:** an archived or ended session, a person's Stop, a revoked device, an author without
rights, another device, runtime or organization, or the turn of a former owner.

The CLI's own error for a paused turn is left out of the timeline. The session shows `waiting` (reason, time) with
**Continue now** and **Stop waiting**. Each refusal has its own sentence, and its own reason code in the server log.

## Consequences

- The server does all of this, so installed desktop apps and runtimes benefit without an update. A device from before
  signed identities (v0.6.8) has no retirement fence: it gets a new credential when its daemon renews it.
- While a later turn runs, the proxy cannot tell an earlier turn's background work from it. The running turn pays.
- Folder sessions (ADR-0072) pin their exact account and still close instead of waiting.
- A member without the right to queue who starts a turn with no account gets the reason (409 `no_account`), not a wait.
- A turn longer than about seven and a half days still loses its credential.
