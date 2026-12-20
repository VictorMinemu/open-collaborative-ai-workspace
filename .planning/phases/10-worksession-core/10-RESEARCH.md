# Phase 10 · WorkSession Core — Research

<!-- DATA_ujlxtive_START -->
**Researched** 2026-12-14 · **Overall confidence** MEDIUM · **Scope** Source review for planning. No builds, tests, migrations, credentials or live systems used. [VERIFIED: GSD init.phase-op 10] `"phase_number": "10"`
<!-- DATA_ujlxtive_END -->

<user_constraints>
## User Constraints

<!-- DATA_mk5zizwm_START -->
No separate phase context was supplied. Use the English PRD, accepted ADRs, requirements and roadmap. Treat implementation proposals below as recommendations pending the integrated dependency handoff. [VERIFIED: GSD init.phase-op 10] `"has_context": false` [VERIFIED: AGENTS.md:7-9,106-114] `PRD is authoritative.`
<!-- DATA_mk5zizwm_END -->

<!-- DATA_2te196g9_START -->
- Keep the integration work first. Plan the fourteen open requirements alongside it. Execute after Phases 8 and 9. Keep Phase 11 responsible for the broader interface and Phase 12 for artifacts and cross-surface acceptance. [VERIFIED: .planning/STATE.md:4-11,28-37,91-92] `status: executing`, `Phase 10 needs both.` [VERIFIED: .planning/ROADMAP.md:3183-3212] `provable from the API`, `**UI hint**: no` [VERIFIED: .planning/research/DELIVERY-QUEUE.md:89-112,123-132] `these 14 rows`
- Preserve WZ-02 and WZ-07 as regression controls on every slice. Include desktop-originated requests, two controllers, redelivery and delayed acknowledgements. [VERIFIED: .planning/REQUIREMENTS.md:255-262] `go through the Control Plane`, `concurrent controllers never interleave`
<!-- DATA_2te196g9_END -->
</user_constraints>

## Summary

<!-- DATA_9r8itso1_START -->
Lead with a real cross-member session. An eligible requester submits a first prompt on another member’s host. The session stays in draft until the host consents. A single accepted decision releases provisioning, one command acknowledgement releases the queue and a permitted participant observes one attributable turn. Prove that withdrawal before launch prevents every dependent effect. The current start already validates the actor and project, selects an account, creates a conversation, sets `status: "provisioning"` and enqueues `"session.start"`. Put admission before effectful selection, title generation, bundle preparation and dispatch. [VERIFIED: apps/api/src/modules/work-session/start.ts:234-258,313-334,443-455,489-546,581-589,732-736] [VERIFIED: apps/api/src/modules/work-session/service.ts:1121-1141,2768-2771] `sessionSkills`, `tryDispatch`
<!-- DATA_9r8itso1_END -->

<!-- DATA_fzgfqscl_START -->
Extend the current resolver, locked arbiter, replay stream and host adapters. The most important races occur after an early check, when a queued prompt runs, a hydrated command leaves the server, a diff returns, an approval expires or a subscriber catches up. Require a fresh decision at those points. Keep session history inside Work Zone and leave general search unchanged. [VERIFIED: apps/api/src/modules/work-session/assign.ts:131-150] `the dispatcher re-checks an author's device cap, not their audience` [VERIFIED: apps/api/src/modules/device/hub.ts:1322-1327,1376-1385] `hydrateCommand` [VERIFIED: docs/adr/0064-unified-search-and-web-research.md:76-84] `Work Zone sessions are excluded.`
<!-- DATA_fzgfqscl_END -->

## Architectural Responsibility Map

<!-- DATA_82nfodky_START -->
| Capability | Primary owner | Supporting owner | Planning boundary |
| --- | --- | --- | --- |
| Admission and lifecycle | Work Session API | Device module and tenant DB | One `createWorkSession` for human, proposal and sponsored starts. [VERIFIED: apps/api/src/modules/work-session/index.ts:347-368] |
| Audience, templates and effects | Organization resolver | Work Session facts and RLS | Use `sessionResourceOf`, including the list and batch paths. [VERIFIED: apps/api/src/modules/work-session/facts.ts:30-46,82-96,117-159] [VERIFIED: apps/api/src/modules/work-session/service.ts:436-453] |
| Prompt identity, ordering, audit and approvals | Work Session API | PostgreSQL and Device Hub | Keep the owner of `tryDispatch` responsible for dispatch. The device reports outcomes. [VERIFIED: apps/api/src/modules/work-session/service.ts:1307-1343,1380-1437] |
| Git, steering, recovery | Local Runtime adapter | Device Link and API | Pinned base, current tree and execution stay on the host. The API controls disclosure and resume. [VERIFIED: docs/prd/PRD.md:939-964,1248-1266,1582-1603] `Commit at session start` |
| Transcript, replay and history | Work Session and Realtime APIs | Stream storage and client reducer | Reuse `appendEvent` and `replay`. Apply the same reader policy before returning search hits or a replay. [VERIFIED: apps/api/src/modules/realtime/service.ts:239-251,372-399] |
| Presence and following | Realtime and Work Session APIs | Redis, notices, clients | Keep connection state transient and subscriptions durable. Recheck recipients before delivery. [VERIFIED: apps/api/src/modules/realtime/presence.ts:5-25] `expiry time` [VERIFIED: apps/api/src/modules/work-session/approval-notices.ts:9-15,42-71] `workApprovalRecipients` |
<!-- DATA_82nfodky_END -->

<phase_requirements>
## Phase Requirements

<!-- DATA_xfui63iu_START -->
Requirement descriptions are verbatim. Use the updated PRD headings for presence, prompting, queue, identity, permissions, follow and Git. [VERIFIED: docs/prd/PRD.md:989-1095,1181-1192,1582-1603] `25. Work Zone Presence`, `29. Work Zone Permissions`, `32. Follow Session`, `46. Git Integration`
<!-- DATA_xfui63iu_END -->

