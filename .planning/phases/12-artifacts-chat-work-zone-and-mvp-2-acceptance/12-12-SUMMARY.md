---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "12"
status: complete
subsystem: api
tags: [work-zone, handoff, tenant-isolation, permissions, platform-cards]
requires:
  - phase: "12-06"
    provides: "Live destination preview and bound review fingerprint"
  - phase: "12-09"
    provides: "Preceding artifact migration and tenant isolation patterns"
provides:
  - "Private requester-owned launch reviews with one-use consumption"
  - "Versioned platform card ownership and a persistent source permission ceiling"
affects: [12-21, 12-22, 12-23, 12-24, 12-25]
tech-stack:
  added: []
  patterns: [Immutable review reference, transaction-scoped consumption, bounded expiration]
key-files:
  created:
    - apps/api/src/modules/work-session/launch-review.int.test.ts
    - apps/api/src/modules/work-session/launch-review.ts
    - docs/adr/0097-human-work-zone-cards.md
    - packages/db/drizzle/20261216122000_work_launch/migration.sql
    - packages/db/drizzle/20261216122000_work_launch/snapshot.json
    - packages/db/src/launch-isolation.int.test.ts
  modified:
    - apps/api/src/modules/organization/permissions/policy.ts
    - apps/api/src/modules/organization/permissions/resolve.ts
    - apps/api/src/upgrade.int.test.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/schema/app.ts
key-decisions:
  - "Reserve the session identity when saving the review and authorize only the original requester."
  - "Enforce the source ceiling before creator, administrator and host fallback while preserving independent owner duties."
requirements: [ART-04, ART-05, ART-06]
requirements-completed: []
duration: 31min
completed: 2026-12-16
actuals:
  tokens: 769008
  tasks: 2
  commits: 0
---

# Phase 12 Plan 12 · Keep a launch review private and consume it once

**Only the original requester can use an exact current launch review. Competing application pools admit one consumer. A failed activation rolls back the review, session and platform notice together.**

## Behavior and trust boundaries

- The linked migration adds five tenant tables and three composite identity indexes. It preserves earlier agent-authored cards and grant rows while separating platform launch and result identities. The pinned generator ran `pnpm db:generate --name work_launch` in 7.037s. Only the new directory name changed to the planned timestamp. The 12-09 artifact snapshot is its sole parent. All 216 earlier migration files match the inventory.
- The service stores the protected final edit, requester, verified client origin, reserved session, source and destination revisions, audience and fingerprint. The review expires after ten minutes or at an earlier admission deadline. Loading, rejection and consumption bind the full review ID, operation ID, revision and fingerprint. An exact retry requires fresh authorization. The deciding device owner cannot retrieve the requester's protected text or substitute a different caller.
- Two additional permission files carry and enforce the source restriction. The policy refuses concealed launch records before fallback, intersects current rights with the original ceiling and preserves independently authorized creator duties. Rejoining after revocation cannot restore an earlier grant generation. Existing session behavior stays intact.
- Stale or expired reviews lose their private material. Requester-scoped expiry and bounded tenant maintenance are distinct. A maintenance batch locks at most 100 due rows in deadline order and returns only a count. Proposed ADR-0097 records ownership and lifecycle decisions.

## Test-first evidence and corrections

1. An invalid fixture sort failed in 27.079s. With the actual key, missing tables failed the populated upgrade in 12.519s. Each focused run excluded 53 cases. The structure check passed in 15.910s. The separate creator authorization failure took 19.026s with 54 filtered. The first full group passed 71/72 in 124.606s because an added policy changed the exact catalogue. Incorporating the reserved identity check into the existing restrictive policy restored 72/72 in 50.222s and 50.127s.
2. Two of five cases failed in 18.819s. The preview persisted no private review and an SQL parameter shadowed the channel kind for thread roots. The focused diagnosis failed in 5.594s with three filtered. Qualifying the parameter and implementing review persistence restored 4/4 database cases in 5.778s and 6/6 service cases in 18.715s. The expanded group passed 49/49 in 34.502s.
3. Expiry without a user left an encrypted input behind. Its regression failed in 19.062s with seven filtered. Bounded tenant maintenance corrected the omission. The final runs below include that change and the thread correction.

