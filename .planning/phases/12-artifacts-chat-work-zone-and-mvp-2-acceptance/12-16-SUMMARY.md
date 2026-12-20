---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "16"
status: complete
subsystem: local-runtime
tags: [work-zone, artifacts, device-link, recovery]
requires:
  - phase: "12-14"
    provides: "Authenticated claim and bounded staging instructions"
provides:
  - "A daemon command for checked single-file publication"
  - "Replay and recovery without a second uncertain upload"
affects: [12-17, 12-18]
tech-stack:
  added: []
  patterns: [descriptor validation, signed device commands, idempotent replay]
key-files:
  created: []
  modified:
    - apps/local-runtime/src/artifact-upload.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-link.test.ts
    - apps/local-runtime/src/session-artifact.test.ts
    - apps/local-runtime/src/session-artifact.ts
key-decisions:
  - "Validate the opaque checkout identity against the local inventory before reading."
  - "Recover from the authoritative claim and refuse ambiguous results without sending the body again."
requirements: [ART-01, ART-03]
requirements-completed: []
duration: 17min
completed: 2026-12-17
actuals:
  tokens: 15930
  tasks: 2
  commits: 0
---

# Phase 12 Plan 16 · Daemon publication and acknowledgement recovery

**The daemon publishes one selected host file and acknowledges success only after verifying the receipt for the same authorized attempt.**

## Runtime behavior

1. The signed connection establishes the device generation. The daemon claims the command, checks the current checkout and local descriptor, enforces containment and applies fresh policy before hashing and inspecting the selected file. It submits the checked manifest, sends the protected PUT and validates the completion receipt. The API resolves the actor. No absolute path leaves the device.
2. Concurrent deliveries share the running operation. A refusal remains a refusal on replay. After a lost response the daemon queries the authoritative claim and compares its local observation with the recorded attempt. It never repeats a previously issued body whose effect is uncertain. A fresh connection or process still needs valid server and checkout authority.

## Test-first evidence and corrections

- The first selected case exposed implicit success on an unnegotiated command in 4.843 s with 278 cases filtered out. All eight selected daemon scenarios failed in 3.530 s, then three remained failing in 5.939 s. A focused lease test failed in 1.103 s with 64 filtered out. The checkout identity stored a device and inode pair. Comparing it to a directory path failed on a real checkout. Resolving the lease through inventory and checking the descriptor gave 9/9 in 4.625 s with 342 filtered out.
- The first task snapshot passed 361/361 across three files in 87.787 s and again in 90.288 s. Runtime types passed in 38.448 s. Biome reported an assignment expression in 1.614 s and passed in 0.349 s after correction.
- Duplicate claims, a missing receipt and a denied operation later reported as successful exposed replay failures. The first attempt had ten failures in 19 selected cases in 9.242 s, including a double response in the synthetic fixture. Once the fixture was corrected, nine failures remained in 9.486 s. The recovery changes passed all 19 in 10.123 s. Each selection filtered out 397 cases.
- One of eight additional cases failed in 7.153 s with 293 filtered out. Closing a malformed PUT response could synchronously signal an abort and misclassify the response as lost. Recording the refusal before closing fixed it. All 29 selected cases passed in 10.383 s with 389 filtered out.
- On the final six files the three main unit suites passed 418/418 in 113.449 s and nine adjacent suites passed 169/169 in 16.166 s. Neither full group skipped cases. The local runtime type check and six-file Biome check passed in 3.046 s and 0.265 s.

These checks drove the daemon through signed loopback fixtures, temporary checkouts and an ephemeral TLS endpoint. The API and object storage were simulated for this plan.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/session-artifact.test.ts apps/local-runtime/src/artifact-upload.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/session-artifact.test.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/artifact-upload.test.ts apps/local-runtime/src/session-files.test.ts apps/local-runtime/src/session-inventory.test.ts apps/local-runtime/src/checkout.test.ts apps/local-runtime/src/checkout-binding.test.ts packages/contracts/src/session-artifacts.test.ts packages/contracts/src/device-link.test.ts packages/contracts/src/work-session-files.test.ts packages/protocol/src/index.test.ts
pnpm exec tsc --noEmit -p apps/local-runtime/tsconfig.json
pnpm exec biome check apps/local-runtime/src/daemon.ts apps/local-runtime/src/session-artifact.ts apps/local-runtime/src/artifact-upload.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/session-artifact.test.ts apps/local-runtime/src/device-link.test.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 6 paths above are compared with the local runtime files on the claim and staging graph. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 63,717 characters. The estimate rounds up after dividing by four and excludes this summary. The command aggregate applies the same rule to all 23 pairs of command records and logs. Times below measure elapsed command time. Duration rounds the recorded check intervals from 2026-12-17 13:56:20 to 14:12:51 UTC to the nearest minute, including waits within each interval. The interval covers the first failing daemon case through the last recorded local check.

- Existing inputs SHA-256 `adb6f684b8052b92a1b1c840c01212b04e862237ced7dc17283dbf78ae391276`
- Source SHA-256 `b785a94975fe94f7a2822c0d249b4d6622706ea6995a58dba1e3d4f7f39b5c7c`
- Per-file manifest SHA-256 `11c29a714cc14ddc8c31b43c07781ce0d11e0af7e369f56899d1dfd578516b98`
- Baseline graph SHA-256 `3e0d1404da3f1b76272dd7c8156be80023af85680324d28bf21844bacb0bf34b`
- Combined source graph SHA-256 `284fbc47df23850c3a2b207fdad835c7d65581a9ee6985acb9088d85c6af14a1`
- First task source manifest SHA-256 `1f904e4fe0c05ae3d28e9f4ad6b6bfa8881593ceaa8d1dbd75a1e91cf21bb45e`
- Execution handoff SHA-256 `c4584ca98a7f3ed076b9d78364f6c86cbb0ade96dfb44badcca31213be459b37`
- Command receipt aggregate SHA-256 `530321868888838e15853c508d8c1c97cbbfb0f2d214905ac642b770cab2a5cb`

## Remaining checks

The signed daemon, real API and Garage integration belongs to the separate 12-17 run. The six runtime paths match its input graph. Server-side audit, publication events and recovery must be assessed with the final joined API. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 6 source hashes and the aggregate against the combined source graph. Matched the six baseline paths, first task snapshot, final six source hashes, 23 command records and 15 selected handoff entries. Filtered cases are excluded from the passing totals. No commit was made.