<!-- DATA_la0qoorm_START -->
| ID | Requirement as registered | Research and validation |
| --- | --- | --- |
| WZ-01 | A WorkSession is a server-owned entity with project, execution host, runtime, model, permission mode, git state and lifecycle draft → provisioning → idle / running / waiting_approval / host_offline → completed / failed → archived (PRD §19–23) | 1 · Lifecycle [VERIFIED: .planning/REQUIREMENTS.md:255-255] |
| WZ-03 | Session participants have permission templates; every action is checked against the grains server-side and denied actions emit a visible `permission.denied` event (PRD §28) | 2 · Authority [VERIFIED: .planning/REQUIREMENTS.md:257-257] |
| WZ-04 | Every prompt records `prompt_id`, author, origin device, session, created_at, execution mode and status, and appears in the audit log even when executed on another user's device (PRD §27) | 3 · Provenance [VERIFIED: .planning/REQUIREMENTS.md:258-258] |
| WZ-05 | Shared multi-author Prompt Queue: participants with the right grains can add, edit (before start, versioned), remove, reorder, change priority and run next; the queue is persisted and survives host disconnect (PRD §26) | 3 · Queue [VERIFIED: .planning/REQUIREMENTS.md:259-259] |
| WZ-06 | Prompt modes Steer, Queue and Interrupt; Steer is offered only when the adapter reports `supportsSteer`, otherwise it degrades to head-of-queue (PRD §25) | 3 · Delivery modes [VERIFIED: .planning/REQUIREMENTS.md:260-260] |
| WZ-08 | Approval requests from the runtime surface to all participants; only holders of `APPROVE` can approve once, allow for session, or deny with comment; unanswered approvals time out to deny and expire on daemon restart (PRD §39, §73) | 4 · Decisions [VERIFIED: .planning/REQUIREMENTS.md:262-262] |
| WZ-09 | Session events stream to participants in realtime with cursor replay; assistant deltas are coalesced into checkpointed rows; high-volume tool/command events are stream events only | 4 · Replay [VERIFIED: .planning/REQUIREMENTS.md:263-263] |
| WZ-10 | Git state header and changed-files/diff view are computed on the host and exposed behind `DIFF_VIEW`; only repo-relative paths appear (PRD §42, §48) | 5 · Git [VERIFIED: .planning/REQUIREMENTS.md:264-264] |
| WZ-11 | Session presence states Controlling / Viewing diff / Typing / Following / Away are shown in the header (PRD §24) | 5 · Presence [VERIFIED: .planning/REQUIREMENTS.md:265-265] |
| WZ-12 | User can follow a session without controlling it and receive its notifications (PRD §31) | 5 · Following [VERIFIED: .planning/REQUIREMENTS.md:266-266] |
| WZ-13 | Sessions resume after daemon restart, app restart or host sleep by replaying the event log and reattaching the runtime session; the UI shows "Host offline since …" and queued prompts wait (PRD §107.2) | 1 · Recovery [VERIFIED: .planning/REQUIREMENTS.md:267-267] |
| WZ-14 | When a session is created on another member's device, the host must accept (or have pre-authorised the project/team) before the runtime launches | 1 · Host acceptance [VERIFIED: .planning/REQUIREMENTS.md:268-268] |
| WZ-15 | Sessions can be renamed and archived; completed sessions auto-archive after a configurable period | 5 · Archive [VERIFIED: .planning/REQUIREMENTS.md:269-269] |
| WZ-16 | Session history is searchable and the event log serves as the transcript (PRD §29 History) | 5 · History [VERIFIED: .planning/REQUIREMENTS.md:270-270] |
<!-- DATA_la0qoorm_END -->
</phase_requirements>

## Project Constraints (from AGENTS.md)

<!-- DATA_0ut8881n_START -->
- Use the Control Plane for session, history, permissions, queue and audit. Keep identities first-class, references stable, one writer per tree and only normalized adapter events. Use the Agent Channel API for bots, keep local work local, intersect every permission layer and honor explicit denies. Support self-hosted Compose. [VERIFIED: AGENTS.md:15-32] `Multiple controllers, one execution authority.`
- Use strict TypeScript, Zod boundaries, public `index.ts` interfaces, explicit Fastify wiring, tenant-scoped `withTenant()`, Drizzle and PostgreSQL RLS. Keep cursor replay and Redis. Avoid new packages and services. Maintain licensing boundaries and the existing self-hosted clients. [VERIFIED: AGENTS.md:38-41,61-62,67-79,109-117] `Contracts first.`
- Preserve command grants, owner and sponsor restrictions, bot taint, file transfers, skill bundles, local-folder privacy, personal browser rules, proxy/account boundaries, per-reader fields, scoped approvals and typed notice insertion. Keep confidential content out of logs and jobs. [VERIFIED: AGENTS.md:50-59,62-65,69-78] `per-user delivery`, `ids-only jobs`
- Keep `SecretReference`, local-only absolute paths, `contain()`, `redact()`, unknown `runtime.raw` and pinned adapter fixtures. Use no daemon TCP listener, CLI scraping, raw provider IDs or unreviewed plugins. Keep bypass behind ADR-0012. Treat external content as untrusted. Audit sensitive actions with actor, user, agent, device, session, tenant, resource, outcome and timestamp. [VERIFIED: AGENTS.md:21-32,62-62,124-139]
- Write English docs and code. Add superseding ADRs for decisions, preserve accepted ones. Use small scoped Conventional Commits only after `pnpm verify` on the exact tree. Require red-first colocated tests, real ephemeral PostgreSQL, tenant denial on every new query path, issue-linked exceptions for `any` or `@ts-ignore`. Require explicit approval for destructive commands, non-ephemeral migrations and pushes to main. [VERIFIED: AGENTS.md:93-117,129-136]
- Follow GSD progress, delivery queue, planning and execution workflows. Preserve GSD blocks, evidence, volumes, isolated profiles and machine locks. Coordinate one writer per shared file. No per-wave PR or external CI during integration. Report failures, commands, skips and unverified platforms. [VERIFIED: AGENTS.md:141-161] `Give each file one writer.` [VERIFIED: .planning/research/DELIVERY-QUEUE.md:11-25] `Preserve the first failure`
<!-- DATA_0ut8881n_END -->

## Standard Stack

Use the existing workspace pins. The table records literal manifest declarations, without any new installation, registry recommendation or claim about latest versions.

<!-- DATA_jk49rqos_START -->
| Layer | Pinned project evidence |
| --- | --- |
| Core | `"packageManager": "pnpm@12.8.1"`, `"node": ">=24.22.1 <25"`, `"typescript": "7.0.2"` [VERIFIED: package.json:5-8,33-41] |
| API | `"fastify": "5.12.5"`, `"zod": "4.6.5"`, `"redis": "6.2.1"` [VERIFIED: apps/api/package.json:52-77] |
| Data and jobs | `"drizzle-orm": "1.0.0-rc.4"`, `"pg": "8.23.0"`, `"pg-boss": "12.38.0"` [VERIFIED: packages/db/package.json:13-26] |
| Supporting | `"vitest": "5.0.2"`, `"@playwright/test": "1.64.1"`, `"@biomejs/biome": "2.5.14"` [VERIFIED: package.json:33-41] |
<!-- DATA_jk49rqos_END -->

## Package Legitimacy Audit

<!-- DATA_jpmlqqzz_START -->
No new dependencies proposed. Keep the lockfile intact. Reopen package provenance and version checks only if a plan introduces an external installation. [VERIFIED: AGENTS.md:7-9] `Add packages only when needed.`
<!-- DATA_jpmlqqzz_END -->

## Architecture Patterns

### Dependency handoff

<!-- DATA_9t5ug2an_START -->
1. Refresh the plan on the accepted combined revision. Verify both ends of the Phase 8 protocol, the runtime-specific `supportsSteer` and `supportsResume` flags, server-owned event directions, committed high-water marks, real command outcomes and the active connection and generation check at every effect. Use the negotiated inventory before replay. Keep graceful `drain: 1` and `drain.ack` separate. These are dependencies, with no Phase 8 pass inferred. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-02-PLAN.md:84-107] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-03-PLAN.md:75-86] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-04-PLAN.md:82-104] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-17-PLAN.md:77-88] [VERIFIED: docs/adr/0076-device-link-ordered-shutdown.md:16-29]
2. Consume the actual Phase 8 role matrix, subscription guards, signed device fixtures and public APIs. The plan explicitly says `Durable participant assignment and broad route adoption remain Phase 10 work.` [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-10-PLAN.md:72-88] `A resource with no assignment retains its previous decisions.` [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-06-PLAN.md:22-26,77-88]
3. Require Phase 9 evidence for two real adapter mappings, mode caps including ADR-0012 opt-in, base and current commits, alias-safe single writer/worktree behavior, authenticated local control, sleep and daemon supervision. Confirm versioned capability and origin-proof interfaces on the merged branch. Keep signed/native acceptance with its owner. [VERIFIED: .planning/ROADMAP.md:3165-3188] `RUNTIME-05, RUNTIME-08, RUNTIME-10`, `DESK-05` [VERIFIED: .planning/research/DELIVERY-QUEUE.md:79-87] `no orphaned daemon`
<!-- DATA_9t5ug2an_END -->

