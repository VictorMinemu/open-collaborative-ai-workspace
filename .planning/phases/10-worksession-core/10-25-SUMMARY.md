---
phase: 10-worksession-core
plan: "25"
status: complete
subsystem: work-zone
tags: [postgresql, pg-boss, retention, react, audit]
requires:
  - phase: 10-23
    provides: Integrated session module and refreshed presence fixture
  - phase: 10-21
    provides: Work follow schema and the preceding migration snapshot
  - phase: 10-02
    provides: Completion timestamps and host admission checks
provides:
  - Optional organization policy for archiving completed sessions
  - An hourly worker that rechecks completion and outstanding work under lock
  - Upgrade, policy, authorization and concurrent archive regression tests
affects: [10-26, 10-27]
tech-stack:
  added: []
  patterns: [tenant discovery by ID, completion keyset pagination, locked archive decision]
key-files:
  created:
    - apps/api/src/modules/work-session/auto-archive.int.test.ts
    - apps/api/src/modules/work-session/auto-archive.ts
    - packages/db/drizzle/20261216104000_work_archive/migration.sql
    - packages/db/drizzle/20261216104000_work_archive/snapshot.json
    - packages/db/src/work-archive.int.test.ts
  modified:
    - apps/api/src/lib/jobs.test.ts
    - apps/api/src/lib/jobs.ts
    - apps/api/src/modules/work-session/controller.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/policy.int.test.ts
    - apps/api/src/modules/work-session/policy.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/upgrade.int.test.ts
    - apps/web/components/settings/work-zone-policy-settings.test.tsx
    - apps/web/components/settings/work-zone-policy-settings.tsx
    - packages/contracts/src/work-zone-policy.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/jobs-schema.ts
    - packages/db/src/schema/app.ts
key-decisions:
  - Only a known completion starts the clock. Archive is off by default.
  - Omitted settings survive concurrent changes. An explicit null disables the policy.
  - A scheduled archive uses the existing archive transaction and a system audit.
requirements: [WZ-15, WZ-01]
requirements-completed: []
duration: 40min
completed: 2026-12-16
actuals:
  tokens: 726557
  tasks: 3
  commits: 0
---

# Phase 10 Plan 25 · Automatic archive for completed Work Zone sessions

An organization can choose 1–3,650 elapsed days after completion. Settling or renaming a session leaves its archive clock alone. Reopening clears completion. Automatic archive leaves files in place.

## Accomplishments

1. The generated migration adds a nullable smallint, a range check and a partial index on organization, completion and session ID. Its only predecessor is `20261216103000_work_follow`. All 8,309 prior snapshot entries remain, with three additions and no changes to foreign keys or existing policies. The populated upgrade runs twice, retaining ownership, private visibility, known and unknown completion, failure, offline and settled state, and separate settings for two tenants. Fresh-install tests exercise forced RLS as `ocw_app`.
2. The existing `work_zone.manage` guard covers both policy routes. The optional contract and Settings switch distinguish an older server, a disabled policy and a configured age. The audit records the changed key. Partial saves omit an untouched age from the upsert, even after waiting behind a concurrent disable. An untouched form follows refreshed settings. Blank or invalid enabled values cannot be saved.
3. The empty `work_session.archive_scan` job runs at minute 17 each hour. Discovery pages up to 100 tenant IDs. Within each tenant the worker pages 50 completions by timestamp and ID, preserving PostgreSQL microseconds. It locks one session, compares the exact completion, checks the elapsed 24-hour periods, locks the policy and project when available and rechecks admission. Commands, active or queued prompts, approvals, checkout conflicts, conversions, removed projects, scratch and reserved folders prevent archive. The existing archive path records a system action with the owner, device, session and agent when present. A completed session keeps its existing summary. The worker issues no file deletion.

For an older reader, disable the setting, let active scans finish and stop the new worker before reverting application code. Retain the additive schema and completion history. Earlier readers may omit the field. Disabling prevents subsequent automatic archives and leaves already archived sessions read-only. The populated upgrade and older-client writes were exercised locally. A binary downgrade was not exercised.

