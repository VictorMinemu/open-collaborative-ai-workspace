---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "06"
subsystem: authorization
tags: [work-zone, session-templates, permissions, file-access]
requires:
  - phase: "08-04"
    provides: Work Zone session protocol baseline
provides:
  - Fifteen Work Zone permission decisions under four optional participant templates
  - Exact named grants, live per-file download facts and deterministic prerequisite removal
  - A sixty-cell policy matrix and ADR-0079
affects: ["08-10", "10-07", "10-09", "12-19"]
actuals:
  tokens: 11368
  tasks: 2
  commits: 0
tech-stack:
  added: []
  patterns: [server-provided session facts, explicit named grants, prerequisite closure]
key-files:
  created:
    - apps/api/src/modules/organization/permissions/work-zone-templates.test.ts
    - docs/adr/0079-work-zone-permission-templates.md
  modified:
    - packages/contracts/src/permissions.ts
    - packages/contracts/src/permissions.test.ts
    - apps/api/src/modules/organization/permissions/resolve.ts
    - apps/api/src/modules/organization/permissions/policy.ts
    - packages/contracts/src/module-access.test.ts
    - apps/api/src/modules/organization/permissions/resolve.test.ts
key-decisions:
  - "An assignment only narrows the existing resolver result for the selected participant."
  - "All twelve new actions require exact named rules. A file download also requires the matching grant and fresh source access for each principal."
  - "Resolve dependencies after denials and the human intersection, removing unmet permissions until the set stops changing."
requirements: ["DEV-06"]
requirements-completed: []
coverage:
  - id: D1
    description: Viewer prevents session changes even for a privileged member while existing audience relations remain intact
    requirement: DEV-06
    verification:
      - kind: unit
        ref: apps/api/src/modules/organization/permissions/work-zone-templates.test.ts
        status: pass
      - kind: unit
        ref: apps/api/src/modules/organization/permissions/resolve.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Every template and action pair has an explicit expected decision under live synthetic facts and an overriding denial
    requirement: DEV-06
    verification:
      - kind: unit
        ref: apps/api/src/modules/organization/permissions/work-zone-templates.test.ts
        status: pass
      - kind: unit
        ref: packages/contracts/src/module-access.test.ts
        status: pass
    human_judgment: false
duration: 10min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 06: Work Zone permission templates

**Owner, Collaborator, Reviewer and Viewer limit the actions a participant may perform on a session. A collaborator can queue work and download a separately granted file while the owner retains management authority.**

## Source and scope

The coordinator supplied the integrated 08-01 through 08-04 baseline `3773953789b265ab5ca09ad2a6051c88882d5f300700079de6edcbb60eefb4e2`. SHA-256 over the eight listed paths is `e62b4291ec738b0920a56f82d3782c6ea3255864bcdbfa42dff1c68cb6da38fc`. Each sorted repository-relative name is followed by NUL, the file bytes and NUL. The unified diff contains 45,470 characters, divided by four and rounded up for the estimate comparison.

Both tasks ran in an isolated non-Git snapshot from 00:07 to 00:17 UTC on 2026-12-15. There were no task commits. The coordinator owns source import, shared planning files, combined checks and commits.

## Accomplishments

- The contract maps all fifteen PRD actions to the existing Work Zone surface. It preserves the first 102 permissions and appends twelve. The new actions have no role defaults. Wildcard denies still cover them. The standard role and developer-only device pairing boundary are unchanged.
- The existing resolver applies a server-supplied template only to a work session. The [decision table](../../../docs/adr/0079-work-zone-permission-templates.md) records ceilings, file conditions, existing management restrictions and prerequisites. Full control cannot restore a denied action or enable a device bypass.
- Tests cover Alex and the owner on one file, separately denied VIEW and FILES_VIEW, a missing exact grant, lost membership, revoked share, stale rule, wrong resource, tool and device gates, denied parent actions, order independence and the agent acting for a person. Each principal must independently qualify. Approval remains human-only.

## Verification

All selections used `pnpm exec vitest run --project unit --maxWorkers 1`. Times are Vitest execution durations.

| Selection | Result | Duration |
| --- | --- | --- |
| Viewer and catalog before implementation, including the resolver suite | 4 failed, 230 passed | 1.54 s |
| Viewer tracer after implementation and its repeat | 234 of 234 passed twice | 1.58 s and 1.70 s |
| Initial collaborator and matrix cases | 19 failed, 248 passed | 1.70 s |
| Extended policy cases before the fix | 23 failed, 251 passed | 1.50 s |
| Matrix, resolver and module catalog after implementation | 274 of 274 passed | 1.29 s |
| Independent agent grant regression before and after correction | 1 failed, 70 passed, then 71 passed | 1.09 s and 1.02 s |
| Final matrix, resolver and module catalog | 274 of 274 passed | 1.55 s |
| Contract, authorization guard and matrix | 119 of 119 passed | 2.12 s |
| Control R permission contract and resolver | 232 of 232 passed | 1.29 s |
| Combined selection across all five test files | 322 of 322 passed, zero skipped | 2.36 s |

The five files were the four test paths listed above and `apps/api/src/modules/organization/permissions/guard.test.ts`. Biome checked all seven TypeScript paths. The strict focused TypeScript check passed across all five suites and their source dependencies. The full contracts workspace type check passed.

## Deviations from Plan

- [Rule 3] The coordinator authorized `resolve.test.ts` as an additional path. Its exhaustive organization-role table now asserts twelve additional denials for each role. Its session-audience test exercises every precondition, including actions absent from the role.
- [Rule 1] A regression test caught a download that appeared only in the combined evaluation. The resolver now checks each actor's exact grant independently and matches both targets when intersecting the results. Acting for a person cannot add permissions to either independent set.

## Remaining verification

DEV-06 remains open for the live tenant and permission service checks in 08-10. This plan uses pure decisions over synthetic facts. It does not add assignment storage, file issuance, URL redemption or route inputs. Phase 10 owns live assignment and file access integration. The coordinator must run `pnpm verify` on the exact combined tree before any commit.

## Self-Check: PASSED

All eight listed files and the summary exist. The SHA-256 digest and final test counts match the local verification results. No commits were created in this snapshot.