### System Architecture Diagram

<!-- DATA_dsxbyc4k_START -->
Recommended end-to-end slice and failure branches, grounded in the PRD `Prompt Arbiter` and `Device Relay`. [VERIFIED: docs/prd/PRD.md:888-912,939-964,1356-1380]
<!-- DATA_dsxbyc4k_END -->

<!-- DATA_bv5s7d0a_START -->
```text
Authenticated controller or sponsored action
    → tenant + live audience + resolver + host scope
         ├─ hidden → uniform missing response
         ├─ known but denied → private explanation + denial audit
         ├─ host decision required → draft → owner decision → recheck
         └─ eligible → locked transition + queue revision + audit + durable command
                          → commit → verify active device + authority → outbound relay
                              ├─ offline → park queue → reconcile inventory and receipts
                              └─ adapter → acknowledgement + normalized progress
                                    → validate authority, turn, sequence and direction
                                    → checkpoint / approval / terminal transition
                                    → committed cursors → authorized replay and live view
                                    → eligible followers → deduplicated private notice
```
<!-- DATA_bv5s7d0a_END -->

### 1. Admission and lifecycle · WZ-01, WZ-14, WZ-13

<!-- DATA_2wz6d038_START -->
- The actual session enum starts at `"provisioning"`. Active cases are `"provisioning"`, `"idle"`, `"running"`, `"waiting_approval"`, `"host_offline"`. Terminal values are `"completed"`, `"failed"`, `"archived"`. Add the roadmap’s `draft` to the shared contracts and persisted state, keep it outside active enumeration and prohibit device-originated activation. Explicitly guard transitions before append, including late runtime state after archive. [VERIFIED: packages/contracts/src/session-events.ts:64-73] [VERIFIED: packages/db/src/schema/app.ts:2200-2219] [VERIFIED: apps/api/src/modules/work-session/states.ts:9-19] [VERIFIED: apps/api/src/modules/work-session/service.ts:3656-3692] [VERIFIED: .planning/ROADMAP.md:3191-3191]
- Admission must intersect `work_session.create`, `device.use`, project access, availability, audience, settings cap, mode and special-route restrictions. The current cap starts with `device.shared ? device.shareMaxMode : null` and grants target `["user", "unit"]`. Keep those semantics for eligibility and historical visibility. Require distinct owner consent for another member’s host. Never infer project consent from broad sharing, a seat, an administrator role, a personal grant or a fallback cap. [VERIFIED: apps/api/src/modules/work-session/start.ts:251-334] [VERIFIED: apps/api/src/modules/device/access.ts:44-79] [VERIFIED: packages/db/src/schema/app.ts:1814-1834] [VERIFIED: apps/api/src/modules/work-session/start.int.test.ts:764-773]
- Bind one pending request to tenant, verified host owner and device, session, requester, exact project or team, runtime, mode and revision. Revalidate requester facts **as the requester**, preserving the host decision actor separately. The start function asserts `ctxOfTx.userId !== actor.userId`. Consume a single-use acceptance under the same locks as activation. Scope reusable preauthorization to an explicit owner grant with revocation and current membership. Competing accept, reject, withdrawal, key replacement and stale retries must produce at most one launch. Reuse a session-bound record on resume, never consume a second launch or silently elevate a changed request. [VERIFIED: apps/api/src/modules/work-session/start.ts:234-252,443-455,489-546,547-588] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-17-PLAN.md:77-88]
- Draft creation may persist a minimal request and intended first prompt privately. Hold public audience emission, title prompts, pool choice, credentials, transfers, skills, bot wakes, summaries, scratch provisioning and ordinary follow notifications until authorized. Show only the minimum decision details to the eligible host. Record acceptance, refusal and revocation with IDs and outcome. Enforce equivalent checks on proposals, sponsored bots and resumed starts while preserving scratch and reserved-folder restrictions. [VERIFIED: apps/api/src/modules/work-session/index.ts:347-368] `createBotSessions` [VERIFIED: apps/api/src/modules/work-session/start.ts:263-304,531-546,732-736] `reserveScratch`, `requestTitle` [VERIFIED: apps/api/src/modules/work-session/service.ts:1013-1055,1121-1141] `memory_growth.completed`, `work_session.summarize`
- Persist the first offline timestamp once, clear on confirmed return, keep `Host offline since …` reliable across refresh. Distinguish same-process reconnect, unknown inventory, known missing runtime, true revocation and folder loss. Reconcile surviving approvals and in-flight turns first. Requeue only provably unstarted commands, supersede stale commands and expire obsolete approvals. Resume through `resumeRuntimeSessionId`. Treat an uncertain running turn as interrupted or failed according to existing evidence, never blindly repeat a side effect. [VERIFIED: .planning/REQUIREMENTS.md:267-267] [VERIFIED: apps/api/src/modules/work-session/service.ts:1135-1140,2087-2100,2131-2229,2263-2290] `requeueUnstarted`, `finishFolder` [VERIFIED: apps/api/src/workzone.int.test.ts:606-632] `the in-flight prompt fails and the session is resumed`
<!-- DATA_2wz6d038_END -->

### 2. Participant authority and visible denials · WZ-03

