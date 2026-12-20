---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "09"
subsystem: device
tags: [rfc8628, signed-enrollment, ed25519, redis, postgresql, authorization]
requires:
  - phase: "08-05"
    provides: Transactional device identity binding, active membership and generation checks
  - phase: "08-08"
    provides: Purpose-bound challenges and verified signature receipts
provides:
  - Versioned form authorization and authenticated review of the exact machine, key and target
  - One-use enrollment grant and a separate read-only recovery proof across API replicas
  - Disposable two-instance test harness with a PostgreSQL lock barrier
affects: ["08-13", "08-14", "08-16", "08-17", "08-19", "08-20", "08-21", "08-22", "08-27"]
tech-stack:
  added: []
  patterns: [isolated form parser, conditional Redis transitions, tenant transaction, single-use proof]
key-files:
  created:
    - apps/api/src/modules/device/device-grant.ts
    - apps/api/src/modules/device/device-grant.int.test.ts
    - apps/api/src/testing-device-replicas.ts
  modified:
    - packages/contracts/src/device-pairing.ts
    - apps/api/src/modules/device/pairing.ts
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/device/enroll.ts
    - apps/api/src/modules/device/device-identity.ts
key-decisions:
  - "Keep discovery and approval separate. Review pins the server-derived owner, tenant, client, machine, key and live target. Approval must echo that exact review."
  - "Allocate a prospective device ID on the server at grant issuance for a new device. Save it with the protected key before completion."
  - "Issue recovery challenges over caller-supplied public context without looking up the target. Require a fresh proof before resolving the committed tenant and current identity."
requirements: ["DEV-02"]
requirements-completed: []
coverage:
  - id: D1
    description: Authenticated decision with machine and target review, CSRF, two tenants and live permission checks
    requirement: DEV-02
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/device-grant.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/authz.int.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: One tenant activation, competing generations, preserved references and read-only same-key recovery
    requirement: DEV-02
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/device-identity.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/device/device-grant.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 24045
  tasks: 3
  commits: 0
duration: 24min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 09: Device authorization and signed activation

**A signed-in owner can approve one reviewed machine. That machine proves possession of its key to activate the approved identity or recover an interrupted reply without changing the device again.**

## Source and execution

The private non-Git snapshot began from the coordinator's integrated 08-01 through 08-04 baseline `3773953789b265ab5ca09ad2a6051c88882d5f300700079de6edcbb60eefb4e2`. Dependencies 08-05 and 08-08 were frozen before this plan. The eight source and test paths above have SHA-256 `1a30139360ee9401522f8b9c514eb6aa30bdbed2302b8f945d1a4627ba474999` over each sorted relative name, NUL, file bytes and NUL. The unified diff spans 96,177 characters. Execution ran from 00:18 to 00:43 UTC on 2026-12-15. The coordinator owns shared planning metadata, source import, joined verification and commits.

## Accomplishments

- The two public start and token routes accept bounded forms in their own parser scope. A separate versioned Redis namespace, shared start cap, ten-minute lifetime, conditional decisions and rollback keep compatibility isolated. Signed-in review and approval each check the owner, organization, permission and target. A lost-key replacement pins the old and candidate fingerprints and current and next generations.
- The first poll interval is five seconds. Each early request permanently adds five seconds for that request. The approved poll issues a short-lived enrollment-only grant and a purpose-specific challenge after observing the committed tenant approval. Completion burns the grant, rechecks the stored approval and verifies the approved key before the existing tenant transaction. A signed response contains identifiers only.
- A requester saves the prospective or existing device ID, approved public context and pending protected key before completion. Recovery issues a fresh challenge without consulting the device. The matching key can read only a committed, current, permitted binding. A missing credential, revoked target, competing replacement, replay or interrupted transaction supplies no new authority.
- Two independent API instances share disposable PostgreSQL and Redis. A held row lock and a database wait graph force both contenders into the race. Tests check one binding audit, one generation change and preservation of project, session and grant rows. Both listeners and database locks are released in cleanup paths.

## Verification

Tests used synthetic data, one worker per selection and local admission locks. Durations are Vitest runner times. Overlapping runs are shown separately. Final selections had zero skipped cases.

| Selection | Result | Duration |
| --- | --- | --- |
| First form and authorization tests | 5 failed, 14 passed. The existing server rejected form bodies. | 18.55 s |
| Form tracer and required repeat | 19 of 19 passed twice | 21.09 s and 17.71 s |
| Token and completion before implementation | 10 failed, 35 passed. Early polls and the new route were missing. | 32.80 s |
| Token, legacy pairing and route inventory | 45 of 45 passed | 39.04 s |
| Replica and recovery tests before implementation | 6 failed, 24 passed. Recovery requests had no endpoint. | 27.60 s |
| Grant and identity suites | 30 of 30 passed | 32.69 s |
| K with pairing and proof regression suites | 75 of 75 passed | 7.22 s |
| Final K, proof and protocol selection across seven files | 163 of 163 passed | 21.90 s |
| Final grant, identity, pairing, route inventory, Device Link authentication and drain across six files | 72 of 72 passed | 70.08 s |

The final API and contracts TypeScript checks passed. Biome checked all eight paths cleanly. An initial supplemental offline Semgrep 1.157.0 scan and a second offline scan with the pinned 1.178.0 each covered all eight files with zero findings and zero errors.

## Deviations from Plan

- [Rule 2] An independently generated prospective device ID lets a new device preserve the original recovery context without learning anything from a public lookup. The ID comes from server state during the single insert. This used the existing plan-listed identity file during activation and added the matching recovery contracts and public route inventory within the approved eight paths.
- [Rule 1] The malformed-form test needed an explicit input array type. An interim API check also saw signature mismatches in the parallel permission-template work. The final API check passed after those edits settled.

## Remaining verification

DEV-02 remains open for later supported client and credential work. The integration harness exercises isolated loopback with synthetic keys. Live HTTPS deployment, protected native key storage, CLI and Settings interaction, desktop pairing, live dismissal and retirement of the compatibility routes are outside this check. The coordinator owns broader transport sampling and must run `pnpm verify` on the exact combined tree before any commit. No live service, external CI or end-to-end browser run was used.

## Self-Check: PASSED

All eight listed paths and this summary exist. The verified source digest, pinned scan report and final totals agree with the local results. No commits were made in this snapshot.
