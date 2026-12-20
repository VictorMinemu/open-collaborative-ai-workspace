# Work Zone session contract

Use this guide when changing a controller, renderer, host adapter or file workflow. The platform owns the session ID, history, execution grants, approvals and queue. A runtime attaches to that session on one eligible device. A controller may reconnect from a different surface without creating a second session.

## Start and resume

HTTP paths below are relative to `/api/v1`. Use the signed-in member's current organization. Resolve the project and runtime by stable ID. Keep absolute paths on the executing machine.

1. Send `POST /work-sessions` with the operation ID for this intention. Retain it across an ambiguous response. Use `GET /work-admissions/by-operation/:operationId` to recover a remote request before considering another start.
2. Treat HTTP 202 as a pending request. A draft reserves IDs and has no execution or public history. The current host owner can review the limited request and the requester can withdraw it. The database applies a 24-hour deadline. A standing grant still needs the exact host, key generation, project, assignment when present, runtime and permitted mode. See [host consent](../adr/0085-work-session-admission.md).
3. Use the activated session ID. Read `GET /work-sessions/:id` to obtain one viewer's detail. The browser has no paired origin device. A proven sending device can differ from the executing host. Keep author, origin and execution device separate.
4. Subscribe to `ws:<id>` from the returned `lastSeq`. Apply durable frames once in order. A replay gap or replaced identity requires a fresh read. Drop privileged data before refreshing after withdrawal. Resume from the new authorized cut. Never merge an old response into a replacement login, even when the same person signs in again.
5. When the host is offline, display the persisted `offlineSince`. A foreground browser losing connectivity does not establish that the host disconnected. An absent device inventory leaves work parked. A matching authenticated inventory can reattach. See [recovery and retention](../adr/0089-work-session-recovery-and-retention.md) for confirmed loss and uncertain delivery.

## Change the queue once

A user operation, a prompt, an execution attempt and a device command have separate identities. A transport retry must reuse the same operation ID, target, body and expected versions. A changed decision gets a fresh ID. On conflict, fetch the latest authorized state and ask the actor to review it again.

| Entry point | Caller obligation |
| --- | --- |
| `POST /work-sessions/:id/prompts` | Submit on behalf of the signed-in author. Keep the requested delivery mode. A confirmed steer must identify its live target. |
| `PATCH /work-sessions/:id/prompts/:pid` | Supply `operationId`, `expectedVersion` and `expectedQueueRevision` from the reviewed state. Change one property per decision. |
| `DELETE /work-sessions/:id/prompts/:pid` | Use the same identity and concurrency checks for removal. Recheck cancellation authority. |
| `POST /work-sessions/:id/interrupt` | Bind the interrupt to the active prompt and attempt. A later turn cannot inherit that decision. |
| `POST /work-sessions/:id/approvals/:aid` | Read the current decision surface. Submit a choice only while the person can decide the pending request. |

Only the original authorized author can edit waiting text. A manager with separate rights can change scheduling without taking authorship. One run-next position precedes priority bands. Within a band the server resolves position, creation time and ID. A join, delivery, cancellation or permission change can make a previously available action stale. Render the returned execution mode and committed status. A socket reconnection supplies neither a second usage record nor authority to dispatch. See [prompt identity and order](../adr/0087-work-prompt-identity-and-order.md).

## Who can do what

Use the current reader's `viewerCan` and action-specific projections. The API makes a fresh decision for each operation. Membership, permission policy, the assigned ceiling, device authority and resource state all apply. An explicit denial wins.

| Assigned template | Maximum actions |
| --- | --- |
| Viewer | Read the session |
| Reviewer | Viewer actions, comments, file listing and diff viewing |
| Collaborator | Reviewer actions, prompts, steering, queueing, file requests and eligible downloads |
| Owner | Collaborator actions, reordering, cancellation, approval, sharing, terminal viewing and full control |

An assignment cannot make someone the creator or device owner. A missing assignment retains the ordinary resolver path. Use `PUT /work-sessions/:id/participants/:userId/template` with the observed assignment revision. Reject self-changes and re-read after conflict. Full control does not replace individual checks. The [participant contract](../adr/0086-work-session-participant-grains.md) lists all fifteen operations.

When a reader loses one action, clear its cached controls, dismiss protected details and cancel outstanding reads for that action. Retain the readable timeline and an unsent draft. A private refusal belongs only to its actor. If read access is lost, discard the session, transcript, queue, history hits, pending reads and any transient display. Render a neutral recovery route. An unknown ID and another tenant's session must be indistinguishable.