<!-- DATA_t6bfmcca_START -->
- Store an optional template assignment per tenant, session and principal with revision, assigner and removal history. Resolve through `app.work_session_access`, `checkMcpAudience` and the Phase 8 ceiling in the existing resolver. Load it consistently in single, batched and list facts. Keep `conversationMembers` as participation only and `work_session_grants` as audience. Preserve device-owner, departed creator, administrator, reserved folder and retained MCP restrictions. Invalidate live and cached permissions even when read remains. [VERIFIED: apps/api/src/modules/work-session/facts.ts:14-46,82-96,117-159] [VERIFIED: apps/api/src/modules/work-session/start.ts:527-532,631-642] [VERIFIED: packages/db/src/schema/app.ts:2531-2556] [VERIFIED: apps/api/src/modules/organization/permissions/policy.ts:39-44,272-282] `"creator_left"`, `"mcp_blocked"`
- Candidate assignment policy A1 [ASSUMED]. Require the existing audience-management decision plus a specific management decision for changing a ceiling. Prevent self-elevation, deletion to lift a restriction, unauthorized reassignment of owner rights and loss of host safety controls. Re-evaluate assignments on transfer and audience changes. Preserve active work under the existing `Assign to me` rules. [VERIFIED: AGENTS.md:58-58] [VERIFIED: apps/api/src/modules/work-session/assign.ts:65-80,125-155,236-259] `proxyEpoch`
- Enforce the merged Phase 8 matrix for owners, collaborators, reviewers and viewers at the effect. Map immediate prompt, enqueue and queued edit, reorder/priority/run-next, queued cancellation, steer, running interrupt and approval separately. Check file view/request/download/share, terminal view, comment and diff where their actions or disclosures exist. Preserve configure, archive, visibility, tool and device checks. Full control cannot override a deny. Gate attachment metadata in prompt snapshots and replay as well as downloads. Cover initial prompts, slash commands, retries, bot and human paths, capability hints and a change while the request is in flight. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-06-PLAN.md:77-88] `Owner`, `Collaborator`, `Reviewer`, `Viewer` [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-RESEARCH.md:184-200] `REORDER_QUEUE`, `DIFF_VIEW`, `FULL_CONTROL` [VERIFIED: apps/api/src/modules/work-session/routes.ts:130-139,229-240,745-751] `SESSION_VIEWER_CAN` [VERIFIED: apps/api/src/modules/work-session/images.ts:58-101] [VERIFIED: apps/api/src/modules/work-session/service.ts:896-911]
- Phase 8 proposes exact allows for new actions. Before route cutover, inventory old positive and denied cases and specify how authorized people obtain each exact grant. Require a usable positive control alongside every refusal. Do not synthesize grants from wildcards or a template. Add a superseding ADR for narrower actions previously covered by read or prompt. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-06-PLAN.md:86-88] `eligible exact allow rules` [VERIFIED: docs/adr/0030-shared-work-zone-projects-and-session-visibility.md:100-111] [VERIFIED: docs/adr/0051-steer-a-running-work-zone-turn.md:53-70]
- Emit `permission.denied` only for a still-readable participant, privately, with a bounded safe action/reason. Avoid durable replay of private identifiers after access loss. Keep hidden and foreign IDs indistinguishable. Publish after rollback, rechecking live read. The current global hook excludes `"GET"` and `"HEAD"` and writes `"authz.denied"` in its own transaction. Cover protected reads such as diff explicitly. Distinguish authentication session ID from work session ID and avoid duplicate audits. [VERIFIED: docs/prd/PRD.md:1312-1314] [VERIFIED: apps/api/src/app.ts:399-405] [VERIFIED: apps/api/src/modules/organization/permissions/service.ts:336-380] `sessionId: req.auth.sessionId` [VERIFIED: apps/api/src/modules/work-session/hidden.ts:8-27] `hideAs404: true`
<!-- DATA_t6bfmcca_END -->

### 3. Prompt provenance, ordering and authority · WZ-04 to WZ-07

