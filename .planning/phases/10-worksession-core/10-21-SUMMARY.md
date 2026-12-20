---
phase: 10-worksession-core
plan: "21"
status: complete
subsystem: work-zone
tags: [postgresql, drizzle, notices, subscriptions, desktop]
requires:
  - phase: 10-19
    provides: Private reader projections and transient terminal access
provides:
  - Private session subscriptions with per-reader receipts and live withdrawal
  - A closed follow notice kind with recipient and occurrence deduplication
  - Authenticated API and packaged workspace follow operations
affects: [10-22, 10-23, 10-24]
tech-stack:
  added: []
  patterns: [tenant-scoped transactions, restrictive RLS, deferred audience checks, typed transport]
key-files:
  created:
    - apps/api/src/modules/work-session/follow.int.test.ts
    - packages/db/drizzle/20261216103000_work_follow/migration.sql
    - packages/db/drizzle/20261216103000_work_follow/snapshot.json
  modified:
    - apps/api/src/lib/notices.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/upgrade.int.test.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - packages/contracts/src/desktop-operations.ts
    - packages/contracts/src/notices.test.ts
    - packages/contracts/src/notices.ts
    - packages/contracts/src/realtime.ts
    - packages/contracts/src/work-session.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/bootstrap-schema.int.test.ts
    - packages/db/src/notices-schema.int.test.ts
    - packages/db/src/rls-isolation.int.test.ts
    - packages/db/src/schema/app.ts
    - packages/db/src/skills-schema.int.test.ts
key-decisions:
  - Keep subscriptions separate from participation and effective permissions.
  - Recheck the final committed audience and retire a lost subscription before a later regrant.
  - Use an independent occurrence key so rotating an epoch cannot repeat a notice.
requirements: [WZ-12, WZ-03]
requirements-completed: []
duration: 28min
completed: 2026-12-16
actuals:
  tokens: 735645
  tasks: 3
  commits: 0
---

# Phase 10 Plan 21 · Private Work Zone follows

A reader can follow or unfollow a session from two signed-in clients without changing their permissions. Losing session access ends that subscription. A later grant requires a fresh follow.

## Behaviour

- Opening a session, being assigned a participant template and subscribing to a live stream leave the follow table empty. The authenticated actor alone can change their row. The session lock serializes overlapping requests. State changes advance the revision and a new subscription rotates the epoch.
- Only the reader's detail carries `following`. A new follow appends the durable `session.followed` event on the reader's personal topic, published after commit. Both effective changes record one ID-only audit and invalidate the reader's detail after a fresh decision. Repeated requests produce no additional change. Shared session and organization topics receive no follow data.
- The database ties each follow to its tenant's member and session, enforces owner visibility and permits the application to update only revocation time. Tenant background work can obtain at most 100 active candidates at a time. The producer must still check the current subscription, epoch and resolver decision for each reader, including retained MCP sources.
- At commit, changes to membership, audience, project, device or applicable deny rules re-evaluate existing subscriptions. A transaction-scoped lock orders a new follow against withdrawal. The checks can retire a subscription and cannot grant read access.
- For follow changes, the packaged client admits only bodyless `PUT` and `DELETE` on a canonical session ID in a checked workspace. It verifies the active frame, workspace identity, partition and generation and validates the returned session ID and state. The renderer receives no credentials.

## Atomic catalog and migration

The contract, title composer, mutable and digestible policies, source constraints and tests advance together to 29 notice kinds. The six internal follow events use a single fixed system title and the existing work-session link. The stored recipient, link ID, source occurrence, event and epoch identify a delivery. A partial unique index prevents replay across epochs. Existing notice inserts still pass through the notice writer.

`db-generate` ran `pnpm db:generate --name work_follow` in 8.37 s. The generated directory was assigned the reserved timestamp `20261216103000_work_follow` on top of `20261216102000_work_prompt_identity`. The snapshot parent, ordered list and `HEAD_ONLY` agree. No earlier migration changed. Fresh installation and populated upgrade preserve notice history, preferences, mutes, device state and role restrictions through repeated post-migration passes.

