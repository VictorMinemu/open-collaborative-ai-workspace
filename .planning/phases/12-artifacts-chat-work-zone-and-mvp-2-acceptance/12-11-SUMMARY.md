---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "11"
status: complete
subsystem: api
tags: [work-zone, artifacts, storage, garage, runtime]
requires:
  - phase: "12-05"
    provides: "Tenant policy and dedicated sealed key type"
  - phase: "12-07"
    provides: "Checked source and one-consumer document stream"
provides:
  - "Per-attempt sealed keys with service reconstruction coverage"
  - "One bounded protected upload through the host helper"
affects: [12-13, 12-14, 12-15, 12-16, 12-18]
tech-stack:
  added: []
  patterns: [Publisher-bound sealing, separate storage authority, single-use upload]
key-files:
  created:
    - apps/api/src/modules/artifact/artifact-keys.int.test.ts
    - apps/api/src/modules/artifact/artifact-keys.ts
    - apps/api/src/modules/artifact/host-upload.int.test.ts
    - apps/local-runtime/src/artifact-upload.test.ts
    - apps/local-runtime/src/artifact-upload.ts
  modified:
    - apps/api/src/modules/artifact/session-storage.ts
    - apps/api/src/modules/secrets/index.ts
    - apps/api/src/testing-artifact-storage.ts
    - apps/local-runtime/src/session-artifact.ts
    - packages/contracts/src/session-artifacts.ts
key-decisions:
  - "Authenticate the publisher and staging identity alongside the original envelope scope."
  - "Keep device authentication on the workspace exchange and independently check the storage authority."
requirements: [ART-01, ART-03]
requirements-completed: []
duration: 16min
completed: 2026-12-16
actuals:
  tokens: 16323
  tasks: 2
  commits: 0
---

# Phase 12 Plan 11 · Recover a sealed attempt and upload one protected body

**The reconstructed key service reopened the permitted object against the same disposable storage and database. Separately, the host helper uploaded a multi-chunk encrypted document to Garage through verified HTTPS.**

## Behavior and trust boundaries

- A fresh per-attempt seal binds tenant, publisher, purpose, version, row identity, staging identity and authenticated envelope data. Swapped references, a different actor, generic replacement and deletion cannot substitute a new key. Only the opaque reference belongs in durable transfer state. A reader still needs a live authorization decision.
- Storage accepts preallocated staging and candidate IDs while preserving the original callers. The service test closes its database connection, clears its in-memory root copy and reconstructs the owner service against the same fixtures before verifying the original digest. It covers wrong scope, missing or replaced keys, rollback, repeated cleanup and audit counts.
- The host receives the validated command and borrows the checked body once. It obtains a bounded instruction from the authenticated workspace and checks the approved storage origin, bucket, path, signed headers, manifest and remaining lifetime. The workspace authentication stays off the storage request. A single PUT requires a complete empty success response. Uncertain completion requires a fresh claim.
- The approved tenth path extends the synthetic storage fixture with scoped certificate trust and header counts. The host case used synthetic workspace authentication and a fixture key owner with real Garage. It verified encrypted length, absence of plaintext, recovery of the independent copy after late staging replacement and refusal of a changed tag even for a one-byte range. The untrusted certificate case sent no storage PUT.
- Mutable buffers are cleared. Immediate erasure of immutable JavaScript strings cannot be guaranteed. The implementation limits their lifetime and keeps them outside durable records.

## Test-first evidence and corrections

1. A missing synthetic organization failed setup in 7.907s. A seed parameter type error then caused one setup skip in 55.179s. The first behavioral regression failed in 79.126s because another actor in the same organization reopened the seal. Binding the publisher restored 10/10 in 96.503s and 10/10 with expanded cleanup checks in 91.117s.
2. The upload callback lacked the selected command, failing its case in 1.713s. Carrying the checked command through preparation restored 72/72 in 2.273s. Host and session storage integration passed 9/9 in 20.109s. The expanded runtime group includes interrupted replies and expiry.

| Final selection | Passed | Wall seconds |
| --- | ---: | ---: |
| Joined key, host and session storage | 12/12 | 59.880 |
| Local uploader and source checks | 75/75 | 3.171 |
| Artifact contracts and file callers | 105/105 | 12.151 |
| Storage, attachment and transfer callers | 72/72 | 161.935 |

No final suite skipped a case. The joined integration selection runs shared storage cases once. API, runtime and contract type checks passed in 52.178s, 4.408s and 3.309s. Biome checked ten paths in 0.164s.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/artifact-keys.int.test.ts apps/api/src/modules/artifact/session-storage.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/artifact-upload.test.ts apps/local-runtime/src/session-artifact.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/host-upload.int.test.ts apps/api/src/modules/artifact/session-storage.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/host-upload.int.test.ts apps/api/src/modules/artifact/session-storage.int.test.ts apps/api/src/modules/artifact/artifact-keys.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/session-artifacts.test.ts packages/contracts/src/work-session-files.test.ts apps/local-runtime/src/session-files.test.ts apps/api/src/modules/artifact/storage.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/artifact/storage.int.test.ts apps/api/src/modules/artifact/attachments.int.test.ts apps/api/src/modules/work-session/file-transfer.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p apps/local-runtime/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec biome check apps/api/src/modules/artifact/artifact-keys.int.test.ts apps/api/src/modules/artifact/artifact-keys.ts apps/api/src/modules/artifact/host-upload.int.test.ts apps/api/src/modules/artifact/session-storage.ts apps/api/src/modules/secrets/index.ts apps/api/src/testing-artifact-storage.ts apps/local-runtime/src/artifact-upload.test.ts apps/local-runtime/src/artifact-upload.ts apps/local-runtime/src/session-artifact.ts packages/contracts/src/session-artifacts.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 10 paths above are compared with the joined policy, selection, storage and checked-document input. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 65,289 characters. The estimate rounds up after dividing by four and excludes this summary. Duration is the rounded span of the recorded checks from 19:46:54 to 20:02:48 UTC on 2026-12-16, including waits. This measure uses the first and last receipt timestamps.

- Existing inputs SHA-256 `589bd6b482e87ae905ea6e7e2f9eb36dc8dbbc0c43823b85a9c0485c761c9da3`
- Source SHA-256 `739520a2e5c0e03de2b75a368100fc72028758497f20b5b520124e9efa92fbd6`
- Per-file manifest SHA-256 `5220b13cf14fd8fe408b34bc97b52bad382777b7046505d421244e29960dd267`
- Baseline graph SHA-256 `dcd374e52fbd249d09773897f115543b82b2c15e1310824fc6ee25d509f1e400`
- Combined source graph SHA-256 `190fa3af215e7c68555b0704c50fbc7753fb3dbf4b9e568696a851fc2549f679`
- Check index SHA-256 `913fef3f8d95c603746c072ec8f603d85e6db227f55bf0a95a36b2b5e2568a9a`
- Command index SHA-256 `e51c7f2570d614f6eb2b4dc809675c16dc1f02688dec046a7438c749b1e68102`

## Remaining checks

The key service reconstruction and host transport were separate fixture checks. Durable claims, live device authorization, final verification, daemon recovery and the full Compose flow need independent evidence. A single-use local callback cannot enforce server-side concurrency. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 10 source hashes and the aggregate against the combined source graph. Checked 25 indexed command outcomes and log hashes. Matched all ten delivered paths to the later 12-13 input and kept the two setup failures separate from the behavioral regression.