<!-- DATA_9ze8e99q_START -->
- Write immutable author, originating client and verified origin device separately from execution host. The prompt insert and audit both set `originDeviceId: null`. The desktop regression checks `client_kind`. A desktop label alone is insufficient proof. Bind the verified device to the same authenticated tenant, user and request using the Phase 8/9 trusted channel. Never trust a supplied ID or expose device credentials to the renderer. For ordinary web, bots and historical rows, record honest unknown origin plus client provenance (A2). Keep proposal author, sponsor, agent, editor, steering actor, outside-content taint and learning exclusions distinct. [VERIFIED: apps/api/src/modules/work-session/start.ts:651-687,706-730] [VERIFIED: apps/api/src/workzone.int.test.ts:886-905] [VERIFIED: packages/db/src/schema/app.ts:2563-2617] `authorAgentId`, `proposedByAgentId`
- Keep the requested and actual delivery modes distinct from runtime `permissionMode`. Audit each creation, modification, attempted dispatch, join or fallback, refusal and terminal transition once with prompt ID, original author, origin, executing host, session, creation time, mode, status, actual actor and stable attempt identity. Carry no text or secrets in new audit metadata. Enforce operation idempotency with a stable client key bound to principal, operation, resource and payload identity. A repeated key with different content must fail. Preserve `executionGrant`, `work_prompt.dispatched` and the existing per-generation accounting. [VERIFIED: docs/prd/PRD.md:1057-1071] `execution_mode` [VERIFIED: apps/api/src/modules/work-session/service.ts:1380-1437,3503-3522] [VERIFIED: apps/api/src/modules/work-session/start.ts:706-728]
- Use one locked session revision for queue mutations affecting multiple rows and a version for each edited prompt. Reject stale or unversioned writes after coordinated client rollout. Validate before effects under `.for("update")`. The current edit, positional move and cancel share `"work_session.prompt"`. Enforce each required right, one action per request, stable ordering and changed-row publication. Retain authors and prevent an editor from running their own text at another author’s higher permissions. Recheck both author and editor or restrict cross-author changes until explicitly authorized (A3). [VERIFIED: apps/api/src/modules/work-session/service.ts:656-676,927-929,1307-1343] [VERIFIED: apps/api/src/modules/work-session/routes.ts:744-803] `excludedPromptOrigin` [VERIFIED: packages/contracts/src/work-session.ts:349-355] `index` [VERIFIED: apps/web/components/work-zone/queue-panel.tsx:34-56] `a.position - b.position`
- Recommended ordering A3 [ASSUMED]. Reserve the next waiting slot for explicit run-next, then order by priority, position, creation time and stable ID. Make a second run-next deterministic. Keep active and joined prompts outside mutable order. Return a canonical sequence to clients. Apply the same order to every load, requeue, restart, refusal and dispatch path. Lock the session before reading ordered rows. PostgreSQL documents that a concurrent change can disturb a sort performed before blocking on row locks. [CITED: https://www.postgresql.org/docs/18/sql-select.html] [CITED: https://www.postgresql.org/docs/18/explicit-locking.html]
- Preserve the explicit legacy steer refusal `409 steer_unsupported`. In the capability-aware submission path, queue at the head when steering alone is unavailable, after authorizing the fallback with applicable queue and priority controls. Never use fallback to bypass a denied action. For a command already issued, only `prompt.steered` confirms a join. Do not enqueue a second copy if an adapter runs the prompt next. Keep bot-authored prompts and attachments out of joins. Interrupt plus instruction requires permission both to interrupt and submit. Bind the interrupt to the active turn and commit one prioritized instruction. Wait for stop and all joined completions before dispatch. [VERIFIED: apps/api/src/modules/work-session/steer.int.test.ts:329-338,469-496,586-603] [VERIFIED: apps/api/src/modules/work-session/steer.ts:18-25,84-123,138-162] [VERIFIED: apps/api/src/modules/work-session/routes.ts:826-849] `"work_session.interrupt"` [VERIFIED: docs/prd/PRD.md:1007-1021]
- Preserve single dispatch even when completion beats acknowledgement. The hub updates `"pending"` or `"sent"` commands on acknowledgement, while `afterPromptEnded` can return to idle and immediately call `tryDispatch`. Test both orderings. Protect the next ordinary dispatch until the previous turn and its command have settled, and wake it from the later event. Allow active-turn control frames. Recheck the original author’s audience and permissions before dispatch, then the exact attempt, grant, owner, generation and current socket after hydration and before sending. Release held tests in cleanup. [VERIFIED: apps/api/src/modules/device/hub.ts:1102-1147,1322-1327,1376-1427] [VERIFIED: apps/api/src/modules/work-session/service.ts:1265-1304,1311-1343,2804-2881] [VERIFIED: apps/api/src/modules/work-session/assign.ts:131-150]
<!-- DATA_9ze8e99q_END -->

### 4. Approval and transcript integrity · WZ-08, WZ-09

<!-- DATA_djmqp0ie_START -->
- Show a safe pending state to every authorized participant. Require approval, live tool access, sole browser approver and restricted folder rules at decision and delivery. Keep the conditional `"pending"` update, `"approval_already_decided"` and `"approval.resolve"` relay. Eliminate free-form comments and paths from audit metadata for new writes. Keep needed comments in the protected decision. A follower gets no actionable approval unless independently eligible. [VERIFIED: apps/api/src/modules/work-session/routes.ts:853-935] `comment: comment ?? null` [VERIFIED: apps/api/src/modules/work-session/approval-notices.ts:17-55] `"work_session.approve"` [VERIFIED: packages/contracts/src/work-session.ts:380-383] `["once", "session", "deny"]`
- Enforce server decision ownership **before append**. The generic incoming `"approval.resolved"` branch maps outcomes beyond `"expired"` and `"deny"` to `"approved"`. The reserved-folder path checks positive decisions earlier. Require the matching committed approval, session, turn, tool and current device incarnation for any positive echo. A timeout or interrupt can only close pending requests safely. Reconcile lost timeout frames, stale commands and restart expiry. Test actual adapter handling of session-scoped approvals and reset. [VERIFIED: apps/api/src/modules/work-session/service.ts:2087-2099,3272-3303,3587-3606] [VERIFIED: apps/local-runtime/src/claude/claude-runtime.ts:2036-2073] `sessionAllowedTools` [VERIFIED: apps/local-runtime/src/codex/codex-runtime.ts:1964-2009] `"acceptForSession"`
- Separate ephemeral deltas from durable checkpoint rows. Current `"assistant.delta"` takes `publishEphemeral` before the ordinary session lock and `localSeq` path. Append bounded coalesced checkpoints under stable session, attempt, message and monotonic offset, on size/time and at terminal boundaries. Store chunks or bounded snapshots with an explicit high-water mark. Reconcile duplicate chunks and delayed deltas. The final `"assistant.message"` replaces its prefix. Keep incomplete output distinguishable on interruption. Preserve `assistant.thinking` policy. Route raw tool/command output through authorized transient delivery. Retain only safe lifecycle summaries. Apply filters to historic payloads too. [VERIFIED: apps/api/src/modules/work-session/service.ts:3212-3254,3288-3303] [VERIFIED: packages/contracts/src/session-events.ts:145-165] `"tool.completed"`, `output: z.string().max(64_000).optional()` [VERIFIED: apps/web/lib/use-live-session.ts:44-73]
- Keep device sequence, command acknowledgement, API stream sequence and message offset distinct. Reuse durable `app.stream_events` and a guarded replay mapper. Put a coherent checkpoint in the REST snapshot and handle truncation/refetch, since the detail route limits its window with `EVENT_WINDOW`. Enforce live and replay authority before and after reads. Avoid in-place updates to the append-only log. [VERIFIED: apps/api/src/modules/realtime/service.ts:239-250,372-399] [VERIFIED: apps/api/src/modules/work-session/routes.ts:638-658] [VERIFIED: packages/db/sql/post-migrate.sql:14-16] `REVOKE UPDATE, DELETE, TRUNCATE`
<!-- DATA_djmqp0ie_END -->

### 5. Private projections and history · WZ-10 to WZ-12, WZ-15, WZ-16

<!-- DATA_dxo3c3fm_START -->
- **Git.** Require independent diff authority before enqueue and after the device answer. Match tenant/device/session/command and current grant. Validate patch headers, names, renames, content and size on the device and API. The route filters paths but passes `patch: result.patch`. `onDiffResult` appends `EventTypes.workSessionChanges` to the shared stream. Remove restricted fields from all shared snapshots, including old replay, list, detail, user frames, historical search and caches. Send a viewer-neutral invalidation and re-fetch through an authorized endpoint. Clear displayed state on downgrade even when read remains. Preserve absent Git, unborn branch, dirty tree, current commit and Phase 9’s distinct pinned base. [VERIFIED: apps/api/src/modules/work-session/routes.ts:940-984] [VERIFIED: apps/api/src/modules/work-session/service.ts:3029-3059,3524-3530] [VERIFIED: apps/api/src/modules/work-session/index.ts:287-340] `registerReplayMapper` [VERIFIED: apps/web/lib/use-live-session.ts:44-55,89-104] [VERIFIED: docs/prd/PRD.md:1582-1603]
- **Presence.** Extend per-session activity on authorized foreground connections. Current membership has `state: "online" | "away"`. Derive controller from actual work, check diff and typing rights, collapse multiple connections per user deterministically, and handle expiry, leave, crash, revocation and reauthorization. Show all five PRD states in the existing header, keeping ordinary passive viewing distinct from a durable follow. [VERIFIED: apps/api/src/modules/realtime/presence.ts:5-44] [VERIFIED: apps/web/components/work-zone/session-view.tsx:807-823,946-952] `PresenceStack` [VERIFIED: docs/prd/PRD.md:989-1003] `Controlling`, `Viewing diff`, `Typing`, `Following`, `Away`
- **Follow.** Make follow/unfollow idempotent per person with read only. Persist subscription separately from presence. Cover pending approval, task success/failure, structured mention, prompt completion and disconnection. Resolve live recipient and preference at creation, delivery and open. Dedupe by recipient and source event. Keep actionable approval recipients separate. Use the existing `NoticeWriter`, extend closed kinds and SQL controls together and preserve mute and digest. Never parse free text as a trusted mention. [VERIFIED: docs/prd/PRD.md:1181-1192] `mention` [VERIFIED: apps/api/src/lib/notices.ts:42-66] `dedupeKey` [VERIFIED: packages/contracts/src/notices.ts:184-196] `"work_session"`, `"work_approval"` [VERIFIED: docs/adr/0060-approvals-notices-and-questions.md:77-88] `app.insert_notice`
- **Archive.** Keep manual `applyTitle`, manual archive and `settled_at` behavior. Add a separate organization policy for completed-session aging (A4). Record actual completion time once on entry and invalidate eligibility on reopening. Lock each candidate, re-read policy, status, queued/in-flight work, approvals, conversion and host admission. Use the existing `archiveWorkSession` once. Avoid duplicate bot wakes, receipts, summaries or cleanup. Scratch and local-folder expiration keep their dedicated rules. [VERIFIED: apps/api/src/modules/work-session/rename.ts:24-28] [VERIFIED: apps/api/src/modules/work-session/controller.ts:68-85,88-123] [VERIFIED: apps/api/src/modules/work-session/scratch-expiry.ts:9-25] `registerScratchExpiry` [VERIFIED: docs/adr/0049-work-zone-session-settle.md:42-57] [VERIFIED: apps/api/src/modules/work-session/service.ts:1013-1055]
- **History.** Use a Work Zone-only authorized query over session titles, canonical prompt text and finalized assistant messages. Return keyset-paged stable session IDs, event cursors and bounded snippets. Resolve authorized sessions before matching and recheck current permissions and revisions before every return. Collapse edited and repeated prompt snapshots, exclude stale/deleted text, tool output, private approvals, reasoning, patches and intermediate checkpoints. Expose the event log as the transcript beyond the initial window. Do not copy into ordinary chat messages, embeddings, suggestions or global search. Record this scope in an ADR to resolve the older state question. [VERIFIED: .planning/STATE.md:141-141] `messages` [VERIFIED: .planning/REQUIREMENTS.md:270-270] `the event log serves as the transcript` [VERIFIED: docs/adr/0064-unified-search-and-web-research.md:81-84] `Work Zone sessions are excluded.` [VERIFIED: apps/api/src/modules/search/documents.ts:70-76] `c.kind<>'work_session'`
<!-- DATA_dxo3c3fm_END -->

## Don't Hand-Roll

<!-- DATA_k166mnwq_START -->
| Problem | Use existing mechanism | Avoid |
| --- | --- | --- |
| Session access | `sessionFactsForSessions` [VERIFIED: apps/api/src/modules/work-session/facts.ts:104-159] | A second audience query or a role inferred from participation |
| Dispatch | `tryDispatch` and `authorTurn` [VERIFIED: apps/api/src/modules/work-session/service.ts:1265-1343] | Another queue worker or direct desktop execution |
| Live access loss | `registerSubscriptionInvalidator` and `registerReplayMapper` [VERIFIED: apps/api/src/modules/work-session/index.ts:334-345] | A client-only visibility check or disclosing historical fields |
| Notification | `createNoticeWriter` and owner-only inserts [VERIFIED: docs/adr/0060-approvals-notices-and-questions.md:81-88] | Writing a chat message or bypassing the dedupe policy |
| Recovery | `requeueUnstarted` and `supersedeCommands` [VERIFIED: apps/api/src/modules/work-session/service.ts:2188-2229] | Guessing that an unacknowledged command never executed |
<!-- DATA_k166mnwq_END -->

## Runtime State Inventory

<!-- DATA_08b9k5sd_START -->
| Category | Evidence and migration action |
| --- | --- |
| Stored data | Extend `work_sessions`, `work_prompts`, `work_approvals` additively. Use tenant-composite keys for assignments, host decisions, follows and idempotency. Keep old origins, consent, delivery modes, timestamps and Git bases unknown unless provable. Preserve existing ownership, visibility, queue order and historical reads. Never infer ongoing host consent from a broad grant. [VERIFIED: packages/db/src/schema/app.ts:2179-2249,2291-2303,2563-2617,2679-2698] |
| Live service configuration | No live services inspected. Reconcile outstanding commands, held approvals, connection inventories, scheduled jobs, presence TTLs and subscriptions during mixed-version rehearsal. Reauthorize before replay. [VERIFIED: apps/api/src/modules/device/hub.ts:1322-1332] `includeSent` [VERIFIED: apps/api/src/modules/realtime/presence.ts:5-15] |
| OS registrations | No registration changes proposed. Leave desktop supervision, service identity, sleep and platform qualification with Phase 9. OS state uninspected. [VERIFIED: .planning/ROADMAP.md:3165-3177] `authenticated local socket` |
| Secrets and environment | No secret migration proposed or secret values inspected. Use existing device authority and secret references. Never derive prompt origin from a host bearer. [VERIFIED: AGENTS.md:25-26,129-136] `SecretReference` |
| Build artifacts | Refresh affected shared contracts, generated migration snapshot, daemon, bundled renderer and cached client DTO fixtures together at execution. Treat already-installed versions separately. [VERIFIED: .planning/ROADMAP.md:3120-3127,3172-3177] `protocolVersion` [VERIFIED: packages/contracts/src/work-session.test.ts:35-44] `oldSession` |
<!-- DATA_08b9k5sd_END -->

### Migration and rollout

<!-- DATA_37zl27c8_START -->
Assign one writer to the merged migration sequence. Generate from the accepted tip using the workspace generation script, inspect SQL and snapshot, test clean install, populated upgrade and repeated post-migrate. Apply restrictive policies for participant and owner-only tables, check application and system actor paths, cross-tenant foreign keys, grants, index coverage and schema drift. Use a bounded, restartable backfill only where history is provable. Preserve audit and stream immutability. Deploy additive readers and writers before required versions or narrowed rights. Refuse unsafe legacy effects explicitly. Document rollback and require a decision before a destructive backfill or published contract break. [VERIFIED: package.json:29-31] `"db:generate": "pnpm --filter @ocw/db generate"` [VERIFIED: packages/db/drizzle.config.ts:3-8] `out: "./drizzle"` [VERIFIED: packages/db/src/migrate.ts:54-67] `post-migrate.sql` [VERIFIED: packages/db/sql/post-migrate.sql:14-16,876-915] `audience_backstop`
<!-- DATA_37zl27c8_END -->

## Common Pitfalls

<!-- DATA_3xnxji7h_START -->
| Warning sign | Preventive check |
| --- | --- |
| A revoked author still runs because device mode remains available | Revoke after queueing and during hydration. Verify zero new effects, then a permitted next turn. [VERIFIED: apps/api/src/modules/work-session/assign.ts:131-150] `device cap` |
| A hidden ID produces a denial event | Assert identical missing responses, no private reference and no public event, preserving the existing audit distinction. [VERIFIED: apps/api/src/modules/work-session/backstop.int.test.ts:183-186] `never for an unknown id` |
| Refresh doubles assistant text or restores a diff | Mix checkpoints, a final, replay truncation and live frames, then revoke only the restricted action. [VERIFIED: apps/web/lib/use-live-session.ts:44-73,101-104] `streaming: {}`, `state.changes` |
| A completion sweep archives a settled or newly reopened session | Race a prompt or conversion with a due job. Check no cancel, stop or deletion for an ineligible candidate. [VERIFIED: apps/api/src/modules/work-session/settle.int.test.ts:293-298,419-438] `never stops work` |
| Success relies on fixture trust or a stale snapshot | Repeat with Phase 8 signed peers, both adapters and controlled rejection. Keep real packaged wake evidence separate from fake links. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-19-PLAN.md:1-65] `genuine key-bound enrollment` |
<!-- DATA_3xnxji7h_END -->

