---
phase: 10-worksession-core
plan: "26"
status: complete
subsystem: work-zone
tags: [compatibility, upgrade, access, postgres, work-session]
requires:
  - phase: 10-24
    provides: Authorized history and recovery reads
  - phase: 10-25
    provides: Archive policy and the last upgrade in this sequence
provides:
  - Legacy reader and versioned writer regression coverage
  - A populated two-tenant upgrade and a recovery procedure
  - An exact session route inventory and a corrected audience eligibility check
affects: [10-27, 11-01]
tech-stack:
  added: []
  patterns: [rollback-only preview, signed fixture controls, populated migration replay]
key-files:
  created:
    - apps/api/src/modules/work-session/work-session-coverage.int.test.ts
    - docs/operations/work-session-upgrade.md
    - packages/db/src/work-session-upgrade.int.test.ts
  modified:
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/work-memory/work-memory.int.test.ts
    - apps/api/src/modules/work-session/permission-templates.int.test.ts
    - apps/api/src/modules/work-session/visibility.int.test.ts
    - apps/api/src/modules/work-session/visibility.ts
    - apps/api/src/schema-guard.int.test.ts
    - apps/api/src/testing-workzone.int.test.ts
    - apps/api/src/upgrade.int.test.ts
requirements: [WZ-01, WZ-03, WZ-04, WZ-05, WZ-06, WZ-08, WZ-10, WZ-14, WZ-15]
requirements-completed: []
duration: 43min
completed: 2026-12-16
actuals:
  tasks: 3
  commits: 0
---

# Phase 10 Plan 26 · Compatible reads, upgrade and session access

A signed host acknowledged a launch. The older reader retrieved the session. A raw unversioned write returned 409 without changing the command or prompt queues. Authenticated replay kept the original operation. Stale changes, retries and removal were checked against the same session.

## Caller and migration checks

A local TypeScript survey screened 1,391 test and fixture files. The 183 parsed candidates included 96 literal starts, 154 sends, five steering calls, five edits and three removals. The 173 indirect candidates include other operations. The survey scoped the manual review. The signed tests establish behavior. The existing client preserves explicit, partial and raw negative requests. It reuses invocation identity on a retry and captures the expected revision at edit time. An initial filter selected zero tests. The added positive case ran with all nine fixture tests.

The populated upgrade runs twice. Two organizations retain their earlier state, history, policy and known facts. A parked session needs a matching inventory before it can resume. The initial checks exposed empty status cohorts, missing folder lease coverage and an incorrect catalog lookup for a quoted index column. The final lookup uses the column number and preserves expression handling. The twelve recorded migration and snapshot digests are unchanged. The [operator procedure](../../../docs/operations/work-session-upgrade.md) describes the compatibility limits, checks and recovery steps. A physical restore was outside this run.

## Current access

The exact route test covers 41 user, six cell and two device entry points. The comment tracer checks a successful post, replay, one persisted comment and one notice, then removal of write access while read access remains. Both a retry and a new post must be refused. An unrelated local person and a foreign tenant receive the missing-resource response. Denial records remain private to the requester. The test uses the current session resolver for comment access. It distinguishes a rejected query from the independent header checks.

A subsequent browser journey exposed HTTP 500 when an authorized administrator selected people on another member's session. The temporary eligibility draft used the original owner's identity. The draft now runs as the current editor in the existing rollback-only savepoint. Project eligibility is still decided by the database. Creating that draft cannot qualify an editor as a candidate. The real owner, membership rules, audit and schema stay intact. Two failing controls were reproduced before the fix. Team, administrator, foreign member and personal device cases cover the change.

## Local verification on 16 December 2026

The three one-worker integration commands in [the plan](10-26-PLAN.md) passed with no skipped assertions.

| Selection | Result | Vitest time |
| --- | ---: | ---: |
| Legacy and signed callers, six files | 118/118 | 165.75 s |
| Populated upgrade, upgrade and schema guard | 62/62 | 92.03 s |
| Authorization, session coverage, templates and denials | 39/39 | 112.19 s |

Additional selections overlap. The nine explicit caller suites passed 101 cases. The unit selection passed 838 and the live client passed 22. The archive regression now verifies that archiving a completed session produces no duplicate summary. All 132 cases in that group passed on repeat. API and database types and scoped Biome passed.

Before the audience correction, a temporary in-process observer recorded only route templates, modes and counts. Eight groups passed 560 cases across 36 files. All 49 routes had a positive observation, all 2,350 successful responses carried a decision, and 423 responses were 403 or 404. Implicit HEAD routes were excluded. The observer is outside the product. The post-fix run passed 14 visibility checks, 31 audience and access checks, 78 signed compatibility checks and 267 daemon checks. The same downstream candidate passed desktop, phone and setup twice in 94.046 and 81.070 seconds, with 1,283 and 1,287 assertions. These two runs include the 11-01 candidate.

The 16 reviewed inputs have content digest `7204ab39a121f369e160007d80b3b978fdb56c94a49d60435b6ecf77787992dd`. The upgrade record is `a28368fe61f36bc74704839210be9545f0b8a514b71eb26eb3a173e9aedb576d`. The route record is `79cdc5cb60426091a15c26b71646e8d6da24e5ae9c77f1c885d20d8437276743`. Plan 10-27 owns the full local verification and the combined continuity journey. No commit or remote run was made.