## Test-first evidence

These preparatory runs used the 10-22 precursor. Times are seconds reported by Vitest. Named filters excluded unrelated cases. Passing repeats overlap and are excluded from the final totals.

| Check | First useful failure | Follow-up |
| --- | --- | --- |
| Fresh DB and populated upgrade | `p25freshRed` failed 2 in 5.79. `p25upgradeRed` failed 1 with 48 filtered in 10.40. The column and index were absent. | `p25dbGen` generated the migration. The reserved timestamp follows the existing tip. `p25upgradeTrial` and `p25upgradeScan` each passed 51 in 32.95 and 135.79. |
| Policy read, change and clear | `prepArchiveApiRed` failed 1 with 38 filtered in 15.56. The default was missing. | `p25policyTrial` passed all 40 in 11.46, including the overlapping save below. |
| Older partial save | `prepArchiveRaceRed` failed 1, passed 1 and filtered 38 in 11.56. The older write restored the previous interval. | The update now omits an absent key. The blocked writer observed the committed disable. |
| Settings controls | `prepArchiveWebRed` failed 8 with 46 filtered in 1.62. `prepArchiveWebTrial` failed 3 and passed 51 in 1.17 while the existing save and section checks still failed. | `p25policyWeb` passed 54 in 1.16. |
| Refreshed Settings | `p25webReloadRed` failed 1 and passed 54 in 1.50. An untouched draft restored the old age. | `p25webReload` passed 55 in 2.11. |
| Queue registration | `p25jobRed` failed 1 and passed 42 in 1.87. | `p25jobTrial` passed 43 in 1.20. |
| Real queued worker | The first three attempts had fixture errors. `p25sweepRed4` failed 8 in 16.02 on the unknown queue. `p25sweepTrial` passed 7 and failed the reopening control with 403 in 17.10. | Granting the fixture owner the normal queue permission kept production checks intact. `p25sweepTrial2` passed 8 in 21.80. `p25pagesTrial` passed 9 in 27.47 after adding the equal-time second page. |

## Local verification

The final selections below passed **735 tests in 24 files**, with zero skips or failures. Times include local slot admission. The coordinator ran the first five groups on the 10-23 integration plus the archive changes. Their 17 file hashes, counts and results match the recorded graph. The only subsequent source edit fixed the Settings reset handler. The final web and agent rename checks ran after that edit.

| Selection | Passed | Seconds |
| --- | ---: | ---: |
| H · schema guard 7, upgrade 49, archive DB 2 | 58 | 63.946 |
| Policy 40 and jobs integration 16 | 56 | 68.744 |
| H · archive 9, rename 5, settle 10, scratch 9, lifecycle 3 and approval authority 9 | 45 | 144.875 |
| S · start 26 and Work Zone 26 | 52 | 46.945 |
| A · access 11, backstop 3, viewer fields 20 and realtime reauthorization 20 | 54 | 86.213 |
| Agent rename, including stale and unauthorized attempts | 9 | 30.83 |
| U · work session and steering contracts, Git, daemon and jobs | 406 | 110.60 |
| Settings rendering and request construction | 55 | 1.97 |

API, DB, contracts and web typechecks passed in 64.59, 2.86, 3.21 and 9.49 seconds. The API check includes the 10-23 presence ping fixture refresh. Scoped Biome passed on all 17 TypeScript and TSX files in 0.57 seconds. The seven informational template suggestions in existing mini-app schema code remain outside this change. The generated snapshot and SQL received separate schema checks.

## Reproduction

Run at the repository root with the local typecheck and database slots. Each integration selection uses one worker. The generation command applies only to the pre-migration schema checkout with the new schema definitions.

