---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "17"
status: complete
subsystem: api
tags: [work-zone, artifacts, device-link, garage, recovery]
requires:
  - phase: "12-15"
    provides: "A verified candidate and matching completion receipt"
  - phase: "12-16"
    provides: "The signed daemon publication and acknowledgement path"
provides:
  - "One authorized publication after verified command settlement"
  - "Durable audience events, replay and recovery across API replicas"
affects: [12-18, 12-19, 12-20]
tech-stack:
  added: []
  patterns: [conditional promotion, transactional events, bounded recovery]
key-files:
  created:
    - apps/api/src/modules/work-session/artifact-commit.int.test.ts
    - apps/api/src/modules/work-session/artifact-commit.ts
    - apps/api/src/modules/work-session/artifact-recovery.int.test.ts
  modified:
    - apps/api/src/modules/artifact/index.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/artifact-command.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/testing-artifacts.ts
    - packages/db/sql/post-migrate.sql
key-decisions:
  - "Commit the exact signed acknowledgement before rechecking current publication authority."
  - "Use the same finalizer for immediate delivery and recovery across replicas."
requirements: [ART-01, ART-02, ART-03]
requirements-completed: []
duration: 22min
completed: 2026-12-17
actuals:
  tokens: 17116
  tasks: 2
  commits: 0
---

# Phase 12 Plan 17 · Commit one publication and recover interrupted acknowledgements

**One matching device acknowledgement and a fresh authorization decision promote the verified copy exactly once, even when another API instance must finish the work.**

## Commit and recovery

1. The hub checks the current socket and exact receipt and commits the acknowledgement with the conditional command transition. After commit, the session service invokes the finalizer. It reuses `authorizeSettledArtifact` and the live signed checkout to promote only the verified generation and approved audience. The reservation limits retention. Staging retirement becomes due after the upload deadline. The success audit records `work_session.artifact_published` with only the transfer identifier in metadata.
2. Recovery runs at startup and every 30 seconds, coalesces local scans, reads up to 32 operation identifiers per pass and drains active work on shutdown. All replicas use the same finalizer. A failed event write rolls back publication and audit together. Refusals retain cleanup ownership. Late, mixed, stale, early and forged receipts cannot authorize a publication.

Only the publisher receives `artifact.created` and each approved recipient receives `file.shared` on their own user stream. The shared session receives a replayable `work_session.access_changed` containing only `sessionId`. The two additional paths share the authorization decision in `artifact-command.ts` and provide narrow database transitions in `post-migrate.sql`.

## Test-first evidence and corrections

- One protected PUT and an independently verified receipt still left the first case pending after repeated acknowledgements. It failed in 23.822 s. After adding settlement and finalization, the replay case failed in 70.076 s because the generic transcript mapper stripped the session identifier. A dedicated mapper now preserves only that identifier. An initial type check found TS2353 in the pairing fixture in 47.592 s. Adopting the established fixture shape cleared it in 76.796 s.
- The same eight-file first task snapshot passed both planned selections twice. Integration passed 13/13 in 76.329 s and 92.594 s. Units passed 8/8 in 8.919 s and 9.096 s. A disposable signed daemon used a temporary checkout, a simulated model adapter, a real tenant API, isolated PostgreSQL and Redis, and real Garage behind a loopback TLS proxy. The authenticated frozen object matched the host digest. Withholding the receipt prevented publication, and replaying the signed acknowledgement preserved a single publication.
- A simulated crash after durable settlement left zero publications and zero active shares on another API instance at startup. That case failed in 30.188 s. The recovery suite passed 12/12 in 44.670 s after adding the bounded scan. The tests cover lost delivery, rollback and both orders of membership loss, file denial, host reassignment and policy disablement. An already published version loses the affected reader immediately. A candidate awaiting the later decision stays unpublished.
- On the final ten paths the recovery, adjacent and first task integration groups passed 51/51 in 105.263 s, 36/36 in 88.174 s and 13/13 in 42.885 s. The signed daemon case appears twice, giving 99 distinct integration cases. The two unit selections passed 8/8 in 8.899 s and 78/78 in 6.362 s. In total 185 distinct cases passed across 16 suites with none skipped. The API type check passed in 42.301 s and Biome checked the nine TypeScript files in 0.259 s.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-commit.int.test.ts apps/api/src/modules/artifact/session-artifacts.int.test.ts apps/api/src/modules/device/command-replay.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/protocol/src/events.test.ts apps/api/src/modules/device/hub-file-ack.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-recovery.int.test.ts apps/api/src/modules/work-session/artifact-commit.int.test.ts apps/api/src/modules/device/revoke-races.int.test.ts apps/api/src/modules/work-session/file-transfer.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-command.int.test.ts apps/api/src/modules/work-session/artifact-runtime.int.test.ts apps/api/src/modules/work-session/event-provenance.int.test.ts apps/api/src/modules/artifact/completion-recovery.int.test.ts packages/db/src/artifact-isolation.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/session-artifacts.test.ts packages/protocol/src/index.test.ts apps/api/src/modules/artifact/storage.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/work-session/artifact-commit.ts apps/api/src/modules/work-session/service.ts apps/api/src/modules/device/hub.ts apps/api/src/modules/artifact/index.ts apps/api/src/modules/work-session/artifact-commit.int.test.ts apps/api/src/modules/work-session/artifact-recovery.int.test.ts apps/api/src/modules/work-session/index.ts apps/api/src/testing-artifacts.ts apps/api/src/modules/work-session/artifact-command.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 10 paths above are compared with the joined 12-15 and 12-16 inputs. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 68,464 characters. The estimate rounds up after dividing by four and excludes this summary. The command aggregate applies the same rule to all 19 pairs of command records and logs. Times below are elapsed command times including admission waits. Duration rounds the recorded check intervals from 2026-12-17 14:15:08 to 14:37:05 UTC to the nearest minute, including waits within each interval. The execution handoff supplies both endpoints.

- Existing inputs SHA-256 `c27e6356d78e8be76cfab3a527de94ccbe325fa2e7d57d3bfcc227ebed635f9f`
- Source SHA-256 `d0164f373fafe4ccf1a02b1773ca888037a0c748477829dd270e28d33734dfd6`
- Per-file manifest SHA-256 `d2ec02e47ed42f19fa005752a45e67ad5a2c88c17e0727801709267b6191dfbf`
- Baseline graph SHA-256 `284fbc47df23850c3a2b207fdad835c7d65581a9ee6985acb9088d85c6af14a1`
- Combined source graph SHA-256 `ea935421d41636c7bcddb3cbd71223fe65d9a8c591002328646d680b19f86bd4`
- First task source SHA-256 `01bb1a5740357d510e1f963dbb629d45f7f4c7ec2e401d799dbf8ac21da72076`
- Execution handoff SHA-256 `5f9a0a6096c89150a3987cc460a7f66b3f6191052ab58663d4a523ef3c849136`
- Command receipt aggregate SHA-256 `93b96328b9525018264111e218519e49dcf171a71037401c143cd5410230dcd6`

## Remaining checks

This evidence uses disposable local services and a simulated model. Object deletion and key reclamation belong to 12-18. Listing, grant issuance, redemption, browser and native flows require their own checks. The source match against the next plan's input establishes continuity only. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 10 source hashes and the aggregate against the combined source graph. Rehashed the eight-file snapshot and ten-file final set. Verified the 19 command outcomes and the shared integration case against the numeric index. No commit was made.
