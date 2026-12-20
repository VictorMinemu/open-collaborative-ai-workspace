# ADR-0086: Work Session participant permissions

## Status

Proposed. 2026-12-15.

Only the broad action clauses in [ADR-0030](0030-shared-work-zone-projects-and-session-visibility.md#one-audience-per-session-d-04-and-seeing-is-not-controlling-d-05) and [ADR-0051](0051-steer-a-running-work-zone-turn.md) are superseded by this decision. Their audience, authorship, delivery and runtime capability rules still apply. This decision adopts the [ADR-0079 ceilings](0079-work-zone-permission-templates.md) for persistent assignments.

## Context

A project can have readers, reviewers and people who submit work. A shared audience alone cannot decide who may reorder another person's work, inspect a diff or download a particular file. The API needs enough information to answer each request consistently after a change to a participant, project or policy.

## Decision

### Assign a ceiling

The platform resolves the current audience, membership, device, policy and action on each request. A template only reduces the resulting rights. An unassigned member keeps the independently resolved permissions. No deployment, session creation or transfer issues new grants.

A manager must be able to read the session, manage its visibility and exercise an independently granted `work_session.full_control`. Use `PUT /api/v1/work-sessions/:id/participants/:userId/template` for an existing eligible human participant. Send the desired template and the revision the manager saw. Zero means no assignment. On conflict, fetch the current assignment before deciding again. No one may change their own assignment or constrain the device owner through this endpoint. The device owner keeps the protections in ADR-0030. A participant called Owner does not become the creator or device owner.

The four ceilings are as follows. Every item still requires the resolver's separate approval.

| Template | Maximum retained actions |
| --- | --- |
| Viewer | VIEW |
| Reviewer | VIEW, COMMENT, FILES_VIEW, DIFF_VIEW |
| Collaborator | Reviewer actions plus PROMPT, STEER, QUEUE, FILES_REQUEST and FILES_DOWNLOAD |
| Owner | All fifteen actions, including REORDER_QUEUE, CANCEL, APPROVE, FILES_SHARE, TERMINAL_VIEW and FULL_CONTROL |

[Transfer to a new owner](0047-work-zone-session-ownership-and-agent-rename.md) remains a separate operation on an eligible service host. It requires an authorized human, current prompt and device-use rights and an eligible active session. The transaction rechecks the new creator's prompt right. Both participants keep their assignments. Transfer preserves history, the current turn and the device owner's rights.

### Provision explicit permissions

A manager with `rule.manage` creates each rule through `POST /api/v1/permission-rules`. Use `effect` equal to `allow`, `subjectKind` equal to `user` or `agent`, that principal's stable `subjectId`, the intended project unit as `scopeUnitId` and one exact `permission` from the table. Choose the narrowest eligible scope. Verify the returned rule ID and the participant's refreshed rights. Remove the rule through `DELETE /api/v1/permission-rules/:id` when access ends. A wildcard deny applies to every match. Wildcard allows, generic role grants and FULL_CONTROL cannot supply a missing named action.

| Action | Exact permission | Additional requirement |
| --- | --- | --- |
| COMMENT | `work_session.comment` | VIEW |
| STEER | `work_session.steer` | VIEW and PROMPT, a compatible live turn and device |
| QUEUE | `work_session.queue` | VIEW and PROMPT |
| REORDER_QUEUE | `work_session.reorder_queue` | QUEUE |
| CANCEL | `work_session.cancel` | QUEUE for a waiting prompt |
| FILES_VIEW | `work_session.files_view` | VIEW |
| FILES_REQUEST | `work_session.files_request` | FILES_VIEW |
| FILES_DOWNLOAD | `work_session.files_download` | FILES_VIEW and a current source decision for this file, viewer, session and exact rule |
| FILES_SHARE | `work_session.files_share` | FILES_VIEW |
| DIFF_VIEW | `work_session.diff_view` | VIEW |
| TERMINAL_VIEW | `work_session.terminal_view` | VIEW |
| FULL_CONTROL | `work_session.full_control` | VIEW, plus separate authority for the intended operation |

VIEW (`work_session.read`), PROMPT (`work_session.prompt`) and APPROVE (`work_session.approve`) retain their existing independent sources. For assigned sessions, losing VIEW removes every dependent action. Losing PROMPT also removes STEER, QUEUE and actions that depend on QUEUE. A human must decide an approval. An agent acting on a person's behalf must independently satisfy its own checks and the person's checks for the same target. Device and tool limits still apply. A tool approval and permission to start a session are separate decisions.

### Tell the acting member about a refusal

Record a denied protected operation independently of its rolled-back transaction. Keep authentication session and Work Session identifiers distinct. Recheck the actor's current read permission before sending a bounded, private `permission.denied` notification. Readers whose rights change receive an ID-only `work_session.access_changed` invalidation and fetch their own permissions again. Neither event belongs in shared session history. A participant who loses read access follows the existing removal flow.

## Consequences

Administrators must plan exact grants before enabling their corresponding actions. A stale control may be refused after the page rendered. The affected reader gets one accessible explanation and current rights. A member who cannot read the session receives the same missing response as for an unknown session and no private notification about that resource.

The [integration matrix](../../apps/api/src/modules/work-session/permission-templates.int.test.ts) exercises the four persisted templates through real project grants. Endpoint adoption and native qualification remain separate acceptance work.
