---
phase: 10-worksession-core
plan: "06"
subsystem: work-session
tags: [postgresql, drizzle, fastify, permissions, realtime]
status: complete
verification: pending-combined
requires:
  - phase: "10-04"
    provides: Project and runtime consent before remote work admission
  - phase: "08-10"
    provides: Independent optional ceilings in the Work Zone resolver
provides:
  - Historical participant assignments scoped to one tenant, session and principal
  - A witnessed member template change under the existing session lock
  - Current resolver decisions on individual, list and private realtime surfaces
affects: [WZ-03, work-session, work-zone, database, realtime]
tech-stack:
  added: []
  patterns: [tenant-composite foreign keys, revision checks, private per-viewer projections]
key-files:
  created:
    - apps/api/src/modules/work-session/participants.int.test.ts
    - apps/api/src/modules/work-session/participants.ts
    - packages/db/drizzle/20261216101000_work_participants/migration.sql
    - packages/db/drizzle/20261216101000_work_participants/snapshot.json
  modified:
    - apps/api/src/modules/work-session/assign.ts
    - apps/api/src/modules/work-session/device-sessions.ts
    - apps/api/src/modules/work-session/facts.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/viewer-fields.ts
    - apps/api/src/modules/work-session/visibility.ts
    - apps/api/src/testing-workspace-mcp.ts
    - apps/api/src/upgrade.int.test.ts
    - packages/contracts/src/work-session.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/rls-isolation.int.test.ts
    - packages/db/src/schema/app.ts
key-decisions:
  - "A role template limits permissions that the live resolver independently allows."
  - "Only a current member with visibility management and exact full control may change another eligible participant."
  - "The shared stream carries a session ID for invalidation. Private surfaces recompute actions using the current reader."
patterns-established:
  - "Capture stream positions before preparing private batches and drop sessions whose access changed before the final read."
requirements-completed: [WZ-03]
duration: 46m 20s
completed: 2026-12-15
actuals:
  tokens: 719184
  tasks: 3
  commits: 0
---

# Phase 10 Plan 06: Work Session participant permissions

**Authorized managers can limit an existing participant to Owner, Collaborator, Reviewer or Viewer. Each action still depends on the person's current permissions.**

## Source and scope

The isolated parent was `graph-1004q` with 6,984 inputs and SHA-256 `c2e9d9eee4bc1749d07894fb6157c8e0603e9386c972c919438ea41d2205d5ae`. The front matter lists all 17 source changes. Hashing each sorted UTF-8 path, NUL, exact bytes and NUL gives `cb7d7af6a51d563ee60065da76184e6e486642053f3cdb7d673bc9497af038ee`. The sorted per-file SHA-256 manifest has SHA-256 `d8ba00565d48f21945c3140eedd3a36f9267219085aab444113aa5100449a44b`. Both exclude this document. The diff estimate includes the full generated Drizzle snapshot.

This was an isolated non-Git copy. The coordinator retains the combined checks, project tracking and commits. No release, native package, live account, external CI or production deployment was exercised here.

## Implemented behavior

1. **Upgrade and history.** The database records one current revision per principal kind and stable ID, with a tenant-bound session, member or agent, assigner, database timestamp and one-way retirement. Typed generated columns enforce both kinds of foreign key. The application role can insert the required columns and retire a revision. Forced row-level security checks tenant and session visibility. The subject lookup returns only the current template for a live principal. Existing sessions start with no assignment. Conversation and device membership never create a grant.
2. **Member assignment.** `PUT /work-sessions/:id/participants/:userId/template` accepts only `template` and `expectedRevision`. Zero means no current assignment. The API locks the session and checks read, visibility management and exact full control before considering a participant. It preserves the device owner's protections, denies self-changes and rejects a missing, foreign or independently excluded target. Concurrent writes with the same revision have a single winner. A stale writer receives a conflict with the current revision. Audit uses stable actor, subject, organization, session, device, time, outcome and revision fields. No delete operation was added.
3. **Delivery and transfer.** The resolver applies stored ceilings to current facts on individual reads, lists and batched delivery. Assigned viewers receive session actions privately. Existing detail controls remain available where allowed. Unassigned snapshots retain their previous shape. File download still requires independent file-specific authority and is never advertised session-wide. Owner transfer keeps both assignments and rechecks the new prompt right. It preserves the running turn and rotates the proxy epoch only through the existing transfer. Audience narrowing accounts for retained sources before computing removals. The API invalidates a pending local projection on commit and checks each batch against subsequent access events on the durable stream. The fresh delivery uses current recipients. No viewer field or template is stored on the shared session stream.

