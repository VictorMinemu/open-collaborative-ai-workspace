---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "17"
subsystem: api
tags: [work-zone, devices, postgres, redis, websocket]
requires:
  - phase: "08-15"
    provides: Connection ownership, signed Device Link and generation checks
provides:
  - Single committed device revocation with cross-replica closure
  - Transactional ownership checks at writes, browser use and replies
affects: ["08-19", "08-20", "08-21"]
tech-stack:
  added: []
  patterns: [transactional authority checks, compare-and-set cleanup, replica reconciliation]
key-files:
  created:
    - apps/api/src/modules/device/handler-authority.int.test.ts
    - apps/api/src/modules/device/revoke-races.int.test.ts
    - apps/api/src/modules/device/testing-frame-order.ts
  modified:
    - apps/api/src/modules/device/routes.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/link.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/device/index.ts
    - apps/api/src/modules/device/auth.ts
    - apps/api/src/modules/device/drain.int.test.ts
    - apps/api/src/modules/work-browser/load.ts
    - apps/api/src/modules/work-session/rename.ts
    - apps/api/src/modules/work-session/settle.ts
    - apps/api/src/modules/work-session/projects-create.ts
    - apps/api/src/modules/device/account-sources.int.test.ts
    - apps/api/src/modules/work-session/browser-approvals.int.test.ts
    - apps/api/src/modules/work-session/checkout-admission.int.test.ts
    - apps/api/src/modules/device/socket-proof.int.test.ts
    - apps/api/src/modules/work-session/settle-agent.int.test.ts
    - apps/api/src/modules/work-session/rename-agent.int.test.ts
    - apps/api/src/modules/work-session/title.int.test.ts
    - apps/api/src/modules/device/command-replay.int.test.ts
    - apps/api/src/modules/device/resume.int.test.ts
    - apps/api/src/modules/device/checkout-negotiation.int.test.ts
key-decisions:
  - "Acquire the device before project or session work and revalidate the original connection before commit."
  - "Keep the previous connection until a replacement commits. Recover a missed notification with bounded database reads."
  - "Recheck the active permission after a blocking sign-in lookup and before answering the original requester."
actuals:
  tokens: 39454
  tasks: 3
  commits: 0
duration: 657min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 17: Revoke a device across running work sessions

**Revocation closes active and pending device connections across API replicas. A delayed action must still belong to the verified connection when it commits or sends a reply.**

## Source and scope

The local integration started from `33c56cf6d1c07a51cd07e39a5934a127052e88f6798344b5a059ce5734b1ba7a`.
The 25 input files have a combined SHA-256 of `0f978947d019f5590294a49dd38b344d94e666c1f85e02023caf15dcb8469701`. The digest covers the sorted
relative paths and their contents, with a NUL after each path and each file. The plan reuses the
unchanged identity definitions in `apps/api/src/modules/device/device-identity.ts`.

1. The API checks the requesting person's current authority on the locked device. Only the winning deletion changes the record, audits it and initiates recovery. Each listener tracks upgrades in progress. A periodic comparison in batches of 256 closes a missed connection even if Redis does not deliver the notification.
2. The API checks the admitted connection at the transaction boundary. A command or terminal event that already owns the lock can finish. An obsolete connection cannot acknowledge a later operation. The tests cover both lock orders and distinguish revocation from normal replacement and ordered shutdown.
3. Browser loads, titles, settlement and project completion retain the original actor and connection. A stale browser reply cannot displace a newer page. The handler checks the live browser decision again after waiting for the saved state and after the private-page announcement.

## Verification

All tests used local synthetic fixtures. The database groups used PostgreSQL and Redis with one Vitest worker. The commands in [the plan](08-17-PLAN.md) cover overlapping selections. The counts below are per run.

- Initially four of five revocation cases failed, including competing successful deletes. All five passed in 14.61 s after the fix. The initial ordered shutdown test exposed one failing case out of four.
- Delayed handlers initially failed 10 of 12. The first corrected selection passed 71 in 58.67 s. The four-file selection for tasks 1 and 2 passed 33 in 42.31 s. The five handler files passed 87 in 71.98 s.
- The first compatibility run failed six of 180. The three corrected suites passed 26 in 38.55 s. The broader wave passed 334 in 31 files in 315.71 s. The protocol, pairing and permissions samples passed 130 unit checks and 18 web checks in 15.43 s and 1.21 s respectively.
- Two more tests changed the browser policy while the transaction waited. Both failed before the recheck and passed in 18.56 s after it. The name filter excluded 12 other cases. The next run passed 84 and skipped seven after a fixture failed to observe the server callback. The corrected eight-file group passed all 106 in 133.01 s.
- The final run covered all three task selections plus browser profile isolation, checkout admission and browser approvals. It passed all 139 checks in 151.86 s with zero skips. API typechecking, Biome and the 25-file Semgrep 1.178.0 selection passed. The scanner reported no findings or diagnostics.

## Deviations from Plan

- **Rule 1.** The old tests assumed the replacement could overtake a write even when the write already owned the device row. The fixture now pauses before acquisition and exercises the opposite order separately. Assertions retain the exact owner and committed effect.
- **Rule 1.** Welcome can precede the server's session callback. The settlement fixture uses its existing project acknowledgement as the ordering boundary before inspecting the admitted connection.
- **Rule 2.** An initial browser check could become stale during a row wait. The new checks cover both use and delivery. A late expiry rolls back page and usage updates together.

## Open qualifications

These are local results in an isolated source copy. The shared branch owns the combined verification and commit.
Repeat with the actual rotation route in 08-21. The HTTP bundle checks belong to 08-19. Duration includes the interrupted session.

## Self-Check: PASSED

All listed paths and the unchanged identity input matched the recorded digest. The final test, type, style and scanner commands completed successfully. No per-plan commit was made in the isolated copy.
