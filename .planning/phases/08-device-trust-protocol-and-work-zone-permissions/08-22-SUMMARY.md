---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "22"
subsystem: api
tags: [devices, work-zone, migration, postgres, redis, node]
requires:
  - phase: "08-21"
    provides: Per-operation checks for asynchronous device work
  - phase: "08-27"
    provides: Per-connection ownership for device callbacks
provides:
  - Rehearsal of a device upgrade on disposable tenant data
  - Reproducible local preflight and post-retirement checks tied to the exact source
  - Signed-only device admission with explicit recovery guidance
affects: [08-23, 08-24, 09-22, 09-26]
tech-stack:
  added: []
  patterns: [disposable tenant upgrade, source digest, serial integration, signed device identity]
key-files:
  created:
    - apps/api/src/modules/device/cutover.int.test.ts
    - apps/api/src/testing-device-references.ts
    - scripts/device-cutover-check.mjs
    - scripts/device-cutover-check.test.mjs
  modified:
    - apps/api/src/testing-device.ts
    - apps/api/src/workzone.int.test.ts
    - .env.example
    - apps/api/src/checkout-trace.int.test.ts
    - apps/api/src/config/env.ts
    - apps/api/src/device-link-auth.int.test.ts
    - apps/api/src/modules/device/auth.ts
    - apps/api/src/modules/device/checkout-negotiation.int.test.ts
    - apps/api/src/modules/device/device-identity.int.test.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/link.ts
    - apps/api/src/modules/device/pairing.int.test.ts
    - apps/api/src/modules/device/protocol.int.test.ts
    - apps/api/src/modules/device/resume.int.test.ts
    - apps/api/src/modules/device/runtime-self-update.int.test.ts
    - apps/api/src/modules/device/signed-exchange.int.test.ts
    - apps/api/src/modules/device/socket-proof.int.test.ts
    - apps/api/src/modules/device/token.ts
    - apps/api/src/modules/identity/jwt.int.test.ts
    - apps/api/src/modules/ocw-mcp/ocw-mcp-device.int.test.ts
    - apps/api/src/modules/ocw-mcp/testing-device-handoff.ts
    - apps/api/src/modules/work-session/checkout-conflict.int.test.ts
    - apps/api/src/modules/work-session/file-transfer.int.test.ts
    - apps/api/src/testing-device-grant.ts
    - apps/api/src/testing.ts
    - apps/local-runtime/src/testing-signed-device.ts
    - e2e/support/headless-server.ts
    - e2e/support/work-zone-device.ts
    - scripts/ocw/setup.mjs
key-decisions:
  - "Require the rehearsal to finish and its digest to match before removing compatibility."
  - "The server requires the active device binding in every configuration. Existing identifiers and references survive an owner-approved upgrade."
  - "Use synthetic clients through the usual enrollment flow in regression fixtures and retain legacy protocol samples separately."
requirements-completed: []
actuals:
  tokens: 31028
  tasks: 3
  commits: 0
duration: 93min
completed: "2026-12-15"
status: complete
---

# Phase 08 Plan 22: Device upgrade and signed-only admission

The server accepts signed device identities after an upgrade, preserves the device and its references, and guides older clients back through enrollment. All upgrade exercises used disposable local databases.

## Implementation

1. Rehearsed the upgrade from an unbound record. Checked owner approval, a reconnect after server restart, lost-key recovery, retirement of the previous connection and the rollback path on a signed-capable build. Switched the polling-to-live positive to the current client flow.
2. Added a local Node check for the exact suite inventory, individual outcomes, assertions, teardown and source before and after each run. The command prints a digest and aggregate counts only. The two modes have separate expected scenarios.
3. Removed the transitional admission branches and setup option. Kept the earlier protocol samples and reran each supported transport on the final candidate with the former option absent or supplied in either state. Updated local CLI and end-to-end fixtures to follow the same flow.

## Evidence on 15 December

Base graph `graph-0821`. The 33 changed paths hash to `2d3353bdfb2804aa7e78a7fa3e2c943435770e9fa3b07afc0a3cdb02f90737d2`. Combining the two shared device modules produces `d2bef137eb353567d53b22409c7fe6087cabfc87b12fe87347d340d9cce020d4` for this transfer.

| Selection | Passed | Duration |
| --- | ---: | ---: |
| Restrictive pairing, link and upgrade repeat | 36/36 | 54.95 s |
| Rehearsal across 16 files | 279/279 | 459.15 s |
| Final link, upgrade, device transports, exchange and socket | 85/85 | 208.03 s |
| Post-retirement check across 16 files | 297/297 | 479.32 s |
| Final post-retirement repeat including updated fixtures | 297/297 | 402.66 s |
| Checkout continuation through the real client | 4/4 | 38.85 s |
| Related protocol, maintenance, checkout, transfer and identity files | 103/103 | 211.69 s |
| Identity, permissions, Work Zone and drain sample | 92/92 | 102.57 s |
| Headless and Work Zone helpers | 17/17 | 2.34 s |
| Unit and web checks | 145/145 and 18/18 | 16.82 s and 1.48 s |

Rehearsal digest `4d1317c8c651691fc22e6535a61c2e5282043d5f3555264fdee16c7b6be74c76` was checked immediately before the transition. Initial post-retirement digest `5655b5921075e13ac1faf308a46752a07eda8993d65c5fead9089b77acd3eeb5` was checked before adapting the two shared Work Zone tests. The final digest `b7f1ea77ef78ad9b4b47e34c8bcebeff8277210b0b7aa90f912729c22d6812f0` was recomputed from the full input after that repeat. All three complete receipts have zero skipped cases. The rows overlap and should be read independently. One focused investigation selected one of nine upgrade cases. The complete candidate exercises the full inventory. Five local runner tests passed, Biome checked 32 supported files and the API, local runtime and E2E typechecks passed.

## Deviations and regressions

- The initial restrictive checks exposed two branches still using the earlier compatibility path. A separate red check reproduced acceptance before the last branch was removed. The inventory test also caught outdated scenario names before the final check.
- The first broad rehearsal passed 278 of 279. A focused repeat reproduced a cleanup race in the workspace device fixture. Reordering cleanup cleared all 27 affected cases.
- The first post-change group passed 83 of 85. Fresh test owners keep device reviews within the existing limit. The adjacent protocol and transfer tests also needed current peer setup. Old queued binary frames now follow the same connection ownership check as text frames.
- The checkout trace needed the listener origin before the application started. It now covers an explicit choice before admission and a separate recovery choice after confirmed work, with the same command and no duplicated activity.

- The first extended Work Zone sample passed 90 of 92. Both failures expected an old device to connect directly. The corrected tests use a confirmed upgrade of the same device. They check the expiry and cache policy, an inactive owner, a second live tenant and the original session isolation expectations. The final sample passed all 92.

## Remaining work

08-23 owns the older enrollment entry points and database lookup. No persistent migration, real account, remote provider, deployment or external CI was used. Commits await the repository-wide verification of the exact combined source and an eligible branch. These checks alone do not approve a release.

## Self-Check: PASSED

Validated all 33 source paths against the pinned base, both shared file merges, the rehearsal, both retirement records and the final integration and unit totals. Confirmed the test-only fixture adjustments preserve the same checks. No commit was made on the feature checkout.
