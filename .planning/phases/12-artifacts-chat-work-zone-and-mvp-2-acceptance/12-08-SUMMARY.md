---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "08"
status: complete
subsystem: testing
tags: [work-zone, artifacts, electron, compose, recovery]
requires:
  - phase: "12-04"
    provides: "Protected runner, fixed reporting and scoped storage trust"
provides:
  - "A guarded Electron entry with matching application and fixture build checks"
  - "Synthetic approval, queue and reconnect controls for a single signed writer"
affects: [12-33, 12-35]
tech-stack:
  added: []
  patterns: [Isolated application profile, explicit barriers, bounded teardown]
key-files:
  created:
    - apps/desktop/e2e/artifact-workspace.e2e.ts
    - e2e/support/artifact-actors.ts
    - e2e/support/artifact-desktop.test.ts
    - e2e/support/artifact-desktop.ts
  modified:
    - scripts/gate/compose-gate.mjs
key-decisions:
  - "Bind the development desktop and both browser widths to the same measured stack."
  - "Keep the recorded writer independent of the browser approver and release only resources created by the current run."
requirements: [ART-06]
requirements-completed: []
duration: 15min
completed: 2026-12-16
actuals:
  tokens: 17931
  tasks: 2
  commits: 0
---

# Phase 12 Plan 08 · Prepare a protected desktop and controller recovery fixture

**The new fixture checks the desktop build and signed writer before a protected journey. The local tests exercised entry registration, transport rules, approval ordering and interruption handling without launching Electron or a browser.**

## Implemented journey

- The protected Compose stage measures the API, web and Garage images, bundled renderer and daemon, Electron executable, recording adapter, private proxy trust and revision. The launcher requires the expected successful attempts and the same development build for the protected profiles.
- The entry checks the protected receipt before loading the fixture. The fixture uses a private profile, verifies the HTTPS pin, parks the unpaired runtime and enrolls one signed recording peer. It provisions independent users, project membership, grants and revocation through application routes. One member has no project access.
- The recording adapter holds the running turn until the queue and controller disconnect conditions are observed. It admits a single matching approval for a relative file, checks the lease and creates the result exclusively. The journey requires the same session and attempt after reconnect, an ordered decision and completion before the next dispatch. Cleanup attempts scoped releases in reverse order with time limits.

## Test-first evidence and corrections

1. The first suite failed collection in 2.556s with the fixture absent and 61 existing transport cases passing. The previous report validator refused the Electron case, failing 1/67 in 2.730s. An initial type check failed in 5.181s when a Node-only transport entered the browser graph. Loading the daemon by module URL restored the check in 4.579s. The first-task feedback groups passed 67/67 in 3.906s and 19/19 in 2.426s.
2. The first adapter group failed 6/35 in 6.356s. Implementing the recording controls restored 35/35 in 5.087s. The receipt regression failed 1/37 in 4.527s and passed 37/37 in 4.303s. Two of 77 cases then failed in 2.292s on ordinary entry protection and interrupted-turn tracking. Both corrections passed 77/77 in 2.571s.

| Final selection | Passed | Wall seconds |
| --- | ---: | ---: |
| Desktop fixture and transport | 77/77 | 2.811 |
| Compose gate | 19/19 | 3.860 |
| Desktop fixture and signed device | 39/39 | 5.573 |
| Protected runner | 10/10 | 5.759 |

The 16 fixture cases appear twice. The four selections cover 129 distinct cases with zero final skips. E2E and desktop types passed in 4.471s and 3.496s. Node imported the gate and fixture in 0.104s without starting a client. Biome checked five paths in 0.246s.

The protected profile refuses direct CLI listing. An inert Playwright registrar observed the actual guarded entry once. No desktop build, actor enrollment, real reconnect or resulting file was observed in this preparation.

Implementation status covers the two local tasks and the checks recorded here. The evidence applies to the isolated source manifest.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/artifact-desktop.test.ts apps/desktop/src/main/workspace-transport.test.ts
node --test scripts/gate/compose-gate.test.mjs
pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/artifact-desktop.test.ts e2e/support/work-zone-device.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/artifact-proof.test.ts
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec tsc --noEmit -p apps/desktop/tsconfig.json
pnpm exec biome check apps/desktop/e2e/artifact-workspace.e2e.ts e2e/support/artifact-actors.ts e2e/support/artifact-desktop.test.ts e2e/support/artifact-desktop.ts scripts/gate/compose-gate.mjs
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 5 paths above are compared with the test infrastructure containing 12-04. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 71,723 characters. The estimate rounds up after dividing by four and excludes this summary. The receipt aggregate applies the same rule to 31 command and numeric outcome pairs. Duration is the rounded span of the recorded checks from 19:11:14 to 19:26:10 UTC on 2026-12-16, including waits. This measure uses the first and last receipt timestamps.

- Existing inputs SHA-256 `7a79fa51f86968faa4829c59f32e515f533d19c5eb5ef08ec9d5f88c4c3f6da6`
- Source SHA-256 `3f597835c45de425e37cdecd36122c139b1fb2abff8ebfca41a9d4e8830fae3e`
- Per-file manifest SHA-256 `9cdbf39c23a9bca0561c85907111f10f60a758c54e28d6a1af799e6b711eed7e`
- Baseline graph SHA-256 `285b238ab6b8cb26583eeec3772f5d0e2e7dbb31b0302600d5fb995be9157e7b`
- Command and numeric outcome aggregate SHA-256 `683d6a3f5fb3460d51787207e6706707d15c5358279d84a7d328bee2388792ee`

## Remaining checks

No later graph checked here contains all five paths. Plans 12-33 and 12-35 must exercise the integrated fixture, actual renderer, independent controller, socket recovery, approval, output bytes and cleanup on a fresh private stack. Installed products, physical second-computer use and live providers remain separate. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 5 source hashes and the aggregate against the isolated preparation manifest. Verified 31 command and numeric outcome pairs, including the failed development attempts and the zero-skip final groups.
