---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "05"
status: complete
subsystem: api
tags: [artifacts, policy, postgres, retention, work-zone]
requires:
  - phase: "12-01"
    provides: "Protected storage adapter and proposed storage defaults"
provides:
  - "Disabled-by-default storage policy and additive upgrade"
  - "Revision-checked tenant edits, audit and cleanup notifications"
affects: [12-09, 12-10, 12-11, 12-18]
tech-stack:
  added: []
  patterns: [Tenant locking, monotonic revisions, post-commit invalidation]
key-files:
  created:
    - packages/db/drizzle/20261216120000_artifact_policy/migration.sql
    - packages/db/drizzle/20261216120000_artifact_policy/snapshot.json
  modified:
    - apps/api/src/modules/work-session/policy.int.test.ts
    - apps/api/src/modules/work-session/policy.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/upgrade.int.test.ts
    - apps/web/components/settings/work-zone-policy-settings.tsx
    - packages/contracts/src/work-zone-policy.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/schema/app.ts
key-decisions:
  - "Recheck the administrator and policy revision under the organization lock."
  - "Preserve a disable cutoff and apply stricter retention without extending a stored deadline."
requirements: [ART-03, ART-01]
requirements-completed: []
duration: 13min
completed: 2026-12-16
actuals:
  tokens: 728010
  tasks: 2
  commits: 0
---

# Phase 12 Plan 05 · Require explicit organization consent for artifact retention

**A new or upgraded organization starts with persistence disabled. Only an eligible administrator can deliberately edit retention or storage mode, and a stale edit cannot replace newer policy.**

## Behavior and trust boundaries

- Missing policies and new or upgraded rows start disabled with 30 days, revision 1 and a private last-disable cutoff of zero. Both enabled modes require protection. Encrypted-only also requires verified format and key state. Sensitive sessions remain ineligible. Retention accepts whole days from 1 to 3650. The earlier of the stored deadline and the current limit from publication applies against database time.
- The existing route serializes creation and edits per tenant, then checks the current actor, admin role and management permission under lock. Artifact edits require the expected revision. Stale edits return HTTP 409 `artifact_policy_changed`. No-op or unrelated edits preserve the revision. The trigger tracks actual changes and prevents old generations from reviving after a disable.
- The existing audit records the actor and changed fields. A second API instance observed the committed revision through a private Redis hint. Disabling, shortening retention and switching to encrypted-only request cleanup. Durable cleanup and admission still require live policy checks.
- The additive migration includes the artifact key discriminator. The installed generator ran `pnpm db:generate --name artifact_policy` in 5.747s. Only the generated directory name changed to the planned timestamp. SQL and snapshot bytes were retained. The snapshot has the single preceding prompt references parent. All 212 earlier migration paths match their inventory.

## Test-first evidence and corrections

1. The upgrade assertion first failed on missing columns in 51.136s with 51 filtered. The first full selection passed 102/103 in 79.625s. Adding the new migration tip to the second exact catalogue restored 103/103 in 60.295s and 60.493s.
2. The first opt-in assertion failed in 15.279s with 40 filtered. Existing Settings tests passed 53/55 in 1.841s because the legacy draft replayed the new fields during unrelated saves. An approved tenth file from 12-10 keeps those fields out of the old draft. The unchanged tests passed 55/55 in 1.578s.

| Final selection | Passed | Wall seconds |
| --- | ---: | ---: |
| Policy and authorization | 63/63 | 35.699 |
| Sharing, policy and live audience | 65/65 | 43.824 |
| Storage, attachments and transfers | 72/72 | 83.846 |

No required final selection skipped cases. API, contracts, database and web types passed in 57.184s, 6.891s, 4.474s and 13.771s. Biome checked seven TypeScript files in 0.497s. Seven existing informational findings matched the baseline. The final migration history check passed in 0.168s.

## Supplemental failure and later integration

