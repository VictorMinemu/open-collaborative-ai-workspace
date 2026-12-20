---
phase: 09-desktop-shell-and-adapter-hardening
plan: "27"
type: execute
status: complete
subsystem: work-zone
tags: [device-link, suspend, resume, queue, approvals, realtime]
requires:
  - phase: "08-15"
    provides: Signed device socket and exact connection identifier
  - phase: "08-17"
    provides: Current authority and revocation checks
  - phase: "09-05"
    provides: Durable checkout state
  - phase: "09-15"
    provides: Single-use checkout decisions and queue admission
provides:
  - An ordered, optional signed park exchange with one receipt per socket
  - A committed offline transition that preserves live work and rechecks queued authors
  - Regression tests for short wake, ordinary grace and lost receipts
affects: ["09-20", "09-28", "09-37", "DESK-05"]
tech-stack:
  added: []
  patterns: [one-use signed offer, tenant transaction, session row lock, receipt after commit]
key-files:
  created:
    - apps/api/src/modules/device/power.int.test.ts
    - apps/api/src/modules/work-session/power-resume.int.test.ts
  modified:
    - packages/contracts/src/device-link.ts
    - packages/protocol/src/index.ts
    - apps/api/src/modules/device/link.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/local-runtime/src/device-link.ts
    - apps/local-runtime/src/device-link.test.ts
key-decisions:
  - Issue a park request id only for a signed connection offering version 1.
  - Commit device and session state together, then check the same connection again under lock before replying.
  - Keep unknown inventory distinct from confirmed loss and respect an existing unacknowledged start.
requirements: ["DESK-05"]
requirements-completed: []
coverage:
  - id: D1
    description: A signed peer parks only its own current sessions in frame order.
    requirement: DESK-05
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/power.int.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/device-link.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Reconciliation preserves approvals, ordering, usage and genuine runtime loss.
    requirement: DESK-05
    verification:
      - kind: integration
        ref: apps/api/src/modules/work-session/power-resume.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 13083
  tasks: 2
  commits: 0
duration: "24 min"
completed: "2026-12-15"
---

# Phase 09 Plan 27. Park a signed link and restore queued work

**A signed runtime can report sleep immediately. The owner sees `host_offline` before the receipt, and the API keeps the original prompt order, decisions and usage records through a fresh connection.**

## Task 1. Report a short suspend

A signed hello offering `park: 1` receives `welcome.park` with version 1 and one server-issued UUID. Strict `park` and `park.ack` frames use that UUID. The shared package exports both validators, the version and a 3,000 ms client wait bound. Unbound peers and peers that omit the capability retain ordinary disconnect handling. Ordered shutdown still uses `drain` independently.

The device handler processes earlier events first. It consumes the offer and fences other writers before waiting for locks. One tenant transaction checks the current key, connection, owner and permission, changes device status and applies the existing session and private-folder offline rules. It checks current authority again after waiting. The committed connection id then authorizes a final short transaction that clears the id and writes the receipt on that socket only. A missing receipt can be recovered through a fresh signed resume. The generic runtime writer cannot queue or send the marker.

Two real API instances used an isolated PostgreSQL database and Redis. The tests held an earlier session event and then the offline transition, checked visibility from another connection, woke inside grace, rejected stale and cross-tenant ids and confirmed that duplicate notices produced one receipt. A socket disconnected after commit demonstrates lost-receipt recovery.

## Task 2. Resume queued and waiting sessions

A wake with an unknown inventory preserves existing work and leaves an unconfirmed start in `provisioning`. An explicit missing session still requeues unstarted work at its original position, fails an actually lost running turn, expires its pending approval and schedules one restart. A live session with a pending approval waits. With no decisions left, the locked session continues a live turn or returns to the normal queue arbiter for a fresh author and policy check.

Tests drove the link's 15-second heartbeat and idle checks through the 60-second boundary, then invoked its scheduled grace callback. A delayed callback from a different server could not park the replacement. Matching inventory restored separate running, waiting and idle sessions. Replayed event and usage receipts produced one completion and one settled usage record. A removed author could not displace the next eligible prompt. Revocation remained terminal and the private service regressions retained their original outcomes.

## Verification

Graph `0916` had 6,921 inputs at SHA-256 `d8bd5216e27e457a59a4769e4fbd3adb82d08ad58b1ab0243e6ea506776052db`. The private mirror used Node 24.22.1 and pnpm 12.8.1 with its frozen offline install. Synthetic identities and loopback listeners were confined to the tests. Each Vitest run used one worker. Times below exclude the wait for the database slot.

| Selection | Outcome | Time |
| --- | --- | --- |
| Runtime writer regression | 1 failed, 31 passed | 15.57 s |
| Runtime writer guard | 32 passed | 15.37 s |
| Ordered park tracer before implementation | 5 failed, 20 passed | 77.78 s |
| Tracer before consuming the two startup receipts | 1 failed, 24 passed | 71.18 s |
| Corrected tracer | 25 passed in 3 files | 72.08 s |
| Mandatory repeat before Task 2 | 25 passed in 3 files | 82.84 s |
| Desktop, CLI, doctor, protocol and runtime unit checks | 834 passed in 47 files | 113.89 s |
| Queue and approval regressions before fixes | 3 failed, 34 passed | 78.07 s |
| Queue, approval, private folder, usage and Work Zone checks | 37 passed in 5 files | 90.97 s |
| Extended signed, legacy, authorization, checkout and replay group | 165 passed in 17 files | 263.06 s |
| Five workspace typechecks | Passed in three runs | 130 s, 55 s and 76 s including the typecheck slot wait |