**Rollback** Keep the migration, follow rows and compatible catalog readers. Stop new producers and disable writes before rolling the client back. Older clients tolerate a missing detail field. Retain readers that recognize the new kind while stored follow notices remain.

## Test-first evidence

Times include local admission waits. Filtered cases were outside focused red runs. Every passing full-file run had zero skips. Repeated passes overlap.

| Check | First evidence | Passing evidence |
| --- | --- | --- |
| Notice contract | `catalog-red` failed 3 and passed 30 in 1.10 s. The kind, fixed composer and typed event projection were missing. | `catalog-green`, `notices-tracer` and `notices-gate` each passed 33 in 0.81, 0.70 and 0.69 s. |
| Installed and upgraded SQL | `db-red` failed 4 with 89 filtered in 41.71 s. `rls-red` failed 1 with 50 filtered in 14.76 s. The SQL inventory lacked the new kind and an actorless read initially exposed a follow row. | `catalog-fixed` passed 209 in 79.21 s. `catalog-gate` repeated the required four integration files with Work Zone and passed 145 in 137.21 s. |
| Authenticated API | `follow-red` failed all 4 in 17.66 s. `withdrawal-red` passed 3 and failed 1 in 29.19 s when immediate regrant revived the subscription. | `follow-fixed` passed all 13 follow and participant cases in 71.49 s. |
| Installed client | `desktop-red` failed 1 with 59 filtered in 1.59 s because the operations were absent. | `desktop-green` passed 60 in 1.95 s. The expanded origin and stale generation checks passed in `unit-feedback`. |

## Regression checks

Each test run used `pnpm exec vitest run --project <project> --maxWorkers 1` with the files below. The integration project used isolated PostgreSQL and Redis. The final combined project verification remains with the coordinator.

| Receipt | Project and files | Result | Seconds |
| --- | --- | --- | --- |
| `catalog-final` | Integration · DB skills-schema, bootstrap-schema, notices-schema, rls-isolation, API upgrade, notice/notices and workzone | 235 passed | 234.52 |
| `catalog-daemon`, `daemon-final` | Unit · local-runtime daemon | 267 and 267 passed | 108.62 and 129.51 |
| `unit-feedback` | Unit · contracts, notices, work-session, work-steer, protocol events, local-runtime git and desktop workspace-transport | 258 passed | 26.95 |
| `web-live` | Web · use-live-session and workzone-queries | 100 passed | 5.81 |
| `arh-final` | Integration · A access, backstop, viewer-fields, realtime-reauth, R realtime-presence, delivery-batching, mcp-replay, folder-reconnect, H rename, settle, scratch and schema-guard | 1 failed, 100 passed | 187.82 |
| `catalog-types`, `contracts-types`, `api-types`, `desktop-types`, `desktop-types-final` | `pnpm exec tsc --noEmit -p <package>/tsconfig.json` for DB, contracts, API and desktop | Passed | 4.53, 5.31, 87.29, 4.58, 63.67 |
| `catalog-fmt`, `follow-fmt`, `biome-final` | `pnpm exec biome check --write` on each owned slice then `pnpm exec biome check` on all 16 changed TypeScript files | Passed with 22 existing informational suggestions on the final check | 1.18, 0.45, 0.92 |

### Reproduction from the workspace root

Full-file commands below omit local admission wrappers. The check logs record the file selections and any focused filters for the first failures.