## Migration and rollback

With the pinned Node 24.22.1 and pnpm 12.8.1, `pnpm db:generate --name work_participants` produced the additive migration and linked snapshot. Only the generated directory name changed to the reserved `20261216101000_work_participants`. The graph has one tip `2a129b34-34f2-49da-b85b-6b3a5f2ae9f9` pointing to `340b84be-fd7c-481f-94ce-451fc2810377`. All 202 predecessor files across 101 migrations retained their hashes. The SQL SHA-256 is `36e1af77fd529bf9bafe96c1ad25f959c84870675496eb333b29e723a156dec9`. The snapshot SHA-256 is `a5ffb36825e6ac2d2268af68a0e99e248d329f10b38e84b1ff9a4c98ebb219de`.

The tracer exercised a populated predecessor, new installs through the integration harness, repeated grants and policies, foreign identities, a departed creator, the physical owner and a session with retained private context. For rollback, keep the additive schema, history, policies and a reader that understands the active ceilings. Withdraw the new write route if necessary. Keep the exact schema guard and avoid routing restricted sessions to binaries that ignore their assignments. No destructive downgrade was tested.

## Test-first evidence

| Stage | First observation | Follow-up |
| --- | --- | --- |
| Upgrade | Baseline 48/48 in 37.78 s. A draft tried to widen retained context and correctly failed in 13.72 s. The corrected separate-session fixture then failed on the absent table in 13.12 s. Each named run filtered 45 other cases. | Updated the second migration-tail assertion after 48/49 in 29.25 s. The complete tracer passed twice before expansion. |
| Assignment | Three expected failures on the missing route in 15.49 s. | The first pass reached 19/20 in 32.59 s. The authorized list pre-handler correctly denies a member's explicit read denial with 403. The test checks that response and absence of session data. |
| Delivery | The initial 53/61 in 36.03 s exposed missing fixtures and private projections. After aligning the fixture permissions, 57/61 in 38.61 s isolated missing action hints, an old frame and the stricter column grant. | The initial combined delivery and tenant set passed 87/87 in 61.44 s. A separate publisher then reproduced the delayed frame at 10/11 in 29.06 s. The stream-position check passed 11/11 in 28.20 s. |

The two-reader check compares all four templates across fifteen actions on individual and batched decisions, detail, list and live connections. It distinguishes a file-specific decision from a generic session action. The suite also covers duplicate revisions, independent denials, owner transfer, a revoked reader, an active bot profile and sponsor, independent agent identity, a departed creator, administrative audit and retained context. Both delivery workers in the race used the disposable database and real private frame channel in the same test process. No multi-host timing qualification is claimed.

## Verification commands

Vitest ran with one worker. The local PostgreSQL wrapper serialized the integration selections against disposable PostgreSQL and Redis. The compiler wrapper ran each unit or typecheck selection separately. The table reports Vitest durations, excluding external queue time. Repeated selections overlap, so counts are per run.