The direct protocol probe first observed `undefined` for the park offer. It subsequently checked the shared export values, parsers, both directions and rejection of extra identifiers. Biome checked all nine changed paths. Offline Semgrep 1.178.0 scanned those same paths with the repository rules, zero findings and zero errors. No required tests were skipped. The selections overlap, so their counts are reported separately.

The coordinator's resource wrappers serialized integration and typecheck runs around these repository commands.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/device-link.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/power.int.test.ts apps/api/src/modules/device/resume.int.test.ts apps/api/src/modules/device/drain.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts packages/protocol/src packages/contracts/src/device-link-skills.test.ts packages/contracts/src/work-session.test.ts apps/local-runtime/src/device-link.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/power.int.test.ts apps/api/src/modules/work-session/power-resume.int.test.ts apps/api/src/modules/work-session/folder-reconnect.int.test.ts apps/api/src/modules/work-session/usage-receipts.int.test.ts apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts apps/api/src/modules/device/power.int.test.ts apps/api/src/modules/work-session/power-resume.int.test.ts apps/api/src/modules/device/resume.int.test.ts apps/api/src/modules/device/command-replay.int.test.ts apps/api/src/modules/work-session/event-provenance.int.test.ts apps/api/src/modules/device/socket-proof.int.test.ts apps/api/src/modules/device/checkout-negotiation.int.test.ts apps/api/src/modules/work-session/folder-edges.int.test.ts
pnpm --workspace-concurrency 1 --filter @ocw/api --filter @ocw/contracts --filter @ocw/protocol --filter @ocw/local-runtime --filter @ocw/desktop run typecheck
pnpm exec biome check packages/contracts/src/device-link.ts packages/protocol/src/index.ts apps/api/src/modules/device/link.ts apps/api/src/modules/device/hub.ts apps/api/src/modules/device/power.int.test.ts apps/api/src/modules/work-session/service.ts apps/api/src/modules/work-session/power-resume.int.test.ts apps/local-runtime/src/device-link.ts apps/local-runtime/src/device-link.test.ts
```

## Source identity

| Input set | SHA-256 |
| --- | --- |
| Seven pre-existing source inputs | `7f656dbf22459bf1ee8b7285339483e75a60baef6cf335e4c095b434e9ad4ded` |
| Eight files at the successful tracer repeat | `97971e0d70a227a97f4fb7e7f482d30d8a82e6eb19cb8ed444ac5e98f3b28c2d` |
| Seven final plan files | `a670ccfc7a6faf33bf7bce2738ae21d944d2c026614a620d919e86cb308025d0` |
| Two approved runtime guard paths | `2e0a3fbd18f345d0ef86e51164c59a1a170dc16ed12c8579071dc25bf8ad44f4` |
| All nine final source paths | `48af957f003beac03dd3f118ce33f46e0b19ad3a165398ed035379628225e62f` |

Each digest uses sorted repository-relative paths followed by NUL, raw file bytes and NUL. The summary is excluded. The estimate uses 52,332 unified-diff characters divided by four.

## Deviations and corrections

- **Rule 2.** The shared offline transition in `service.ts` was necessary in Task 1 to avoid exposing a partially parked device. Ordinary disconnects retain their grace and current-connection checks.
- **Rule 2.** The coordinator approved `apps/local-runtime/src/device-link.ts` and `apps/local-runtime/src/device-link.test.ts`. The original writer retained two frames when exactly one ordinary frame should remain. Only the existing guard and its focused test changed in those two files.
- **Rule 1.** The tracer initially read the first startup receipt when it expected the third event. It now checks both startup sequences explicitly before the held event.
- **Rule 1.** Omitted inventory incorrectly dispatched a prompt while its start was outstanding. The final standalone approval expiry also left an eligible prompt queued indefinitely. Both regressions now pass using the original arbiter.
- **Rule 3.** A sixth signed pairing reached the per-member decision limit in the lost-receipt test. That case now uses an independent synthetic developer with the same production rate limit.

## Remaining gates

DESK-05 stays open. The authenticated supervisor, desktop power notifications, live adapter, process identity, checkout continuity and physical sleep checks belong to the subsequent integrated desktop work, including 09-28 and 09-37. An abrupt loss without a delivered notice still depends on idle detection and disconnect grace. No installed services, real desktop sleep, external accounts, external CI or browser sessions were used here.

Both tasks ran in an isolated source mirror. The coordinator owns the 09-20 merge, central planning updates, full combined `pnpm verify` and any later commits. No Git operations or commits were performed for this plan.

## Self-Check: PASSED

All nine source paths and this summary were checked against the manifest. The final source digest and completed local checks are recorded above. No production stubs or unapproved new dependencies were added.
