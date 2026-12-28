# ADR-0140 · Sessions from before host consent come back without approval

**Status** Accepted. Amends [ADR-0085](0085-work-session-admission.md) for one case.

**Date** 2026-12-28

## Context

ADR-0085 asks a device's owner to consent before a teammate's session runs on their machine. Sessions created on 0.6.8
had no such consent, so the first signed hello of a 0.7 runtime asks the owner once about each of them, in Settings ›
Devices only, for 24 hours. ADR-0085 makes an expiry final.

On 2026-12-20 production went to 0.7 and the team's shared server stopped its teammates' sessions. The staging copy of
that data shows what the consent step adds: on its first signed hello (2026-12-21 05:23) the server's owner was asked
about 39 teammate sessions from 2026-12-16 to 12-18. Nine were approved. Thirty went unanswered, expired a day later and
have stayed in "Host offline" through every redeploy since. Production still runs 0.6.8, with 61 idle, 13 completed and
3 failed teammate sessions on that server, and would strand the same way.

Under 0.6.8 the owner had already let those teammates run on the device by sharing it. Asking again at upgrade time
adds a step nobody expects and loses work when it is missed.

## Decision

- A teammate's session on someone else's device that is **older than the device's first signed identity** (its
  earliest `device.identity_bound` audit event) is admitted with no owner request. It must also never have changed hands
  (no `work_session.assigned` event), be a person's session on an ordinary folder, and not be archived.
- Only a session with no request, or whose request **expired with nobody acting on it**, qualifies. A refusal, a
  withdrawal, a decision that came after the deadline, a pending or accepted request and a grant stay as ADR-0085 left
  them.
- The device's signed hello admits it. So does its creator's own prompt on a finished one, which has no hello to wait
  for. In both cases the creator must still be allowed to launch it at that moment: membership, project access, module
  access, device sharing, device revocation and the mode cap are checked as for any launch. If they refuse, nothing is
  written and nobody is asked, and the next hello or prompt decides again.
- The admission is recorded exactly as an owner's acceptance, on the owner's standing authority: one `activated` row
  decided by the current owner and bound to their key generation, project and runtime, with the four revisions
  ADR-0085's eligibility already requires, so that check is unchanged. It is marked `grandfathered_at` and gets one
  `work_admission.grandfathered` audit event (system actor, identifiers only). Migration
  `20270101095500_grandfathered_admissions` adds the column, a check that ties it to that shape and an index for the
  two audit marks. `app.grandfather_work_session` (in `post-migrate.sql`, like every ADR-0085 function) is the only code
  that sets it.
- The session then restarts as on any reconnect: a 0.6.8 thread that can never be proved starts fresh on the same
  project, keeping its history.
- Sessions created on 0.7 keep ADR-0085 unchanged. Every 0.7 launch on someone else's device records its admission
  when it starts, and a device signed from its pairing has no earlier sessions.

## Consequences

- Upgrading from 0.6.8 needs no owner approval for existing sessions. Staging's 30 expired sessions come back on the
  next hello after this change is deployed.
- The owner keeps every way to take such a session back that an accepted one has: stop sharing the device or the
  project, remove the teammate, re-key or revoke the device, or archive the session. None of them admits it again.
- Both marks are append-only audit rows the API role cannot change or delete. An extra row can only narrow the rule.
- A session that changed hands on 0.6.8 still asks its owner once, because the rule cannot tell when that happened.
  Production has none.
- A request still pending when this is deployed is left to its owner. If it expires unanswered, the next hello admits
  the session.