## Code Examples

<!-- DATA_fk20izw2_START -->
Existing lock and dispatch excerpts. Keep the complete policy, admission and acknowledgement checks around these operations. [VERIFIED: apps/api/src/modules/work-session/service.ts:927-929,1311-1318]
<!-- DATA_fk20izw2_END -->

<!-- DATA_3bor24m2_START -->
```typescript
const [row] = await tx.select().from(workSessions).where(eq(workSessions.id, sessionId)).for("update");
```
<!-- DATA_3bor24m2_END -->

<!-- DATA_0l1fapkm_START -->
```typescript
if (s.status !== "idle" || !(await this.folderActive(tx, s))) return null;
```
<!-- DATA_0l1fapkm_END -->

<!-- DATA_7s7gwfau_START -->
Existing approval recipient intersection, reusable only after the original browser and tool checks. [VERIFIED: apps/api/src/modules/work-session/approval-notices.ts:28-55]
<!-- DATA_7s7gwfau_END -->

<!-- DATA_x04egvg2_START -->
```typescript
return decider.allowed(readers, "work_session.approve", resource).sort();
```
<!-- DATA_x04egvg2_END -->

## State of the Art

<!-- DATA_8i80dbii_START -->
The roadmap describes the original slice. Account for later changes in the source, particularly `steeredInto`, `executionGrant`, `mcpGeneration` and `folderPreparationId`. Keep their controls when extending queue and lifecycle operations. [VERIFIED: packages/db/src/schema/app.ts:2182-2190,2611-2618] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:62-65] `starting point only`
<!-- DATA_8i80dbii_END -->