| Final selection | Passed | Wall seconds |
| --- | ---: | ---: |
| Upgrade and database audience | 72/72 | 87.691 |
| Identical upgrade repeat | 72/72 | 89.692 |
| Launch review, isolation and existing cards | 49/49 | 35.454 |
| Permission policy and resolver | 264/264 | 2.421 |
| Start, visibility, proposals and cards | 113/113 | 84.118 |
| AI grants and transfer preview | 18/18 | 98.571 |
| Sharing, policy and database audience | 65/65 | 59.648 |
| Follow and launch audience | 12/12 | 93.383 |

No final group used a filter or skipped a case. The 113-case selection uses the four suite paths that produced 110/111 on the older 12-03 input. This is a later local result with an expanded inventory. API and database type checks passed in 46.608s and 10.653s. Biome checked seven files in 0.512s with seven pre-existing informational findings.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts packages/db/src/work-session-audience.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/launch-review.int.test.ts packages/db/src/launch-isolation.int.test.ts apps/api/src/modules/agent-channel/cards.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/organization/permissions/resolve.test.ts apps/api/src/modules/organization/permissions/audience.test.ts apps/api/src/modules/organization/permissions/work-zone-templates.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/modules/agent-channel/cards.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/ai-chat/grants.int.test.ts apps/api/src/modules/transfers/delg-transfer-preview.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/files/delg-sharing-download.int.test.ts apps/api/src/modules/work-session/policy.int.test.ts packages/db/src/work-session-audience.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/follow.int.test.ts apps/api/src/modules/work-session/launch-audience.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p packages/db/tsconfig.json
pnpm exec biome check apps/api/src/upgrade.int.test.ts packages/db/src/schema/app.ts packages/db/src/launch-isolation.int.test.ts apps/api/src/modules/work-session/launch-review.ts apps/api/src/modules/work-session/launch-review.int.test.ts apps/api/src/modules/organization/permissions/policy.ts apps/api/src/modules/organization/permissions/resolve.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 11 paths above are compared with the launch and artifact input after joining the 12-03 and 12-06 sources. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 3,076,030 characters. The estimate rounds up after dividing by four and excludes this summary. The complete generated snapshot is included. Duration is the rounded span of the recorded checks from 20:11:52 to 20:42:36 UTC on 2026-12-16, including waits. This measure uses the first and last receipt timestamps.

- Existing inputs SHA-256 `e3124c4d8f9e10e472d65eaeb54199f0b3b64ea97cd30b7b0e808ce134ac1c6c`
- Source SHA-256 `7bdcb109574bc520797ac66518cc550f1f24b79d59c3d072f42f6f699c650801`
- Per-file manifest SHA-256 `21e5cd54b68b0de2e92ffc0744df096a3ff01bbec05fab4701744e52b2c08d70`
- Baseline graph SHA-256 `40c93d42c5bd6878e8245f5cafe6f1c57f7da96952a2cd65e13c45b12136ffa8`
- Combined source graph SHA-256 `7da1a1d86d60fdc0b367de0b541aca8cee1bbdf6c7a162f9acdff4959c240db5`
- Check index SHA-256 `4ccd0017a514b967cc3d37fb485ca2f1e21253fd00a160542245635f7a6154e1`
- Command index SHA-256 `2e85c4f90bbadb67afb3b18d2a99a4aa8f8be2b2aa8eabc2514c1db63e4a7c52`
- Prior migration inventory SHA-256 `cb54372719186149f7f3283c12054899ba2b9c65fa87cb7a638358f829ba9dc2`
- Migration SQL SHA-256 `f5ef341079f7614853a4737df7c3dffb616d28bd3e2fef5ed49465714ea3944d`
- Migration snapshot SHA-256 `b49e69212bf99cc25b5f68defd18582d8b5eb4713d23633f2df8e7584af31c72`

## Remaining checks

Request routes, superseding edits, host promotion, delivery-time authorization, card rendering and periodic scheduling belong to downstream plans. These checks used disposable databases. No live migration or browser acceptance is represented. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 11 source hashes and the aggregate against the combined source graph. Matched all eleven files to the 12-21 input, checked both migration identities and 216 earlier entries, and verified 32 indexed command outcomes and log hashes.
