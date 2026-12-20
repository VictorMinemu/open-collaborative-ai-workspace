---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "18"
status: complete
subsystem: api
tags: [work-zone, artifacts, retention, postgresql, garage]
requires:
  - phase: "12-17"
    provides: "Verified publication, audience activation and cleanup ownership"
provides:
  - "Live retention decisions and irreversible deadline reductions"
  - "Restartable cleanup of staging objects, protected copies and owned keys"
affects: [12-19, 12-20]
tech-stack:
  added: []
  patterns: [row-level security, lease fencing, bounded deletion]
key-files:
  created:
    - apps/api/src/modules/artifact/artifact-lifetime.int.test.ts
    - apps/api/src/modules/artifact/artifact-lifetime.ts
    - apps/api/src/modules/artifact/artifact-sweeper.int.test.ts
    - apps/api/src/modules/artifact/artifact-sweeper.ts
  modified:
    - apps/api/src/modules/artifact/index.ts
    - apps/api/src/modules/artifact/session-storage.ts
    - apps/api/src/modules/artifact/storage.ts
    - apps/api/src/modules/work-session/policy.ts
    - apps/api/src/testing-artifact-storage.ts
    - packages/db/sql/post-migrate.sql
key-decisions:
  - "Enforce current policy on reads independently of object reclamation."
  - "Confirm absence after the last possible write and verify ownership again before settling cleanup."
requirements: [ART-01, ART-02, ART-03]
requirements-completed: []
duration: 18min
completed: 2026-12-17
actuals:
  tokens: 15151
  tasks: 2
  commits: 0
---

# Phase 12 Plan 18 · Enforce retention and recover interrupted deletion

**Tightening policy cuts off access immediately. A restartable cleanup worker then removes the exact objects and key owned by each expired operation.**

## Policy and cleanup

1. Artifact and Work Session share `lockArtifactPolicy` and `decideArtifactStorage`. Stored readers supply the original publication time and persisted retirement deadline. Both supported storage modes require a verified format and key. A policy revision closes stale pending work, revokes outstanding links and shortens existing deadlines permanently. Row-level security stops reads even during a deletion outage.
2. The worker runs at startup and every 60 seconds. An advisory lock coordinates replicas. Each pass takes up to 32 identifiers and checks tenant ownership before deletion. Claims last 60 seconds, use a stored nonce digest and require a matching version at settlement. Deletion and the confirming metadata request share a ten-second budget. Failures retry independently after 30 seconds.

A staging write can outlive its signing cutoff. Cleanup uses the later of transfer expiry and the signed cutoff plus a 30-second allowance. A pass begun before that boundary must repeat deletion, even if it first observed absence. Once all owned objects are absent, a transaction retires the publication and shares, clears private transfer fields, verifies removal through the existing key owner and records a content-free system audit. Immutable operation identifiers and cleanup evidence remain.

The three additional paths expose the existing object key helper in `session-storage.ts`, support a shared cancellation deadline in `storage.ts` and enforce narrow cleanup transitions in `post-migrate.sql`. Current text and Markdown previews use the existing object. Any separately persisted rendition will need its own cleanup record.

## Test-first evidence and corrections

- The first retention test failed in 17.423 s. A seven-day policy still left 29 whole days on the stored publication. After binding retirement to policy revision, the same five-file first task snapshot passed 62/62 twice in 81.163 s and 59.451 s across lifetime, policy and publication recovery.
- Startup left expired cleanup work untouched in the first worker case, which failed in 25.568 s. The worker then passed 7/7 in 19.848 s. The full worker, lifetime and attachment group passed 47/47 in 65.360 s. Both planned groups ran without skips.
- A focused populated upgrade passed 1/1 in 22.400 s with 52 other upgrade cases excluded by name. It reapplied migrations twice and checked older transfers and operation uniqueness. The storage unit suite passed 15/15 in 9.869 s. Seven adjacent integration suites passed 40/40 in 133.364 s. The two API type checks passed in 39.027 s and 50.181 s. Biome checked nine TypeScript files in 0.292 s.
- The tests used a synthetic signed device, two API replicas, an API restart and disposable PostgreSQL, Redis and Garage. Fixture setup controlled deadlines and competing claims. The application role exercised the actual transitions.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