## Assumptions Log

| ID | Proposed decision requiring confirmation before locking | Risk if wrong |
| --- | --- | --- |
| A1 [ASSUMED] | Require audience management plus an explicit management decision for template assignment. Review protected host controls, no-assignment compatibility and exact grant rollout. | A ceiling removal could silently increase control or strand authorized users. |
| A2 [ASSUMED] | Persist null plus an explicit client/source classification for unpaired web, mobile, bot and unverifiable historical origins. Require authenticated proof for a non-null device. | Fabricated attribution or an undocumented contract gap. |
| A3 [ASSUMED] | Use one next slot, priority then stable order, versioned mutations and intersection for cross-author edits. Agree on priority domain, concurrent replacement and legacy conflict responses. | Stale reorders or privileged execution of a different person’s text. |
| A4 [ASSUMED] | Use an organization-level completed-session policy, initially disabled until configured. Do not age unknown legacy completion times. | Premature irreversible archive. |

## Open Questions (RESOLVED)

### Planning decisions

These are implementation decisions to document and verify in the named plans.

- [10-02](10-02-PLAN.md) gives a private request 24 hours on the server clock.
  [10-04](10-04-PLAN.md) requires a current owner grant for the project on that host or
  a team assigned to it. Match tenant, owner, device generation, runtime, eligible participant
  and mode ceiling. Legacy work may reconcile its existing receipts. Park before new effects
  until the renewed authority is established.
- A1 goes to [10-06](10-06-PLAN.md) and [10-07](10-07-PLAN.md). Require current visibility
  management and exact full control to replace a participant ceiling by revision. Refuse
  self-elevation, deletion that would widen rights and changes to protected host controls.
- A2 goes to [10-10](10-10-PLAN.md). Only authenticated origin evidence establishes a
  device. Keep an explicit origin class and no invented device for older or unpaired events.
- A3 goes to [10-12](10-12-PLAN.md). One next slot precedes priority, position, time and
  stable ID. A fresh replacement displaces the old pin. Reject stale revisions and
  cross-author text edits.
- [10-22](10-22-PLAN.md) uses an authenticated session comment with explicit mention
  targets in the current audience. Bind each notification to a committed occurrence and
  current recipient. Treat session completion, individual prompt completion and each
  offline episode as distinct events.
- A4 goes to [10-25](10-25-PLAN.md). The organization must opt into automatic archive.
  Leave unknown completion times and settled-only sessions outside the policy.

### Questions considered during research

<!-- DATA_1g8aa4is_START -->
Resolve A1–A4 in the decision records. Also record how to treat pre-existing remote sessions on the next launch, which explicit owner-issued project/team grants qualify, how long pending requests last and which registered mention event feeds a follow. Keep unproved grants inactive and uncertain commands out of automatic retries. No policy duration is asserted here. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:104-108] `Race revocation with admission.`
<!-- DATA_1g8aa4is_END -->

## Environment Availability

<!-- DATA_0qzjcp03_START -->
| Dependency | Planning observation | Execution requirement |
| --- | --- | --- |
| Node and pnpm | `v24.22.1`, `12.8.1` [VERIFIED: node --version and pnpm --version] | Keep repository pins. |
| Docker CLI | `Docker version 29.8.2, build 7fc2dff` [VERIFIED: docker --version] | Check engine, disk, admission locks and isolated fixture availability at execution. CLI presence does not establish service readiness. |
| DB, Redis and guarded tests | `PostgreSQL 18 with pgvector` via `startTestDatabase` [VERIFIED: packages/db/src/testing.ts:43-59] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:20-25] `PostgreSQL admission controls` | Disposable infrastructure only. No mock DB fallback. Live service health, images and platform qualification remain unverified. |
<!-- DATA_0qzjcp03_END -->

## Validation Architecture

### Test Framework

<!-- DATA_evfowqcz_START -->
`"vitest": "5.0.2"` [VERIFIED: package.json:17-22,33-41] with `"unit"`, `"integration"` and `"web"` projects and `fileParallelism: false` for integration. [VERIFIED: vitest.config.ts:4-39] Validation, API coverage and security are enabled. [VERIFIED: .planning/config.json:20-33,47-49] `"nyquist_validation": true`, `"api_coverage_gate": true`, `"security_enforcement": true`
<!-- DATA_evfowqcz_END -->

<!-- DATA_wyid5anc_START -->
Proposed commands from the repository root. Use the smallest named failing case first. Measure the unit feedback target of 30 seconds separately from container startup and full suites. No command below was run during research. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md:18-24] `within 30 seconds`
<!-- DATA_wyid5anc_END -->

<!-- DATA_8bpr4gi4_START -->
```bash
# U · contract and adapter feedback
pnpm exec vitest run --project unit packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts apps/local-runtime/src/git.test.ts
# S · single executor, shared queue, lifecycle, approvals and identity
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/start.int.test.ts
# A · audience and permission losses
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/access.int.test.ts modules/work-session/backstop.int.test.ts modules/work-session/viewer-fields.int.test.ts apps/api/src/realtime-reauth.int.test.ts
# Q · dispatch, author and adapter regressions
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/steer.int.test.ts modules/work-session/turn-mode.int.test.ts modules/work-session/bot-dispatch.int.test.ts modules/work-session/browser-approvals.int.test.ts
pnpm exec vitest run --project unit apps/local-runtime/src/claude/claude-runtime.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/device-link.test.ts
# R · live delivery, replay, reattachment and header
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/realtime-presence.int.test.ts modules/work-session/delivery-batching.int.test.ts modules/work-session/mcp-replay.int.test.ts modules/work-session/folder-reconnect.int.test.ts
pnpm exec vitest run --project web apps/web/lib/use-live-session.test.ts
# H · archive, history and migration controls
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/rename.int.test.ts modules/work-session/settle.int.test.ts modules/work-session/scratch.int.test.ts apps/api/src/schema-guard.int.test.ts
# Final combined gate
pnpm verify
```
<!-- DATA_8bpr4gi4_END -->

### Phase Requirements → Test Map

<!-- DATA_eazrskv5_START -->
Every row proposes new red-first coverage. Command letters refer to the existing regression groups above. Extend the named group’s existing files or add the planned colocated test filter to the command. [VERIFIED: AGENTS.md:113-117,146-147] `Failing test first.`
<!-- DATA_eazrskv5_END -->

