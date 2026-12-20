---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "15"
status: complete
subsystem: api
tags: [work-zone, artifacts, garage, recovery]
requires:
  - phase: "12-14"
    provides: "Bound upload attempts, protected staging and cleanup records"
provides:
  - "A verified private copy with a durable completion receipt"
  - "Recovery after interruption and a common verification deadline"
affects: [12-17, 12-18]
tech-stack:
  added: []
  patterns: [authenticated object reads, bounded leases, idempotent completion]
key-files:
  created:
    - apps/api/src/modules/artifact/artifact-completion.ts
    - apps/api/src/modules/artifact/completion-recovery.int.test.ts
    - apps/api/src/modules/artifact/session-artifacts.int.test.ts
  modified:
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/artifact/index.ts
    - apps/api/src/modules/artifact/session-storage.ts
    - apps/api/src/modules/artifact/storage.test.ts
    - apps/api/src/modules/artifact/storage.ts
    - apps/api/src/modules/work-session/artifact-runtime.ts
    - apps/api/src/testing-artifacts.ts
    - packages/db/sql/post-migrate.sql
key-decisions:
  - "Verify the frozen copy independently of the reusable staging URL."
  - "Apply the initial verification deadline to the copy and to both complete response bodies."
requirements: [ART-01, ART-03]
requirements-completed: []
duration: 17min
completed: 2026-12-17
actuals:
  tokens: 10956
  tasks: 2
  commits: 0
---

# Phase 12 Plan 15 · Verify the private copy and recover completion

**The API verifies one immutable candidate against the selected file and can return the same receipt after a lost response while keeping the object private.**

## Completion and recovery

1. `POST /runtime/artifacts/:transferId/complete` checks the declaration against the signed device, live checkout, policy and stored attempt. The API records cleanup ownership for a private candidate before copying. It releases the transaction locks for storage operations, authenticates the reads, checks the full digest and object metadata, and reinspects the document. The receipt attests to the protected copy. Verification alone creates no active share, published artifact or success event.
2. Competing API instances use the recorded attempt and verification lease to recover interrupted work. A retry after a lost response can reuse the durable receipt without minting another candidate. Wrong devices, a replaced checkout, withdrawn policy or changed bytes prevent success. Abandoned objects retain cleanup records. One deadline covers the copy, both reads and their response bodies.

The authorization inventory, shared storage code and tests, session storage and `post-migrate.sql` extend the planned paths to enforce these rules at the API, transport and database boundaries.

## Test-first evidence and corrections

- The original completion route check failed with 404 in 22.554 s. The next attempt returned 403 in 46.179 s. After the route and authorization changes the session artifact selection passed 9/9 in 47.398 s.
- The two lost-response cases failed twice, 0/2 in 64.070 s and 0/2 in 29.046 s. The second run returned 404 for both expected successes. The recovery suite passed 11/11 in 65.248 s after the API began recovering the same verified attempt. Two later cases still failed in a ten-case selection in 50.516 s. After correction the expanded authorization, recovery and runtime group passed 30/30 in 73.536 s.
- On the following day a response body outlived the verification lease, leaving 14/15 storage cases passing in 6.118 s. A second regression check exposed inconsistent deadlines across verification operations, with 10/11 passing in 21.941 s. The fix aborts a stalled body and carries the original deadline through storage work.
- On the final local graph the storage unit group passed 15/15 in 7.951 s and the API type check passed in 49 s. Six integration files passed 85/85 in 99.808 s across 16 authorization, 38 attachment, 11 recovery, nine session artifact, seven session storage and four runtime cases. Neither final group had pending cases.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

These public workspace commands reproduce the planned selections and the recorded groups. The scheduler, local service settings and private output paths are omitted. Counts from overlapping selections must be kept separate.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/session-artifacts.int.test.ts apps/api/src/modules/artifact/session-storage.int.test.ts apps/api/src/modules/work-session/artifact-runtime.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/completion-recovery.int.test.ts apps/api/src/modules/artifact/session-artifacts.int.test.ts apps/api/src/modules/artifact/attachments.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/authz.int.test.ts apps/api/src/modules/artifact/completion-recovery.int.test.ts apps/api/src/modules/work-session/artifact-runtime.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/artifact/storage.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/authz.int.test.ts apps/api/src/modules/artifact/attachments.int.test.ts apps/api/src/modules/artifact/completion-recovery.int.test.ts apps/api/src/modules/artifact/session-artifacts.int.test.ts apps/api/src/modules/artifact/session-storage.int.test.ts apps/api/src/modules/work-session/artifact-runtime.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 11 paths above are compared with the runtime claim and staging graph. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 43,822 characters. The estimate rounds up after dividing by four and excludes this summary. The coordinator aggregate applies the same rule to the recorded outcome files. Each numeric report was checked against its recorded digest, exit code and test file hashes. Duration rounds the recorded check intervals from 2026-12-16 20:55:36 to 21:10:04 and 2026-12-17 13:57:54 to 14:00:53 UTC to the nearest minute, including waits within each interval. The total sums two intervals using the first log and final exit in each. It excludes the overnight gap.

- Existing inputs SHA-256 `6cb5d0bd39ca7f01f98963443c55f760440ec91b307d6967a503ad15791908de`
- Source SHA-256 `401f37ee9c72aff9d9c2508f7d0040002ad330d6d0435d5086855ca4d9b4c25f`
- Per-file manifest SHA-256 `aa05c86ea9ea57697edcaa81522ad788533cdcdb849b1707d9c2f539d445d8d8`
- Baseline graph SHA-256 `3e0d1404da3f1b76272dd7c8156be80023af85680324d28bf21844bacb0bf34b`
- Combined source graph SHA-256 `a0b1efe4f4ef8c19b1d4fd5b6bedf003535a542f804df8588f313a0a5c2f9ad0`
- Recovery report SHA-256 `c18bdbf3d294c0b64bd0d3be909ec5a3fea0250277332f5714f2b87099ea3be5`
- Extended integration report SHA-256 `b888c82088c1304a75481bb193a304872bdf4368cd820d3e4057ef98c464aec2`
- Storage unit report SHA-256 `0835347b68272bc35c52839a95c35a78f6e139dc4d8a10ca99c6f9f0166e50d3`
- Combined integration report SHA-256 `f75f84f1bf3fb8c271d1280daf31fb0449fa3025c43388c1237d52bc4c961563`
- Coordinator outcome aggregate SHA-256 `7729c85feaefba15b78231255754bca87e524badb9298f67f9bca069426ed068`
- Type check log SHA-256 `946e64cf6f9a2d1fe68bcf5629f9b9c41a18708ae09eb7c51a88bd02a4d54e77`

## Remaining checks

Activation still depends on the authenticated device acknowledgement and the later transaction in 12-17. The artifact module, shared test setup and database rules changed again after this check. Recheck verification and cleanup with those changes and the retention worker. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 11 source hashes and the aggregate against the combined source graph. Cross-checked all twelve numeric reports against their own graphs and the final type result against the final graph. The unit and integration results cover separate selections. No commit was made.
