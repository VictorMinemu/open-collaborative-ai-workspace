---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "24"
subsystem: local-runtime
tags: [device-link, key-store, skills, recovery, desktop]
requires:
  - phase: "08-23"
    provides: Current pairing grants and signed-only server admission
provides:
  - Signed device-link startup, replay and supervised restarts
  - Migration detection without reading a retired device credential
  - Recovery of bundle delivery after a new proof
affects: [08-25, 08-26, 09-28, 09-37]
tech-stack:
  added: []
  patterns: [proof of possession, scoped runtime credentials, explicit resume receipts]
key-files:
  created: []
  modified:
    - apps/local-runtime/src/cli.test.ts
    - apps/local-runtime/src/config.test.ts
    - apps/local-runtime/src/config.ts
    - apps/local-runtime/src/control-secret.test.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-key-store.test.ts
    - apps/local-runtime/src/device-link.test.ts
    - apps/local-runtime/src/device-link.ts
    - apps/local-runtime/src/fake/fake-runtime.test.ts
    - apps/local-runtime/src/local-folders/folder-command.test.ts
    - apps/local-runtime/src/local-folders/folder-compatibility.test.ts
    - apps/local-runtime/src/local-folders/runtime.ts
    - apps/local-runtime/src/local-folders/service.ts
    - apps/local-runtime/src/ocw-mcp/relay.test.ts
    - apps/local-runtime/src/session-tools/codex-session.test.ts
    - apps/local-runtime/src/session-tools/mcp-shim.test.ts
    - apps/local-runtime/src/skills/session-skills.test.ts
    - apps/local-runtime/src/testing-signed-device.ts
    - e2e/support/work-zone-device.test.ts
    - e2e/support/work-zone-device.ts
key-decisions:
  - "Obtain a fresh signed credential for every connection. Require both resume and event receipts."
  - "A refused transfer can refresh once only while the original signed connection is still current."
  - "Keep local folder delivery tied to the active device and independent private folder channel."
requirements-completed: []
actuals:
  tokens: 23638
  tasks: 2
  commits: 0
duration: 25 min
completed: 2026-12-15
status: complete
---

# Phase 08 Plan 24: Signed daemon connections and skill delivery

The runtime starts locally when unpaired. Each connected runtime must now finish a signed exchange, answer the socket proof and receive the server's resume acknowledgement before ordinary work begins.

## Changes

1. Removed the daemon token option and the connection fallback. Empty, unavailable and incompatible peers stay disconnected. A device can still retire its old file using the existing owner-confirmed migration path. Folder operations require the current connection and keep their own channel.
2. Removed the old configuration loader. Legacy configuration is classified without reading credential contents. Updated the signed peer, skill, command and enrollment fixtures to check the actual routes, receipts, credential expiry and authorized recovery.

## Local verification

- Six focused tests failed first on the removed startup sources. The four unit files named in task 1 passed 306 tests twice with one worker.
- The expired challenge and inherited legacy workspace setting both failed before correction. All 23 skill and environment tests passed after it. The approved typed entry fixture now expects the single-use code only at the reviewed enrollment operation. Both typed enrollment cases passed.
- The first combined selection passed 625 of 626. A held release reproduced the early Stop acknowledgement deterministically. Both terminal restart cases passed after the binding was kept alive through release.
- The final `pnpm exec vitest run --project unit --maxWorkers 1 --retry=0` selected the two task lists, P, K and C, CLI, key store, local folder and session-tool cases. 627 passed across 18 files in 143.1 seconds, with zero skips or retries.
- The required identity, work session, access, authorization and drain selection ran serially with disposable PostgreSQL and Redis. 92 passed across 8 files in 79.8 seconds including admission, with no skips.
- `pnpm typecheck:e2e`, `pnpm --filter @ocw/local-runtime typecheck` and `pnpm exec biome check` on all 21 changed files passed. Biome retained 11 existing style suggestions in the folder files. The selections overlap and their totals are separate.

## Deviations

- [Rule 1] A second timeout could mask a missing resume acknowledgement. End the proof timer once the matching welcome arrives and leave the existing resume deadline running.
- [Rule 3] Updated the existing daemon, CLI, local folder and session-tool tests to use the signed peer or explicit unpaired state. Reconnection tests now send valid inventories and account for committed events.
- [Rule 1] Keep the old workspace wire test option scoped to the selected device. Ambient and caller options cannot accidentally activate it.
- [Rule 1] A terminal event could drop the session before its checkout release finished. Keep the retiring generation available for a concurrent Stop to await, then remove only that generation. A competing session stays blocked until cleanup finishes.

## Evidence boundary

The input graph is `a03212c730358389a1314b98f2ae43ee5712c664b5e615c868e8e291790dc245`. The 21-file change digest is `a5954ce2fb5d0534b5ffd9ea30d18bd7b24ac98c739c2090e0e2c892faa6735c`. Metrics cover the reviewed diff at four characters per token. No new endpoint, service, credential store or package was added. No external CI, remote provider or live installation was used.

The supervised package and service checks are assigned to 08-25. Owner and administrator revocation acceptance remains with 08-26. The integration owner retains the joint verification and commit. The candidate is outside the Git index, and this plan makes no release or platform qualification claim.

## Self-Check: PASSED

Checked all 21 changed source files, the input digest, recorded failures, successful selections and checked source inventory. No task commits are claimed.
