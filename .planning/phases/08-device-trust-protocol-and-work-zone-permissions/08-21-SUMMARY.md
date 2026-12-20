---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "21"
subsystem: api
tags: [devices, work-zone, folders, files, browser, postgres, redis]
requires:
  - phase: "08-19"
    provides: Verified device identity for the lifetime of an HTTP request
  - phase: "08-20"
    provides: Device decisions bound to the current connection
provides:
  - Device checks inside independent file, browser and local folder transactions
  - Stream cancellation and stale publication checks around object storage
affects: [08-22, 09-16, 09-27]
tech-stack:
  added: []
  patterns: [short transactions, per-chunk validation, explicit module wiring]
key-files:
  created:
    - apps/api/src/modules/device/http-authority.ts
  modified:
    - apps/api/src/app.ts
    - apps/api/src/modules/device/device-transports.int.test.ts
    - apps/api/src/modules/device/handler-authority.int.test.ts
    - apps/api/src/modules/device/index.ts
    - apps/api/src/modules/device/routes.ts
    - apps/api/src/modules/local-folders/apply-api.ts
    - apps/api/src/modules/local-folders/command-grant.ts
    - apps/api/src/modules/local-folders/device-routes.ts
    - apps/api/src/modules/local-folders/directed.ts
    - apps/api/src/modules/local-folders/folder-fixture.ts
    - apps/api/src/modules/local-folders/folder-stop.int.test.ts
    - apps/api/src/modules/local-folders/review-routes.ts
    - apps/api/src/modules/local-folders/routes.ts
    - apps/api/src/modules/local-folders/stop.ts
    - apps/api/src/modules/local-folders/testing.ts
    - apps/api/src/modules/local-folders/transfer-routes.ts
    - apps/api/src/modules/work-browser/signin-routes.ts
    - apps/api/src/modules/work-session/file-transfer-routes.ts
    - apps/api/src/testing-device.ts
    - e2e/support/work-zone-device.test.ts
    - e2e/support/work-zone-device.ts
key-decisions:
  - "Take the final decision in the same transaction as each independent write. Keep slow storage operations outside the transaction."
  - "Check a download before disclosure and while the stream is active. A later connection never receives an earlier operation."
  - "Supply the work session reader at application construction to avoid a circular runtime import."
requirements-completed: []
actuals:
  tokens: 24337
  tasks: 3
  commits: 0
duration: 124min
completed: "2026-12-15"
status: complete
---

# Phase 08 Plan 21: Device operations across asynchronous work

File transfers, saved browser sign-ins and folder operations check the device again when each effect occurs. A change during storage I/O prevents publication or stops the next chunk. The original user's review, lease, action and ownership decisions remain in force.

## Implementation

1. Added a common device transaction helper and stream guard. A request carries its original verified generation. The transfer and browser services recheck it inside their own transactions. Sign-in usage is published after commit.
2. Checked the same generation at folder reservation, dispatch, result and storage handoff. The two-replica tests hold storage work and confirm that a subsequent valid connection can proceed independently.
3. Covered command grants, review data, both apply transactions and renewal. The folder Stop test now distinguishes a real disconnect from an old offline event observed while the device is connected.

## Verification on 15 December

The source digest for 22 paths is `302501592f56fde9a4db4b01842b56d902a56b2f1c27909085c95880291dca7b`. The combined digest is
`f6c68f0ae8638a6705d98c4c6a483a4089ee368a612f43dedf30231855a8d355`.
The combined device barrel preserves the relay export from 08-27.

| Selection | Passed | Time |
| --- | ---: | ---: |
| Files, sign-in, proxy and handler authority | 108/108 | 315.04 s |
| Folder claims, object handoff, reservation and directed work | 31/31 | 128.50 s |
| Device transports, folder Stop and skill bundle routes | 45/45 | 207.45 s |
| Startup, paired device listing, compatibility and work session access | 38/38 | 54.55 s |
| Identity, permissions, work zone and ordered drain | 91/91 | 113.28 s |
| Pairing, local configuration, project paths and protocol units | 144/144 | 17.00 s |
| Device settings | 18/18 | 1.80 s |
| Work Zone repository fixture | 7/7 | 3.44 s |

These selections overlap. The listed checks have no skips. Earlier targeted runs filtered unrelated cases. PostgreSQL and Redis ran locally with one worker per selection. The API and E2E type checks passed. Biome checked 22 files and reported only informational diagnostics. Pinned Semgrep scanned all 22 files with zero findings or errors.

## TDD Gate Compliance

The first focused selection recorded six failures. A separate folder handoff case failed before the fix. The next two focused selections each recorded three new failures. A real disconnect initially exposed a missing fixture payer. The corrected fixture passed the full Stop selection. A standalone preview import reproduced a class initialization error before the module wiring change. A repository fixture with inherited Git settings failed one of seven checks before isolation and passed all seven afterwards.

No commits were made in the disposable source copy. The exact combined tree requires `pnpm verify` before a commit and project sign-off.

## Deviations from Plan

- **Rule 1.** A device barrel imported the work session barrel before its command error type was initialized. The application now supplies the existing reader directly. No new decisions or data have been added to the device list.
- **Rule 2.** The scratch repository creator now passes a minimal environment to Git. A disposable regression verifies that inherited repository and index settings cannot redirect fixture writes.
- **Rule 3.** Adopted the shared pairing helper, gave each live folder test its own accounting fixture, and exercised the existing connection grace period through a real disconnect.

## Remaining work

The later coordinated run owns packaged client coverage and the final repository gate. No production device, deployment migration, remote provider or external CI was used.

## Self-Check: PASSED

All 22 paths, their source digest, the combined reader wiring, the focused exit codes and the retained relay export were checked locally.
