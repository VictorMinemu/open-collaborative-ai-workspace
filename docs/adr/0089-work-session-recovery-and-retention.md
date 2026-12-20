# ADR-0089 · Work Zone session recovery and retention

## Status

Proposed. 2026-12-16.

## Context

Several participants may have an open view when the executing machine sleeps. They can lose the socket, the process or both. A sent prompt may already have run even when its acknowledgement is missing. A session can also be idle or marked settled for days while someone intends to continue it. Neither a disconnect nor inactivity establishes that the work ended.

## Decision

### Keep one session and one execution authority

The platform owns the session, author, queue, approvals and event log. The device reports the execution it can prove. An ordinary remote start requiring consent has a private admission for up to **24 hours** by database time. Until activation it has no running session, device command or public transcript. Refusal, withdrawal and expiry prevent activation. A later maintenance pass can erase overdue intent. The deadline applies even if that pass is delayed. Keep the separate checks in [ADR-0085](0085-work-session-admission.md).

Record the first committed `offlineSince` when the platform parks an active session. Keep that value through duplicate notifications and refreshes. Decide recovery from the current authenticated device and its inventory.

| Evidence | Decision |
| --- | --- |
| The device does not report its inventory | Keep the session parked. Retain waiting work without dispatch. |
| The device confirms the runtime survived | Reconcile the cursor and outstanding commands. Restore the corresponding active state on the same session. |
| The device explicitly reports the runtime missing | Retire obsolete commands and approvals. Check admission, identity, permissions and the execution binding again before issuing a replacement. Wait for the matching start acknowledgement before dispatching waiting work. |
| An earlier command may already have executed | Preserve the failed or uncertain outcome. Do not submit it again on a replacement runtime. |

Apply the existing device retirement, isolated folder and physical checkout protocols first. A replacement connection cannot advance a retired connection's work by supplying an unrelated acknowledgement. Keep the original command identity when resending to a surviving lease. Only work known to be unsent or refused before execution can return to the ordinary queue. Steer still requires its own join evidence. A late receipt for a completed turn can close its outstanding command without starting another execution.

Use [prompt operations and attempts](0087-work-prompt-identity-and-order.md) to distinguish a caller retry, a command receipt and billing. Use the [committed transcript](0088-work-session-transcript.md) to restore the answer. A transient display fragment carries no independent completion evidence.

### Keep completion, settlement and archive separate

Record `completedAt` once on entry to `completed`. An explicit reopen clears it. A late settlement must leave a terminal session terminal. Rename, settlement and inactivity do not start the completion clock. Leave historical completion unknown when evidence is absent.

The organization policy `completedArchiveDays` defaults to null. An authorized manager may select **1–3,650** elapsed days of 24 hours or explicitly disable the policy. A partial settings update that omits the field leaves the current choice intact. At minute 17 each hour the platform scans organizations and pages completed candidates by exact database timestamp and stable ID. It rechecks the session, completion timestamp, organization policy, project and current admission under lock.

Skip a busy or changed candidate. Exclude unresolved checkout conflicts, isolated folder preparations and pending conversions. Require a current eligible project, no outstanding commands, no active or queued prompts and no pending approval. Use the existing archive transaction and record the system action once. Keep history readable subject to current access, preserve existing summaries and leave the user's files in place. Earlier archives remain archived if the policy is disabled.

## Consequences

A client can distinguish waiting for the host from an ended session. An ambiguous execution can require a person to review the outcome before issuing new work. Scheduled archive is intentionally conservative and may run later than the first eligible instant. It provides no data erasure guarantee.

For rollout and recovery, see the [upgrade procedure](../operations/work-session-upgrade.md) and the [client contract](../workzone/session-core.md). The local continuity tests exercise a signed host and deterministic runtime fixtures. Physical sleep, production runtime credentials and installed desktop releases require separate evidence.
