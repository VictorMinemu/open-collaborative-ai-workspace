---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "14"
status: complete
subsystem: api
tags: [work-zone, artifacts, postgresql, garage]
requires:
  - phase: "12-13"
    provides: "Authenticated publication requests and guarded device dispatch"
provides:
  - "A runtime claim tied to the current device and command"
  - "Cleanup ownership before any staging upload can be signed"
affects: [12-15, 12-16, 12-17]
tech-stack:
  added: []
  patterns: [locked claims, presigned uploads, expiring reservations]
key-files:
  created:
    - apps/api/src/modules/artifact/artifact-staging.int.test.ts
    - apps/api/src/modules/artifact/artifact-staging.ts
    - apps/api/src/modules/work-session/artifact-runtime.int.test.ts
    - apps/api/src/modules/work-session/artifact-runtime.ts
  modified:
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/artifact/index.ts
    - apps/api/src/modules/work-session/index.ts
    - packages/contracts/src/session-artifacts.ts
    - packages/db/sql/post-migrate.sql
key-decisions:
  - "Authorize the signed runtime against the original dispatched request."
  - "Commit cleanup ownership and the manifest before issuing write access."
requirements: [ART-01, ART-03]
requirements-completed: []
duration: 17min
completed: 2026-12-16
actuals:
  tokens: 10657
  tasks: 2
  commits: 0
---

# Phase 12 Plan 14 · Runtime claim and protected staging uploads

**The current runtime can claim one authorized selection and obtain a short-lived upload instruction only after the server has recorded how to clean up that exact object.**

## Claim and staging

1. The API handles `POST /runtime/artifacts/:transferId/claim` for a sent command. It derives the actor and selection from the transfer and checks the authenticated device, generation, policy revision, project, active checkout and lease. Competing API instances converge on one attempt. The claim exposes only the checked inputs and supplies no object key.
2. `POST /runtime/artifacts/:transferId/upload` checks a single manifest for that attempt. A locked transaction records the server-selected staging object, protected destination and cleanup ownership. A second transaction rechecks authority before local signing. The actual upload runs outside the lock. A second API instance can resume interrupted issuance only for the same binding within its deadline. The duration respects the earliest applicable upload, transfer and retirement cutoff, a one-second safety allowance and a 300-second maximum. The cross-instance limit refuses a third active transfer.

The shared contract constrains claim, upload and completion messages. The database changes in `post-migrate.sql` supplement the planned files with the corresponding state transition rules. Completion and publication have separate owners.

## Test-first evidence and corrections

- The first claim selection timed out, 0/1 in 38.138 s. The next attempt failed in 29.423 s when both claim requests returned 404 instead of the two expected 200 responses. Implementing claim produced 1/1 in 91.786 s. The expanded group had one authorization inventory failure in 51 checks in 140.023 s. With the new route accounted for, the group passed 51/51 in 125.763 s across authorization, runtime and file transfer suites.
- An initial staging attempt exited with code 1 without a numeric report. The next two reports showed 0/3 in 48.693 s and 1/4 in 20.502 s. The unimplemented endpoint returned 404 for cases expecting 200, 400 and 503. The protected staging path then passed 4/4 in 25.040 s using real Garage over TLS, including an interruption before signing and recovery from the committed record.
- The API type check found a TS2769 overload error in `artifact-runtime.ts`. After correction, the final API and contracts checks passed in 51 s and 3 s. On that final source graph the PostgreSQL integration group passed 72/72 in 108.570 s with zero pending tests. The seven suites comprised 16 authorization, three key handling, four staging, seven storage, seven command, four runtime and 31 file transfer cases.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

These public workspace commands reproduce the planned selections and the recorded groups. The scheduler, local service settings and private output paths are omitted. Counts from overlapping selections must be kept separate.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-runtime.int.test.ts apps/api/src/modules/work-session/file-transfer.int.test.ts apps/api/src/authz.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/artifact-staging.int.test.ts apps/api/src/modules/work-session/artifact-runtime.int.test.ts apps/api/src/modules/artifact/session-storage.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/authz.int.test.ts apps/api/src/modules/artifact/artifact-keys.int.test.ts apps/api/src/modules/artifact/artifact-staging.int.test.ts apps/api/src/modules/artifact/session-storage.int.test.ts apps/api/src/modules/work-session/artifact-command.int.test.ts apps/api/src/modules/work-session/artifact-runtime.int.test.ts apps/api/src/modules/work-session/file-transfer.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 9 paths above are compared with the request and command implementation before runtime claim. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 42,627 characters. The estimate rounds up after dividing by four and excludes this summary. The coordinator aggregate applies the same rule to the recorded outcome files. Each numeric report was checked against its recorded digest, exit code and test file hashes. Duration rounds the recorded check intervals from 2026-12-16 20:30:22 to 20:47:50 UTC to the nearest minute, including waits within each interval. The first claim log and final integration exit record bound the interval.

- Existing inputs SHA-256 `0a34947c00d7687072924d39b82cb3c8ea80463bcb67c8308fb3bcce9a7347bb`
- Source SHA-256 `200254b176b6c7fc32db8679b25ad44e80db45b9ba6e27dec7318ba1eaeb2954`
- Per-file manifest SHA-256 `dde2759069485da799a4b7ffa41515a31e32570dd67eff1152c21d114fedaa6f`
- Baseline graph SHA-256 `02b44897a0eb83da154cb01bbf81379556b3e0d4c92ccc5895b1ff51c99eaedd`
- Combined source graph SHA-256 `3e0d1404da3f1b76272dd7c8156be80023af85680324d28bf21844bacb0bf34b`
- Claim report SHA-256 `e1f20e87c60524f5a5d758a33d2c52f0245231443c715831eb9c23f1edc25920`
- Staging report SHA-256 `a6b8f34f36b502b7cbac8ea5c6b3a3a08e532d37970ad41e23292f763f7d123e`
- Combined integration report SHA-256 `b738b4dc4eba777b0237adf9433626ff4ad548af8c67748fc876cba3f95ab0e3`
- Coordinator outcome aggregate SHA-256 `cb0ab7e324178d51e1225d870c864d61659ec8d462668bfc157f1a4510e01a5e`
- Type check log SHA-256 `30ed263aacef4b2cc4012deb9d2d7b878af9ad56bce39ade32baeecb212e40de`

## Remaining checks

Signing authorizes a temporary write. The later completion and publication code must still verify and activate the bytes. Five of these paths change in later plans, including runtime handling, route wiring, authorization coverage and database rules. Repeat the combined checks against those inputs. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 9 source hashes and the aggregate against the combined source graph. Checked the nine numeric outcomes, the separate staging exit and the final type result. The staging proof and the final seven-file group ran on distinct source graphs. No commit was made.