| Selection | Passed | Duration |
| --- | ---: | ---: |
| Initial tracer | 49/49 | 27.55 s |
| Repeated tracer | 49/49 | 31.01 s |
| Upgrade Work Zone | 25/25 | 26.62 s |
| Upgrade daemon | 247/247 | 90.09 s |
| Initial assignment | 20/20 | 23.50 s |
| Assignment Work Zone | 25/25 | 27.06 s |
| Assignment daemon | 247/247 | 79.34 s |
| Transfer and delivery | 37/37 | 64.36 s |
| Final assignment | 26/26 | 28.81 s |
| Delivery Work Zone | 25/25 | 25.34 s |
| Delivery daemon | 247/247 | 83.56 s |
| A · access and reauthorization | 54/54 | 61.96 s |
| H · history and schema guard | 28/30, 2 failed | 71.52 s |
| U · contracts and local Git | 92/92 | 10.32 s |
| Tenant and batching | 53/53 | 27.34 s |
| Final tracer | 49/49 | 29.20 s |

The tracer, assignment and delivery checks each ran the complete files. None of the full runs in the table skipped a test. The package typechecks were `pnpm --filter @ocw/db typecheck`, `pnpm --filter @ocw/contracts typecheck` and `pnpm --filter @ocw/api typecheck`. The initial delivery typecheck caught a narrowed test array type. Annotating the expected generic permissions preserved all assertions.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts apps/api/src/modules/work-session/backstop.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/participants.int.test.ts apps/api/src/modules/work-session/permission-templates.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/participants.int.test.ts apps/api/src/modules/work-session/assign.int.test.ts apps/api/src/modules/work-session/viewer-fields.int.test.ts apps/api/src/modules/work-session/mcp-audience.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/access.int.test.ts modules/work-session/backstop.int.test.ts modules/work-session/viewer-fields.int.test.ts apps/api/src/realtime-reauth.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/rename.int.test.ts modules/work-session/settle.int.test.ts modules/work-session/scratch.int.test.ts apps/api/src/schema-guard.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts apps/local-runtime/src/git.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 packages/db/src/rls-isolation.int.test.ts apps/api/src/modules/work-session/delivery-batching.int.test.ts --silent=false
```

The batching test measured 20 queries for ten sessions, 20 for fifty and 60 for 120, with at most three simultaneous connections. Biome checked the 14 TypeScript files. Nine existing `useTemplate` suggestions remain in untouched schema and tenant-test lines. Semgrep 1.178.0 scanned those files offline against the repository rules with no findings or errors.

## Deviations from Plan

- **Rule 2, current facts.** The shared list query lives in `device-sessions.ts`. The projection includes the session ID and current subject ceiling. Device cards remain title-free with no new public fields.
- **Rule 3, fixtures.** The two MCP audience tests returned pending admission until the synthetic device owner consented to the exact project, runtime and mode. `testing-workspace-mcp.ts` keeps the separate per-person shares. The database tenant inventory needed a local participant seed in `rls-isolation.int.test.ts`. It now checks the denied table-wide insert and a cross-tenant insert using the real permitted columns.
- **Rule 1, prepared frames.** An initial local cancellation missed an older private frame on another publisher. The final batch check uses the existing durable access event and preserves the bounded delivery test. No queue, transport or role policy was replaced.

## Deferred Issues

The H control on this parent passed 28 of 30 cases. Both Claude Code and Codex timed out awaiting the post-conversion start in `scratch.int.test.ts:229` after conversion to a normal folder. These sessions had no participant assignment. Comparison with the final 10-04 inputs confirmed that this earlier parent lacked the original scratch admission evidence in `work-session/start.ts`, the corresponding handling in `device/hub.ts`, the final consent SQL and the new scratch regression. This plan's SQL only appends participant protections after the inherited consent functions. Its delivery changes leave the original restart decision intact. The coordinator will rerun the complete H selection on the integrated `graph-1006` with the final 10-04 inputs and the merged post-migration SQL. This local run remains a recorded failure.

## Qualification and handoff

The checks above used synthetic principals and the existing signed test peer. The coordinator owns the 5,000-session performance check, adjacent host fixtures and `pnpm verify` on the exact combined tree before any commit. No separate UI, native, physical device or production rollout result is implied.

## Self-Check: PASSED

Verified all listed files, exact source and manifest digests, migration ancestry, predecessor hashes, required local test receipts, typechecks, lint and scoped rule scan. The local implementation is complete. The H rerun and combined verification are pending.