These commands reproduce the public test selections. Private scheduling and output settings are omitted. The integration groups use one worker on disposable local services. Some groups share tests, so their counts are reported separately.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/artifact-lifetime.int.test.ts apps/api/src/modules/work-session/policy.int.test.ts apps/api/src/modules/work-session/artifact-recovery.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts --testNamePattern 'preserves old file transfers and rejects duplicate artifact operations after a populated upgrade'
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/artifact-sweeper.int.test.ts apps/api/src/modules/artifact/artifact-lifetime.int.test.ts apps/api/src/modules/artifact/attachments.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/artifact/artifact-lifetime.ts apps/api/src/modules/artifact/index.ts apps/api/src/modules/work-session/policy.ts apps/api/src/modules/artifact/artifact-lifetime.int.test.ts apps/api/src/modules/artifact/artifact-sweeper.ts apps/api/src/modules/artifact/artifact-sweeper.int.test.ts apps/api/src/testing-artifact-storage.ts apps/api/src/modules/artifact/session-storage.ts apps/api/src/modules/artifact/storage.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/artifact/storage.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 packages/db/src/artifact-isolation.int.test.ts apps/api/src/modules/work-session/artifact-command.int.test.ts apps/api/src/modules/artifact/reservation.int.test.ts apps/api/src/modules/artifact/completion-recovery.int.test.ts apps/api/src/modules/artifact/artifact-staging.int.test.ts apps/api/src/modules/artifact/storage.int.test.ts apps/api/src/modules/artifact/session-storage.int.test.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 10 paths above are compared with the graph containing verified publication and recovery. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 60,602 characters. The estimate rounds up after dividing by four and excludes this summary. The command receipt aggregate applies the same rule to 12 command records and their logs. Times below measure elapsed command time including local queueing. Duration rounds the recorded check intervals from 2026-12-17 14:37:59 to 14:55:42 UTC to the nearest minute, including waits within each interval. The execution handoff supplies both endpoints.

- Existing inputs SHA-256 `f3d3785d3d64921ddb8c7a4de459d24dc894679bcc9b71213947a99cd203d182`
- Source SHA-256 `04c3f371f834a42bac3f8ae8d207de2c0c1614292fbe90f6185105acc2a77e4a`
- Per-file manifest SHA-256 `3a45078914ce1b1413da93284dbad6d30f7b8ea9aef70675419dd29cc11a80a1`
- Baseline graph SHA-256 `ea935421d41636c7bcddb3cbd71223fe65d9a8c591002328646d680b19f86bd4`
- Combined source graph SHA-256 `b6b67635c92fefcd31a497b381a9a9e23db3c18dfb17cb1c067e4eea560b5bc4`
- First task source SHA-256 `4a7735011e248a776e56f529e4ab4f02a73693081cf78cfedf1938b54816cc7c`
- Execution handoff SHA-256 `9cf0e5903a34ced6501cbc5c4e2c93037759360d77e34b263dae9528cf811825`
- Command receipt aggregate SHA-256 `59e99eaa47bf7a5900e7503267579c57fe699540eebe1d7352578deca75555c2`

## Remaining checks

A result posted back to Chat introduces a foreign key that requires the later 12-19 cleanup change. The database rules differ on that later input. These checks establish the isolated retention and cleanup behavior only. Recheck retirement of posted results on the joined version. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 10 source hashes and the aggregate against the combined source graph. Matched the five-file first task snapshot, ten final paths and all 12 command outcomes against their numeric index. The ten files match the incoming 12-19 graph. No commit was made.