```bash
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/notices.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts \
  packages/contracts/src/contracts.test.ts packages/contracts/src/notices.test.ts \
  packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts \
  apps/local-runtime/src/git.test.ts packages/protocol/src/events.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/use-live-session.test.ts \
  apps/web/lib/workzone-queries.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 packages/db/src/skills-schema.int.test.ts \
  packages/db/src/bootstrap-schema.int.test.ts apps/api/src/upgrade.int.test.ts \
  apps/api/src/modules/notice/notices.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/follow.int.test.ts \
  apps/api/src/modules/work-session/participants.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 packages/db/src/skills-schema.int.test.ts \
  packages/db/src/bootstrap-schema.int.test.ts apps/api/src/upgrade.int.test.ts \
  apps/api/src/modules/notice/notices.int.test.ts packages/db/src/notices-schema.int.test.ts \
  packages/db/src/rls-isolation.int.test.ts apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/access.int.test.ts \
  modules/work-session/backstop.int.test.ts modules/work-session/viewer-fields.int.test.ts \
  apps/api/src/realtime-reauth.int.test.ts apps/api/src/realtime-presence.int.test.ts \
  modules/work-session/delivery-batching.int.test.ts modules/work-session/mcp-replay.int.test.ts \
  modules/work-session/folder-reconnect.int.test.ts modules/work-session/rename.int.test.ts \
  modules/work-session/settle.int.test.ts modules/work-session/scratch.int.test.ts \
  apps/api/src/schema-guard.int.test.ts
```

## Deviations and corrections

- **Rule 1** `catalog-tracer` passed 207 and failed 2 in 94.16 s. Earlier upgrade fixtures loaded functions referencing approval columns before those columns existed. Moved the three dependent definitions and grants after the prompt identity boundary. The older schemas and tests remain intact.
- **Rule 2** The closed source type, packaged operation map, personal event name and generic DB fixtures needed the additional approved notice writer, contract and database test paths. The session detail now also projects `work_session.terminal_view` through the existing resolver for the 10-20 reader.
- **Rule 3** `follow-green` failed setup after 43.26 s and skipped all 13 cases. The migrator could not declare a custom tenant parameter on a function. The trigger now scopes its live check to the affected row and restores the caller's transaction value. `follow-fixed` exercised all cases without extra privileges.

## Separate history regression

The A/R/H run reached the existing temporary-folder busy case in `apps/api/src/modules/work-session/scratch.int.test.ts:192`. Its fixture sends a running state with no prompt in flight. The pinned service checks for a dispatched prompt before accepting that transition. No follow action occurs in this test. The coordinator owns the fixture correction and rerun on the combined source. The frozen 10-21 projection leaves both files unchanged.

## Source identity

The frontmatter lists all 19 changed files. The manifest also covers the unchanged `apps/api/src/modules/work-session/index.ts`, `apps/api/src/modules/work-session/service.ts` and `apps/api/src/modules/notice/notices.int.test.ts`. The digest covers the sorted relative paths, each followed by NUL, the file bytes and NUL. This summary is excluded. Actual tokens count unified diff characters divided by four, rounded up, including the generated 2,732,548-byte snapshot.

- Tracer SHA-256 `fca90218d9be0326fb268722bc9f79cac9296060e2a4a32d2430c866b1641b7b`
- Source SHA-256 `9f8647416621d17308d643f8da456a766c16fe47c6d0c4512b7bd46b66f00f64`
- Per-file manifest SHA-256 `92a421a8d03b2979926101cb346fe067aa34b70ff622488495a7151b3862584e`
- Private check index through 30 receipts ending with `arh-final` SHA-256 `d39d3cfc33140c42885dd090ae8d835822d6ec8bfc6d6234af01c7290dd01cf8`

## Remaining checks

The client tests use two independent sign-ins and concurrent requests. They do not simulate a browser recovering a lost response during a native reconnect. The producer and navigation checks belong to 10-22 and the shared header to 10-23. Local fixtures use synthetic accounts and signed peers. Desktop transport tests use mocked Electron objects. They do not establish native acceptance. Browser acceptance, `pnpm verify` on the exact combined tree, planning state and any commits belong to the coordinator. This projection has no Git metadata.

## Self-Check: PASSED

Verified the source and manifest digests, the 22 covered paths and every receipt against its log. Reviewed the changed sources for placeholder implementations and disabled tests. No implementation stub remains.
