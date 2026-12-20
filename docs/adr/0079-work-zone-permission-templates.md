# ADR-0079 · Work Zone session permission templates

**Status** Accepted

**Date** 2026-12-14

## Context

[PRD §29](../prd/PRD.md#29-work-zone-permissions) lists fifteen actions. Alex can prompt, queue, view files and download one permitted file in [Scenario A](../prd/PRD.md#scenario-a--multiplayer-coding). A session reader may hold other rights through organization policy, a unit or a device. Membership and file sharing can change between a preview and a download.

## Decision

The API accepts a participant template only from trusted session facts. The [resolver](../../apps/api/src/modules/organization/permissions/resolve.ts) applies it as a ceiling on that principal's existing grants. The [audience rule](0030-shared-work-zone-projects-and-session-visibility.md) still decides who may see the session. Its `viewer` relation carries no template assignment. With no assignment, existing session permissions retain their previous behavior.

The [contract](../../packages/contracts/src/permissions.ts) maps each action to a single permission. A check mark means the template admits the action if all other checks pass.

| PRD action | Permission | Owner | Collaborator | Reviewer | Viewer |
| --- | --- | :---: | :---: | :---: | :---: |
| VIEW | `work_session.read` | ✓ | ✓ | ✓ | ✓ |
| COMMENT | `work_session.comment` | ✓ | ✓ | ✓ | |
| PROMPT | `work_session.prompt` | ✓ | ✓ | | |
| STEER | `work_session.steer` | ✓ | ✓ | | |
| QUEUE | `work_session.queue` | ✓ | ✓ | | |
| REORDER_QUEUE | `work_session.reorder_queue` | ✓ | | | |
| CANCEL | `work_session.cancel` | ✓ | | | |
| APPROVE | `work_session.approve` | ✓ | | | |
| FILES_VIEW | `work_session.files_view` | ✓ | ✓ | ✓ | |
| FILES_REQUEST | `work_session.files_request` | ✓ | ✓ | | |
| FILES_DOWNLOAD | `work_session.files_download` | ✓ | ✓ | | |
| FILES_SHARE | `work_session.files_share` | ✓ | | | |
| DIFF_VIEW | `work_session.diff_view` | ✓ | ✓ | ✓ | |
| TERMINAL_VIEW | `work_session.terminal_view` | ✓ | | | |
| FULL_CONTROL | `work_session.full_control` | ✓ | | | |

The twelve new permissions require exact allow rules naming the user or agent. A unit-scoped allow must cover the session's resource path. Tool conditions must match. Existing roles, general rules for a role or everyone, and wildcard allows grant none of these additions. Wildcard denies still apply, including the Work Zone [module restriction](0024-module-access-per-unit.md). Device revocation blocks all twelve.

On assigned sessions, every dependent action requires VIEW. STEER and QUEUE also require PROMPT. REORDER_QUEUE and CANCEL require QUEUE. FILES_REQUEST, FILES_DOWNLOAD and FILES_SHARE require FILES_VIEW. Apply prerequisites after denials and intersection with the human, repeating until the set stops changing. FULL_CONTROL cannot restore a denied action. Only Owner can retain separately authorized configuration, archive, visibility and interruption of a running turn. CANCEL concerns a queued prompt. An agent cannot approve. Existing sole-approver checks and [device Full access controls](0012-full-access-mode-and-shared-devices.md) remain independent.

For download, the requested session and file IDs must match a fresh source decision for that exact principal. The file authority supplies active membership, current ownership or a live share and the ID of the applicable exact download rule. A share, earlier URL or template alone cannot authorize bytes. For an agent acting for a person, resolve each principal independently for the same session and file. Apply both results. The person cannot lend a grant to the agent.

## Consequences

The [matrix tests](../../apps/api/src/modules/organization/permissions/work-zone-templates.test.ts) exercise all sixty cells and the separate file checks using synthetic server facts. The live session builder and service tests follow in 08-10. Durable participant assignment and route adoption belong to Phase 10. The file authority must re-resolve the source and current viewer at issuance and redemption, including after a share or membership changes. These changes create no participant rows, public inputs, links or device capabilities.