```bash
pnpm db:generate --name work_archive
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/{schema-guard,upgrade}.int.test.ts packages/db/src/work-archive.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/lib/jobs.int.test.ts apps/api/src/modules/work-session/policy.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/{approval-authority,auto-archive,lifecycle,rename,scratch,settle}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/start.int.test.ts apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/{access,backstop,viewer-fields}.int.test.ts apps/api/src/realtime-reauth.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/rename-agent.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/{work-session,work-steer}.test.ts apps/local-runtime/src/{git,daemon}.test.ts apps/api/src/lib/jobs.test.ts
pnpm exec vitest run --project web apps/web/components/settings/work-zone-policy-settings.test.tsx
for project in apps/api packages/db packages/contracts apps/web
do
  pnpm exec tsc --noEmit -p "$project/tsconfig.json"
done
pnpm exec biome check apps/api/src/lib/jobs{,.test}.ts apps/api/src/modules/work-session/{auto-archive,auto-archive.int.test,controller,index,policy,policy.int.test,routes,service}.ts apps/api/src/upgrade.int.test.ts apps/web/components/settings/work-zone-policy-settings{,.test}.tsx packages/contracts/src/work-zone-policy.ts packages/db/src/{jobs-schema,schema/app,work-archive.int.test}.ts
```

## Deviations from Plan

- **Rule 1 · Settings reset.** The initial 55 web tests passed in 1.65 seconds and Biome passed in 0.74 seconds. The web typecheck caught TS2552 in 7.95 seconds at line 377. Reset still called the removed setter. The coordinator changed that one line to `setArchiveEdit(undefined)` and the affected checks passed again.
- **Rule 2 · Required integration.** The six additional paths cover the queue catalog and job contract test, tenant discovery in post-migration SQL, system attribution in the controller, summary deduplication in the service and the route exemption from live reauthorization for retention-only changes.
- **Verification scope.** The Work Zone and daemon regressions were checked at the integrated boundary. Separate runs after each preparatory slice and a separate pre-expansion tracer repeat are unconfirmed. The worker tests enqueue and drain real pg-boss jobs directly. They do not wait for a wall-clock tick. Both winners were observed for reopening versus two workers and manual versus automatic archive. The rename precedes the sweep. The conversion and scratch tests use existing blocked states. No separate simultaneous rename, conversion or reserved-folder-expiry race is claimed. Bot wake and receipt counts were not independently instrumented in the archive suite.

## Threat Flags

| Flag | File | Description |
| --- | --- | --- |
| threat_flag: database | `packages/db/sql/post-migrate.sql` | The new security-definer discovery function returns only due organization IDs, pins its search path, revokes public execution and grants execution to the application role. All session reads and effects use tenant transactions. |

## Source identity and handoff

The 20 paths above are the full source delta against the integrated 10-23 predecessor. The source digest covers each sorted repository-relative path, NUL, file bytes and NUL. The manifest contains the individual SHA-256 values. The 2,906,225 unified diff characters include the generated snapshot and exclude this summary. Dividing by four and rounding up gives the recorded token count.

- Initial archive graph SHA-256 `308afd8084ff44240533ad310b49a5e49f1aa3a608f9f40a2bf8a9301b4bebd4`
- Final archive graph SHA-256 `da83e245956558cd4d5347f89d68bd21c9e37b692a0f5e08c338a7a9977fedd9`
- Final owned source SHA-256 `240db939e971af9b208b4120c028fb08722960f673eea9d5639b178a31105437`
- Per-file manifest SHA-256 `3099a80b8d2c3b858089d5a844be1000a7dd4d6409ec4f22d1285eab92eb463a`
- Private check index SHA-256 `ff8b72d538e4adb8dceb2b36a3b62ed92775e1e59bc7c69351458264ef05925b` covering 18 entries including the self-check

The evidence spans approximately 40 minutes from the first recorded failure to the last focused suite. The coordinator owns the combined `pnpm verify` gate before any commit, shared planning updates and requirement closure. No commit was made in the private projection. Plans 10-26 and 10-27 retain the combined upgrade and acceptance checks. These local results establish no browser interaction, native installation or physical-device acceptance.

## Self-Check: PASSED

Verified the 20 files against the final graph, the exact single-line Settings change, the manifest, the aggregate digest, local log hashes and the five integration receipts. No new skipped tests, unresolved stubs or temporary test markers were found.
