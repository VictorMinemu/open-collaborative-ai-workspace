---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "09"
status: complete
subsystem: api
tags: [work-zone, artifacts, reservation, postgres, row-level-security]
requires:
  - phase: "12-05"
    provides: "Storage policy, monotonic revision and disable cutoff"
  - phase: "12-07"
    provides: "Checked document identity and bounded source contract"
provides:
  - "Tenant-isolated transfer ownership, versioned shares and cleanup records"
  - "Idempotent reservation of a checked selection before any external work"
affects: [12-12, 12-13, 12-14, 12-15, 12-18]
tech-stack:
  added: []
  patterns: [Transaction-scoped reservation, current selection proof, immutable metadata]
key-files:
  created:
    - apps/api/src/modules/artifact/reservation.int.test.ts
    - apps/api/src/modules/artifact/reservation.ts
    - packages/db/drizzle/20261216121000_session_artifacts/migration.sql
    - packages/db/drizzle/20261216121000_session_artifacts/snapshot.json
    - packages/db/src/artifact-isolation.int.test.ts
  modified:
    - apps/api/src/modules/artifact/index.ts
    - apps/api/src/modules/work-session/artifact-selection.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/upgrade.int.test.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/rls-isolation.int.test.ts
    - packages/db/src/schema/app.ts
key-decisions:
  - "Allocate both cleanup records before dispatch and keep pending recipients inactive."
  - "Require a fresh checked selection and live policy even when replaying a previous result."
requirements: [ART-01, ART-02, ART-03]
requirements-completed: []
duration: 24min
completed: 2026-12-16
actuals:
  tokens: 753827
  tasks: 2
  commits: 0
---

# Phase 12 Plan 09 · Reserve an artifact once across competing callers

**Two application pools can converge on one reservation. Reusing the operation with another selection or recipient set fails. A retired publication cannot be recovered by replay.**

## Behavior and trust boundaries

- The additive migration creates five tenant tables for transfers, immutable artifacts, exact versioned shares, hashed link receipts and durable cleanup. The database adds a composite session target and retains the shared command type. Both upgrade catalogues include the new tip.
- Application-role inserts are limited to the initial transfer columns. The database allocates private identifiers and creates two cleanup records and inactive recipients in one transaction. Tenant and restrictive policies prevent direct publication edits. Device lookups require the current pending command and connection. Maintenance sees due object ownership within one tenant. Neither projection authorizes reading content.
- The reservation checks the exact live object returned by the Files decision, the authenticated actor, source identity, recipients, protection and policy revision. A copied, mutated, stale or borrowed observation fails. Rechecking runs inside the tenant transaction without another host read or storage call. A rollback releases the reservation and its cleanup records together.
- Three paths supplement the nine planned files. The database isolation suite seeds all five tables across two organizations. The Work Session selector remembers validated observations privately and its public module exports the shared decisions. The Artifact module resolves the public entry after initialization to avoid a cycle.

## Test-first evidence and corrections

1. The first two focused upgrade attempts failed in 16.536s and 30.999s with 52 cases filtered each. The populated schema lacked the transfer relation. The pinned generator ran `pnpm db:generate --name=session_artifacts` in 5.683s. Only the generated directory name changed to the planned timestamp. The snapshot follows the 12-05 policy migration.
2. The first full upgrade passed 102/104 in 71.943s. A second exact migration catalogue needed the new tip and an older cascade fixture shared the synthetic session. Correcting both preserved earlier assertions. The two full repeats passed 104/104 in 65.561s and 80.106s.
3. The public selection export was missing in the first reservation case, which failed in 125.333s with three filtered. The next run passed all three database cases and failed four reservation cases in 50.042s. Implementing the transaction restored 7/7 in 39.929s.

| Selection | Passed | Wall seconds |
| --- | ---: | ---: |
| Upgrade and isolation repeat | 104/104 | 80.106 |
| Owner and caller checks before the final replay assertion | 62/62 | 101.674 |
| Final reservation and artifact isolation | 8/8 | 93.393 |

No final integration case was skipped. Only the reservation test changed after the 62-case selection. Its final replay case used a disposable migrator fixture to supply and remove a publication. Two application-role pools saw the same committed ID before retirement and denial after retirement. The database and final API type checks passed in 2.674s and 95.073s. Biome passed in 0.446s.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts packages/db/src/rls-isolation.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/reservation.int.test.ts packages/db/src/artifact-isolation.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/reservation.int.test.ts packages/db/src/artifact-isolation.int.test.ts apps/api/src/modules/work-session/artifact-selection.int.test.ts apps/api/src/modules/work-session/policy.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p packages/db/tsconfig.json
pnpm exec biome check apps/api/src/modules/artifact/index.ts apps/api/src/modules/artifact/reservation.int.test.ts apps/api/src/modules/artifact/reservation.ts apps/api/src/modules/work-session/artifact-selection.ts apps/api/src/modules/work-session/index.ts apps/api/src/upgrade.int.test.ts packages/db/src/artifact-isolation.int.test.ts packages/db/src/rls-isolation.int.test.ts packages/db/src/schema/app.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 12 paths above are compared with the storage policy and checked selection input. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 3,015,308 characters. The estimate rounds up after dividing by four and excludes this summary. The diff includes the complete generated snapshot. The receipt aggregate covers 19 command and numeric outcome pairs under the same sorting rule. Duration is the rounded span of the recorded checks from 19:30:45 to 19:55:12 UTC on 2026-12-16, including waits. This measure uses the first and last receipt timestamps.

- Existing inputs SHA-256 `ae41167f4a34348f70c3399a56c5db5a518d109b9796d236a190c85909a0472c`
- Source SHA-256 `1c45f71768ae38cf610ce3c38f896d30033a6a58d608d09ef8bf99b08512a378`
- Per-file manifest SHA-256 `fa6a9338dee1a5ff7d753757a4a935461c4b66767202107c11d6aebf11efd355`
- Baseline graph SHA-256 `c189dd922dd36cc701db00759ad7ef24a38ac80e1a79495c8edaf188bf3d8ae9`
- Combined source graph SHA-256 `bb068a3a75116763cafc6bd08557f1235c9d05876026bc8cbb4a2f709fd07577`
- Command and numeric outcome aggregate SHA-256 `5c737a08e81a6fd65abbc9135cfd855a807305fb3ea5997a602d380b2543707c`
- Migration SQL SHA-256 `51828e2ec2aad12e2204aa33859ed698cd716d0c520286f6309208463e37b3f4`
- Migration snapshot SHA-256 `171b20f7b1ae5e47d1c588f00656c76023c076b510ab465274210a912c79d776`

## Remaining checks

Command enqueue, authenticated claims, seal association, signing, verified completion, actual publication, redemption and object deletion belong to later plans. No live migration or object-store transfer was performed by this selection. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 12 source hashes and the aggregate against the combined source graph. Matched twelve paths to the 12-12 schema preparation, checked the migration parent, confirmed all six first-task files remained unchanged and verified 19 command and outcome pairs.
