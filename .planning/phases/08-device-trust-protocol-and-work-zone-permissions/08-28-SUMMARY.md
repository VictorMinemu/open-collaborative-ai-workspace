---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "28"
subsystem: api
tags: [devices, signed-transport, work-zone, recovery]
requires:
  - phase: 08-26
    provides: Signed-only device admission and post-retirement verification
provides:
  - Current signed-only inventory and reconnect regression coverage
affects: ["08-22", "08-26", "08-27"]
key-files:
  modified:
    - apps/api/src/modules/device/device-transports.int.test.ts
    - apps/api/src/modules/device/cutover.int.test.ts
    - apps/api/src/modules/ocw-mcp/testing-device-handoff.ts
    - scripts/device-cutover-check.mjs
    - scripts/device-cutover-check.test.mjs
requirements-completed: []
actuals:
  tasks: 2
  commits: 0
completed: "2026-12-17"
status: complete
---

# Phase 08 Plan 28 · Signed device recovery

The local post-retirement check passed **316 tests in 16 files** with no skips or retries. It ran from 22:54:51 to 23:03:07 UTC on 17 December 2026 using Node 24.22.1 and isolated OrbStack services. The command measured the same candidate before and after the run.

- Candidate SHA-256 from the device checker `ffe51800de1a8cf490731b84d61cf435ca1997df7c721fc493996489ace7629b`.
- Independent manifest SHA-256 over the 7,246 inputs `ce028803130446700cead04c10d474ec81ade71b9168ee1bb62bafd7cbbfe258`.

## Recovery and scope

The first five-file run passed 131 of 133 cases in 224.43 seconds. The two fresh transfer controls tried to use a parked session after rotation or replacement. Both now check that it is offline, reconnect the same device with a signed hello, wait for the original session to become idle and require both transfer responses to be 200. All four stale operations must still return 401. Revocation has no replacement branch. The transport suite passed all 26 cases.

The independent inventory test rejected the former count of 297. The checker keeps the historical rehearsal at 279 and checks the current 316 titles by file and SHA-256. Substituting a different title at the same count must fail. The five Node checks passed.

The first complete attempt failed. A diagnostic run reproduced 298 passes and 18 failures in 567.01 seconds. The cutover fixture now checks the expected park and recovery timestamps while comparing the remaining session data, history, queue and permissions. The MCP handoff fixture holds the first cleanup attempt, drains the registered reconciliation job after the replacement connects and checks the same stored grant generation and refusal of the old callback. These two additional fixtures accounted for the remaining failures. Their three suites passed 54 of 54 in 114.92 seconds before the full rerun.

## Local reproduction

```sh
pnpm exec vitest run --project integration --maxWorkers 1 --retry=0 apps/api/src/modules/device/device-transports.int.test.ts
node --test scripts/device-cutover-check.test.mjs
node scripts/device-cutover-check.mjs --post-retirement
```

This result covers the specified inventory on the measured inputs. It does not qualify a Linux installation, replace the historical rehearsal or certify later source changes. Keep native observations and the local combined verification separate. The [original verification](08-VERIFICATION.md) describes the earlier candidate.
