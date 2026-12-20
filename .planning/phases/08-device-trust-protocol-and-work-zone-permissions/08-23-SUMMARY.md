---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "23"
subsystem: api
tags: [devices, access, local-runtime, contracts, postgres, redis]
requires:
  - phase: "08-22"
    provides: Signed-only device admission and disposable cutover rehearsal
provides:
  - Scoped enrollment grants for both pairing entry points
  - Single-use typed code with explicit owner and candidate confirmation
  - Idempotent retirement of the legacy database lookup
affects: [08-24, 08-25, 08-26, 09-37]
tech-stack:
  added: []
  patterns: [single-use enrollment, owner-reviewed key binding, migration rehearsal]
key-files:
  created: []
  modified:
    - apps/api/src/device-link-auth.int.test.ts
    - apps/api/src/modules/device/device-grant.ts
    - apps/api/src/modules/device/device-identity.int.test.ts
    - apps/api/src/modules/device/device-identity.ts
    - apps/api/src/modules/device/enroll.ts
    - apps/api/src/modules/device/pairing.int.test.ts
    - apps/api/src/modules/device/pairing.ts
    - apps/api/src/modules/device/power.int.test.ts
    - apps/api/src/modules/device/routes.ts
    - apps/api/src/testing-device-grant.ts
    - apps/api/src/testing-workzone.ts
    - apps/api/src/upgrade.int.test.ts
    - apps/api/src/workzone.int.test.ts
    - apps/local-runtime/src/cli.test.ts
    - apps/local-runtime/src/enroll.ts
    - apps/local-runtime/src/pair.ts
    - packages/contracts/src/device-pairing.test.ts
    - packages/contracts/src/device-pairing.ts
    - packages/contracts/src/device.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/device-identity.int.test.ts
    - packages/db/src/rls-isolation.int.test.ts
    - packages/db/src/tenant.ts
    - scripts/device-cutover-check.mjs
    - scripts/device-cutover-check.test.mjs
key-decisions:
  - "Both entry points return a scoped candidate grant. Device admission still requires the approved signing key."
  - "Use the database clock for code consumption. Refuse unsupported input before consuming the code."
  - "Retire the old lookup on clean installation and upgrade. Preserve old device rows and owner-confirmed recovery."
requirements-completed: []
actuals:
  tokens: 17782
  tasks: 3
  commits: 0
duration: 34min
completed: "2026-12-15"
status: complete
---

# Phase 08 Plan 23: Enrollment and database retirement

Both supported pairing paths require the owner to review the candidate. Only the approved candidate can complete enrollment. Older devices keep their identity for recovery.

## Changes

1. Changed the polling response and handler together. A form poll produces a one-use scoped grant, with explicit cache policy. Old request formats and incompatible pending entries cannot produce a durable device credential. The protocol checks retain denial, expiry, pacing, duplicate and competing poll outcomes, identity and tenant checks.
2. Routed the terminal's typed code through the signed candidate flow. The API consumes the code on its issuing account and organization, retains the owner review and verifies the candidate. The confirmation and enrollment audit agree on the entry point. A missing candidate returns upgrade guidance. Existing devices and lost keys use distinct explicit approvals.
3. Removed the obsolete public database helper and retired the SQL function on repeatable application of the install script. Verified the active enrollment lookup and tenant policies on both a clean database and a disposable upgrade from an earlier grant.

## Checks

- Polling tests first failed twice in the contracts and three times in the API. Each green tracer run passed 23 contract and 54 integration cases. The API runs took 35.7 and 35.1 seconds.
- Typed entry failed on the original contract, API and terminal. The first Work Zone run also revealed a missing cache directive on the review path. After correction, 42 pairing and Work Zone cases and 62 cutover, authorization and pairing cases passed. The latter took 38.7 seconds. The full related unit selection passed 119 in 67.2 seconds, including 59 command-line cases.
- Three regression assertions first failed on the previous lookup. The final identity, isolation, cutover and upgrade selection passed all 127 cases in 53.3 seconds. This includes two successive applications of the upgrade SQL. The identity, protocol and drain sample passed 92 in 99.8 seconds.
- The inventory control failed on the previous suite description. All five runner controls now pass. A first retirement inventory passed all 297 in 16 files. On the final source the same check passed all 297 in 417.03 seconds. Candidate SHA-256 `609a1f2ff7a726e9b09ed8e7a16a188203e144886943258e3f61a4d1b70dcc94`.
- Signed exchange, power, session transfer, skills and identity regression coverage passed 68 of 68. Both the unsigned refusal and the subsequent approved recovery use the same identifier.
- Contracts, database, API and local runtime typechecks passed. The scoped Biome run passed with two inherited style notices in the isolation test. The completed verification selections had no skipped cases.
- Input graph `1e05285a8d7869414c5522066a398ad885a19a0de6ccfc5461c4decb7a4adce4`. Final source delta SHA-256 `74ee05ebe2aa7ac43822a05896d13589b7b5bf0575acc9af9729839d274f633b`. The duration includes the serialized queue. Counts describe overlapping selections.

## Deviations from Plan

- [Rule 1] The typed terminal path previously checked the code syntax without sending the code. Connected it to the intended endpoint and preserved the candidate proof. Sharing the platform schema between the two strict contracts avoided a circular load.
- [Rule 3] Historical tests now construct an inert row inside a disposable tenant. The supplemental power run initially passed 58 of 59. Its old fixture still expected a connection before upgrading. It now checks the disconnected device first and retains the drain, refused park and live device checks on the approved same-ID connection. This added two review operations to the initial member and exhausted that fixture's allowance. The wider run passed 67 of 68. An independent upgrading member now owns the historical device, reviews it and checks its availability. The review limits are unchanged.
- [Rule 3] The first revised database run passed 126 of 127. A pool convenience call discarded the connection after the expected missing-function error. The test holds a client through the call and releases it in cleanup, preserving the original rollback and connection reuse controls.

## Remaining work

08-24 handles removal of obsolete daemon configuration. No persistent database, external service, real user or external CI was involved. Commit and release remain subject to combined verification and an eligible branch. DEV-02 remains open for the subsequent plans.

## Self-Check: PASSED

Checked all 25 source files against the base and verified the exact inventory, unit and integration counts. The graph contains the single-use code change, the database retirement and the matching client changes. No commit was made on the feature checkout.
