---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "13"
status: complete
subsystem: api
tags: [work-zone, artifacts, authorization, device-link]
requires:
  - phase: "12-09"
    provides: "Tenant-scoped reservation and transfer records"
  - phase: "12-11"
    provides: "Checked file selection and transfer authority"
provides:
  - "Requester-only publication and status routes"
  - "Fresh authorization before command hydration and dispatch"
affects: [12-14, 12-16, 12-17]
tech-stack:
  added: []
  patterns: [transactional outbox, idempotent requests, live authorization]
key-files:
  created:
    - apps/api/src/modules/work-session/artifact-command.int.test.ts
    - apps/api/src/modules/work-session/artifact-command.ts
    - apps/api/src/modules/work-session/artifact-routes.int.test.ts
    - apps/api/src/modules/work-session/artifact-routes.ts
  modified:
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/artifact/index.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/session-files.ts
    - apps/api/src/modules/work-session/artifact-selection.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/testing-artifacts.ts
    - apps/api/src/testing-device.ts
    - packages/db/sql/post-migrate.sql
key-decisions:
  - "Keep the original requester and selected file bound to one operation."
  - "Repeat the access and checkout checks after host inspection and before send."
requirements: [ART-01, ART-03]
requirements-completed: []
duration: 18min
completed: 2026-12-16
actuals:
  tokens: 18349
  tasks: 2
  commits: 0
---

# Phase 12 Plan 13 · Explicit session artifact requests and guarded dispatch

**An authorized person can submit one selected file for publication, check the transfer privately and rely on the API to stop delivery when authority changes.**

## Request and dispatch

1. `POST /work-sessions/:id/artifacts` checks the signed selection against an active human session, its checkout, the requested audience, storage availability and policy. A repeat request or double click reuses the pending transfer and its command. Changing the operation under the same identity fails. Refused selections and failed enqueues leave no orphan reservation. The POST returns 202 while the transfer is pending and 200 once it settles. The requester can poll `GET /work-sessions/:id/artifacts/transfers/:transferId`. Each successful read returns 200 with a private, uncached status, including while the transfer is pending. Recipient, host and administrator status alone grant no access.
2. The hub binds the command to the authenticated device. The API resolves the actor and selection, inspects the host outside the transaction, then locks and rechecks authority, generation, lease, branch and checkout before sending. Loss of access or an unsupported command settles the transfer and outbox together. A refusal carries no local path and never becomes a prompt or a bot transfer acknowledgement.

The change also wires the artifact module and device file handling, reuses the selection logic, extends shared test setup and updates the database rules in `post-migrate.sql`. These five paths supplement the nine planned paths.

## Test-first evidence and corrections

- The first route test failed in 19 s with 404 where 202 was required. It passed in 16 s after route registration. The expanded selection exposed two failures in six checks in 44 s around refused reservations and restricted checkouts. After the rollback and selection checks, all 24 cases passed in 36 s and again in 41 s.
- Losing recipient access exposed the stale dispatch path in 32 s. The focused case passed in 22 s after the final authorization check. All seven command cases passed in 38 s.
- The first two API type checks failed in 47 s and 51 s on optional fixture values and unknown peer data. Narrowing those values cleared the final check in 52 s. Biome checked 13 TypeScript files in 203 ms and corrected one.
- On the final local source graph, six integration files passed 44/44 in 84.784 s. They covered 16 authorization, three replay, ten admission race, seven command, six route and two file authority cases. The separate acknowledgement unit suite passed 4/4 in 6.819 s. Both reports had zero pending tests.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

These public workspace commands reproduce the planned selections and the recorded groups. The scheduler, local service settings and private output paths are omitted. Counts from overlapping selections must be kept separate.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-routes.int.test.ts apps/api/src/modules/work-session/file-authority.int.test.ts apps/api/src/authz.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-command.int.test.ts apps/api/src/modules/device/command-replay.int.test.ts apps/api/src/modules/work-session/admission-race.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/device/hub-file-ack.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/authz.int.test.ts apps/api/src/modules/device/command-replay.int.test.ts apps/api/src/modules/work-session/admission-race.int.test.ts apps/api/src/modules/work-session/artifact-command.int.test.ts apps/api/src/modules/work-session/artifact-routes.int.test.ts apps/api/src/modules/work-session/file-authority.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 14 paths above are compared with the inputs before the request routes and command checks. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 73,395 characters. The estimate rounds up after dividing by four and excludes this summary. The coordinator aggregate applies the same rule to the recorded outcome files. Each numeric report was checked against its recorded digest, exit code and test file hashes. The command aggregate covers the ten original command, start, end, exit and log records. Duration rounds the recorded check intervals from 2026-12-16 20:03:18 to 20:21:11 UTC to the nearest minute, including waits within each interval. The interval starts at the first failing route check and ends with the combined integration result.

- Existing inputs SHA-256 `87d2cd627a0dea81a59b8e7a4bd587e38c8fc457e15e2a482a334e2107a1578f`
- Source SHA-256 `7185843049ab410fb889044598940b457c8f8ac2d8e1395c2b98edaab657932b`
- Per-file manifest SHA-256 `4bf5aa22a0bc063bfa0208c4a76800728dcec17653fcb4092aeffa01716b13cd`
- Baseline graph SHA-256 `190fa3af215e7c68555b0704c50fbc7753fb3dbf4b9e568696a851fc2549f679`
- Combined source graph SHA-256 `32316aba2fba9222197dd947ceade56f1b1fb20c9c6fcf7993beec2759ef5cc4`
- Command receipt aggregate SHA-256 `c9f477b05af2a04d7b2eabe022d851daa98c5280a3a54289beece30e5fdd1e83`
- Acknowledgement unit report SHA-256 `d8482e3563d2fdf6e004f58f06780c9fa113566340112fc66d1bfd697d5207d4`
- Combined integration report SHA-256 `45f3636ae5f5220356951e058663a748c0ebb1f8395f21fb72d42221deab2e36`
- Coordinator outcome aggregate SHA-256 `3d9033eb56ab90aedb58a6e6343c328a4c7505a15f9845a5888802eb06902bbd`
- Type check log SHA-256 `76d24cc758411d01fefbd11ec94feeb85e76ff204c5ff4b6b24ca1e15ddae3ae`

## Remaining checks

The request and dispatch checks stop before runtime claim, byte verification and publication. Later plans change eight of these paths, including hub, command, service and database code. Recheck dispatch and refusal behavior on the final combination. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 14 source hashes and the aggregate against the combined source graph. Matched the ten preparation records, both numeric reports and the final API type result to their respective inputs. No commit was made.