## Restore the same transcript

Keep the session ID, the durable stream sequence and the assistant byte position distinct. A page token is opaque. Keep it with its original account, organization, session or search and direction. Discard it when that context changes. Resolve a rejected or stale position from a current authorized read.

| Read | Shape and use |
| --- | --- |
| `GET /work-sessions/:id` | Apply the detail at `lastSeq`. The event window holds up to 1,500 rows. Follow `assistantPrefixes.nextCursor` as `checkpointCursor` on this same route to read earlier unfinished ranges in groups of at most 32. Keep the original cutoff. |
| `GET /work-sessions/history` | Pass a nonblank `q` of up to 160 characters and an optional `cursor` from `nextCursor`. The default is 20 hits. Only authorized titles, current prompts and final assistant text can match. |
| `GET /work-sessions/:id/transcript` | Page 30 rows by default. A hit's `cursor` becomes inclusive `before` on the first page. For subsequent requests use either returned `before` or `after`, each exclusive. Both history endpoints accept a decimal `limit` from 1 through 50. |

For each attempt and message, join checkpoint ranges by byte offset up to the committed high-water mark. Count overlapping identical ranges once. If a hole or conflicting byte appears, refresh from a consistent cut. Apply a final message as the authoritative replacement for that answer. An interrupted prefix stays visibly incomplete. A later attempt may legitimately reuse a message ID. Never merge across attempts. Keep the old attempt and its usage distinct. See [transcript recovery](../adr/0088-work-session-transcript.md).

## Presence, following and terminal output

Use the visible session's existing subscription. Start activity only after the current viewer has joined presence. A refreshed HTTP detail can precede the new presence snapshot. Let the next real action produce a new signal. Never queue a lost typing signal through a permission change or socket loss.

The service derives **Controlling** from the active execution. **Viewing diff** requires current access to changes. **Typing** requires authority to prompt. **Following** requires an active follow. A passive foreground reader is **Active**. A background or idle connection can become **Away**. A second tab can remain active independently. Collapse per reader in that order and ignore older generations. An activity signal contains no draft text and has no place in the transcript.

Use bodyless `PUT` and `DELETE` on `/work-sessions/:id/follow` for the signed-in viewer. An eligible follower can receive a waiting approval, a completed prompt, task completion or failure, host disconnection and a direct mention. The primary approver gets the actionable notice in place of a duplicate informational notice. One host disconnect can cover multiple sessions for the same person. Always re-read the linked source using current authority. Following grants no approval rights. A new follow cannot recover an earlier subscription's notices.

Keep three kinds of output separate.

- **Assistant answers** use the attempt and message checkpoint contract.
- **Command output** is a bounded, sanitized live view for the currently permitted terminal reader. Keep bytes out of replay, general search, exports derived from session history and the assistant buffer. Clear the display when authority changes.
- **Lifecycle events** are safe summaries. Use the server's outcome to distinguish interruption, failure, cancellation and completion. An absent final answer, an idle adapter and an archived session each have different meanings.

## Handoff to artifact workflows

Obtain current host consent before asking an adapter to access a working tree. A runtime must resolve a selected file on the authorized host. A session ID, file name, successful prompt or open share does not by itself authorize a transfer. Keep the execution binding and selected file identity current through staging and publication. The server owns the publication decision and the durable event.

Decide listing, preview, download and sharing separately. A preview must not disclose the original to a view-only reader. Bind each decision to the exact resource version and current recipient. Recheck on open, redemption and continuation. Withdraw stale links and cached content on revocation, including in a mounted second tab. Keep private paths, transport URLs and material used to protect stored data out of chat and audit. These are integration requirements for Phase 12.

## Operational limits

Automatic archive of completed sessions is off by default. An organization can set `completedArchiveDays` to 1 through 3,650 elapsed days. Only a confirmed completion starts that clock. Reopening clears it. Automatic archive neither purges history nor transfers ownership. See the [upgrade procedure](../operations/work-session-upgrade.md).

The local continuity scenario uses two separate browser contexts, a signed fixture device and synthetic runtime output. It compares durable identities and usage after reattachment and reads archived history from both contexts. The companion role change exercises a stale action in transit, a private refusal, a restored draft and a fresh decision. The database tests cover both adapter fixtures and a replacement daemon with a signed inventory. Local browser and database results are recorded in the [execution report](../../.planning/phases/10-worksession-core/10-27-SUMMARY.md). Physical sleep and wake, installed app restart on each operating system, production credentials and live provider execution require separate evidence.