<!-- DATA_brn6iowx_START -->
| ID | Existing control | Red-first assertion and passing condition |
| --- | --- | --- |
| WZ-01 | S · `host offline` [VERIFIED: apps/api/src/workzone.int.test.ts:606-632] | Draft through terminal, illegal transitions, repeated state, late approval after archive and one completion effect. |
| WZ-03 | A · `creator_left` [VERIFIED: apps/api/src/modules/work-session/access.int.test.ts:363-383] | All four templates × fifteen actions, no assignment, revoked grant, retained MCP, changed principal and private denial. Assert 404 parity outside the audience. |
| WZ-04 | S · `client_kind` [VERIFIED: apps/api/src/workzone.int.test.ts:886-905] | Paired origin distinct from execution host, forged origin, web, proposal, sponsor, attachment, editor, duplicate request and complete ID-only audit chain. |
| WZ-05 | S + Q · `reorder, edit and cancel` [VERIFIED: apps/api/src/workzone.int.test.ts:396-400] | Two simultaneous edits of one version, edit versus dispatch, stale reorder, concurrent priority/run-next, disconnect and retry. One canonical order after reload. |
| WZ-06 | Q · `steer_unsupported` [VERIFIED: apps/api/src/modules/work-session/steer.int.test.ts:329-334,469-496] | Legacy refusal, authorized head fallback, both join orders, no join, approval pending and interrupt racing finish. Hold acknowledgement until after completion. |
| WZ-08 | S + Q · `decided exactly once` [VERIFIED: apps/api/src/workzone.int.test.ts:440-443,513-517] | Two deciders, viewer, tool denial, sole approver, timeout versus approve, restart, forged positive echo. One effect and audit or zero effects. |
| WZ-09 | S + R · `localSeq` [VERIFIED: apps/api/src/workzone.int.test.ts:564-566] | Reconnect before final and at checkpoint boundaries. Require identical transcript after duplicate, truncated and reordered frames. Assert no persisted high-volume output. |
| WZ-10 | U + S + A · `repo-relative paths only` [VERIFIED: apps/api/src/workzone.int.test.ts:635-638,663-665] | Withhold diff from otherwise readable session. Revoke during device wait and replay. No patch, stat, paths or stale cache. Check both commits, non-Git and containment. |
| WZ-11 | R · `background subscription` [VERIFIED: apps/api/src/realtime-presence.int.test.ts:207-209,346-348] | Two tabs, five activity states, TTL, lost connection and removal during reauthorization. No ghost controller or leaked identity. |
| WZ-12 | A + R · `work_session.approve` [VERIFIED: apps/api/src/modules/work-session/approval-notices.ts:42-55] | All six follow events, simultaneous follow/unfollow, duplicate delivery, muted/digest behavior and lost access. No extra decision right. |
| WZ-13 | S + R · `resumeRuntimeSessionId` [VERIFIED: apps/api/src/workzone.int.test.ts:578-581,606-632] | Compare sleep, application restart, retained inventory, daemon loss, revoked device and private folder. Preserve initial offline time and exactly one safe resumption. |
| WZ-14 | S + A · `project access and device.use` [VERIFIED: apps/api/src/modules/work-session/start.int.test.ts:764-773] | Broad sharing alone cannot launch. Exercise scope mismatch, owner acceptance, duplicate accept versus revoke, reject and stale hydrated command. Count all effects. |
| WZ-15 | H · `audits the length only` [VERIFIED: apps/api/src/modules/work-session/rename.int.test.ts:179-182] | Two sweepers versus reopen or rename, changed policy, failed versus completed, manual settle, scratch and conversion. One eligible archive, no file deletion. |
| WZ-16 | A + R + H · `c.kind<>'work_session'` [VERIFIED: apps/api/src/modules/search/documents.ts:70-76] | Authorized keyword and transcript pages past the detail window. Revoke between pages, test foreign IDs, edited prompts, stale snippets and global exclusion. |
<!-- DATA_brn6iowx_END -->

### Wave 0 Gaps

<!-- DATA_8juuhuuv_START -->
- [ ] Create signed-device and two-tenant fixtures with a valid owner, host, allowed second member, readable denied member, inactive member, sponsor and outsider. Assert ordinary success before varying a single authority fact. Reuse Phase 8’s matrix and relay. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-10-PLAN.md:72-89] `60 cells`
- [ ] Add deterministic barriers at claim, hydration, send, event append, replay, response and scheduled archive. Exercise both winners with separate DB transactions and API instances. Assert exact rows, command IDs, effects, audit attribution and zero unauthorized disclosures. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-17-PLAN.md:86-89] `Test each winner`
- [ ] Create upgrade fixtures with pending approvals, stale commands, legacy prompt origins, private folders, revoked memberships and stored pre-change frames. Add old/new DTO and two-adapter fixtures. [VERIFIED: packages/contracts/src/work-session.test.ts:35-44] `oldSession`
<!-- DATA_8juuhuuv_END -->

### Sampling Rate

<!-- DATA_l7aghdm1_START -->
At each task, capture red, run the smallest affected test and U, then its regression group. At each wave run all touched groups serially, including every newly added test. Before sign-off require the exact combined `pnpm verify`, API route authorization inventory, database upgrade and isolation evidence, controlled multi-client reconnect, and header/denial/offline checks in existing clients. Keep Phase 11 redesign and Phase 12 end-to-end evidence separate. Record revision, commands, first failures, durations, skips, changed files and unresolved native checks. [VERIFIED: AGENTS.md:143-148] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:11-25,110-132]
<!-- DATA_l7aghdm1_END -->

## Security Domain

### Applicable ASVS Categories

<!-- DATA_te8nr62q_START -->
Use the project’s Level 1 baseline. Map controls to the published ASVS 5 chapter names. No compliance pass is claimed. [VERIFIED: .planning/config.json:47-49] `"security_asvs_level": 1`, `"security_block_on": "high"` [CITED: https://owasp.org/projects/asvs] [CITED: https://cheatsheetseries.owasp.org/IndexASVS.html]
<!-- DATA_te8nr62q_END -->

| Category | Threat and required control |
| --- | --- |
| V2 validation and business logic, V4 API/WebSocket | Tampering and duplicate effects. Strict bounded contracts, server-only events, revisions, current action and deterministic race tests. |
| V6 authentication, V7 sessions, V9 tokens, V11 cryptography, V12 transport | Spoofing and replay. Consume Phase 8’s authenticated device proofs, verified generations, audience and expiry. Keep private keys and secrets out of browser, evidence and logs. |
| V8 authorization, V5 file handling | Privilege escalation or disclosure. Recheck live audience, template, host decision, per-tool constraints, path containment, revocation and RLS at reads and effects. |
| V14 data protection, V16 security logging | Information disclosure and repudiation. Use actor-bound audit, content-free notices, protected history, bounded error text and private denials. |

## Sources

<!-- DATA_20jokdyf_START -->
- Primary repository evidence is cited inline at the defining lines. The current integration record identifies `state_head: 4cd8c086e1424fed89e8b11987537f70316bade8`. Recheck against the actual combined source before execution. [VERIFIED: .planning/STATE.md:4-11,28-37]
- External reference material, MEDIUM. [PostgreSQL 18 locking](https://www.postgresql.org/docs/18/explicit-locking.html) and [SELECT ordering](https://www.postgresql.org/docs/18/sql-select.html) inform queue serialization. [OWASP ASVS](https://owasp.org/projects/asvs) and the [OWASP chapter index](https://cheatsheetseries.owasp.org/IndexASVS.html) inform the security map. [CITED: https://www.postgresql.org/docs/18/sql-select.html] [CITED: https://cheatsheetseries.owasp.org/IndexASVS.html]
<!-- DATA_20jokdyf_END -->

## Metadata

<!-- DATA_rl1w6spq_START -->
MEDIUM for the integrated architecture, stack and risk assessment. Repository excerpts describe this working tree. Dependency behavior and all future tests need execution evidence. GSD classified the checked documentation and official web sources as `"confidence": "MEDIUM"`. [VERIFIED: GSD classify-confidence --provider context7 --verified and --provider websearch --verified] Revalidate at the Phase 8/9 merge or before any phase work, whichever comes first.
<!-- DATA_rl1w6spq_END -->