The extra contract sweep passed 219/220 in 6.762s. The inherited `visibility.ts` read `app.work_session_access` directly, contrary to the inventory guard. The later integrated source places the owner check in `facts.ts`. Its independent parity selection passed 28/28 in 1.697s with zero skips. Four policy-plan paths evolved in that later graph. The 28-case run covers the guard that failed in the earlier sweep.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts packages/db/src/rls-isolation.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/policy.int.test.ts apps/api/src/authz.int.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/settings/work-zone-policy-settings.test.tsx
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/files/delg-sharing-download.int.test.ts apps/api/src/modules/work-session/policy.int.test.ts packages/db/src/work-session-audience.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/storage.int.test.ts apps/api/src/modules/artifact/attachments.int.test.ts apps/api/src/modules/work-session/file-transfer.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/session-settings.test.ts packages/contracts/src/scratch.test.ts packages/contracts/src/work-browser.test.ts packages/contracts/src/work-session-tools.test.ts packages/contracts/src/device-project-create.test.ts packages/contracts/src/bot-work-zone.test.ts apps/api/src/modules/work-session/controls.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts apps/api/src/modules/work-session/title.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p packages/db/tsconfig.json
pnpm exec tsc --noEmit -p apps/web/tsconfig.json --incremental false
pnpm exec biome check apps/api/src/modules/work-session/policy.int.test.ts apps/api/src/modules/work-session/policy.ts apps/api/src/modules/work-session/routes.ts apps/api/src/upgrade.int.test.ts apps/web/components/settings/work-zone-policy-settings.tsx packages/contracts/src/work-zone-policy.ts packages/db/src/schema/app.ts
# Later integrated selection
pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/work-session/inventory-parity.test.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 10 paths above are compared with the policy input containing the 11-12 migration and 12-01 storage changes. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 2,912,037 characters. The estimate rounds up after dividing by four and excludes this summary. The generated snapshot is included in full. Duration is the rounded span of the recorded checks from 19:06:50 to 19:19:32 UTC on 2026-12-16, including waits. This measure uses the first and last receipt timestamps.

- Existing inputs SHA-256 `af81759d75e625555b1d6acb50678101549d80e2637ec1eb5a572331306d6219`
- Source SHA-256 `e483934f890928fd0a00073a4b30546385c2cc2f3297034610f32ac03ea5bf2d`
- Per-file manifest SHA-256 `1d39ccbe8f0c48c78dd436511268d36ae9c85599e13a4d0bf3c368bc8fb20629`
- Baseline graph SHA-256 `02a985d9dc11b96531a59747118033cd0283a326350e02933917eae05bd844e8`
- Combined source graph SHA-256 `27c9f68ec3ccb63dada30be6d3e633f93696c2e79b12015e856c7b5dc817a781`
- Check index SHA-256 `cff6ba6537f14c1194cbd65bf72bf429f46719e041eb00cbc008f21748bb88bd`
- Command index SHA-256 `398351a0943805085e89f49663c627ceb34925816361a8728d33b5f2ece79a54`
- Prior migration inventory SHA-256 `7184261d1a88c42ee783d2fff0ccd69373e221b4afe90abccc80f281e2288823`
- Policy migration SHA-256 `4ea25e692deb36289c77ad891a3133429b663f7935c9b3cedf404b65c5af6b3f`
- Policy snapshot SHA-256 `f9cad1c01d1751cd7e7d736faa7fdc18010b6f592baa02f106fce2e978c25844`
- Later integrated source graph SHA-256 `16f5d09ef841a7b1c485751cbfac615d75f7d052ffaece57bfb2db1041f64f5b`
- Later inventory parity report SHA-256 `4c944c35724a76ffc0de1254eed8d143eaba6dc95a9cb7480f7ffa87603a5682`

## Remaining checks

Preserve the 12-02 type-only command entry when joining schema changes. Plans 12-09 and 12-18 own transactional invalidation, shortened deadlines and cleanup even after missed notifications. The complete 220-case selection has no repeat in this record. No live migration was performed. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 10 source hashes and the aggregate against the combined source graph. Matched the ten policy paths to the 12-10 input, rehashed 24 indexed logs and verified the prior migration inventory, parent and independent parity result.
