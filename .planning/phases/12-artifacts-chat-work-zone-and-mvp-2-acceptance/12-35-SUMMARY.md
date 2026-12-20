---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "35"
subsystem: verification
status: complete
requirements: [ART-01, ART-02, ART-03, ART-04, ART-05, ART-06]
requirements-completed: []
tags: [work-zone, artifacts, compose, desktop, acceptance]
requires:
  - phase: 12-33
    provides: Session launch and publication in a shared channel
  - phase: 12-34
    provides: Return of a reviewed file to the original AI chat
provides:
  - A local five-stage rehearsal with independently checked results and cleanup
  - A separate validator for the approved installed desktop and witnessed journeys
affects: [desktop-release]
tech-stack:
  added: []
  patterns: [source-bound receipts, fixed observation totals, explicit platform checks]
key-files:
  created:
    - scripts/gate/artifact-acceptance.mjs
    - scripts/gate/artifact-acceptance.test.mjs
    - scripts/gate/backup-roundtrip.test.mjs
    - docs/workzone/artifact-acceptance.md
  modified:
    - scripts/gate/compose-gate.mjs
    - scripts/gate/lib.mjs
    - scripts/gate/backup-roundtrip.mjs
    - scripts/gate/artifact-observations.mjs
    - e2e/support/artifact-receipts.ts
    - .github/workflows/release.yml
    - docs/STATUS.md
key-decisions:
  - Keep local acceptance separate from platform qualification.
  - Require independent verification of the installed binary before accepting release evidence.
---

# Phase 12 Plan 35 — Work Zone acceptance on the self-hosted stack

A local operator can run both journeys and tell which environment, application build and adapter produced each result. The [procedure](../../../docs/workzone/artifact-acceptance.md) describes the preparation, protected output and limits. The [validation map](12-VALIDATION.md) records the final assembled inputs, including changes to neighboring tests, and tracks the separate full repository check.

## What changed

The Compose gate checks the installed Playwright inventories before starting the two layouts. It binds the setup, journey and desktop observations to one execution, verifies the build and source identifiers, and requires cleanup. The first journey hands control to the web client at A7. The second follows the original AI conversation through the Work Zone session and back to a single result. Neither journey requires a live provider.

A separate release check verifies the workflow definition and the format and provenance of its evidence. The protected job is disabled by default. The local runner reports what it can establish about its development bundle, test model and recording adapter. It cannot sign off an installed release.

## Test results on 17 December

- Preparation caught a missing journey module, an overly broad observation query, missing discovery entries, inconsistent evidence and a workflow check that needed the real definition. The final preparation run passed 99 Node checks and 17 observer tests. Its Biome selection covered 12 files.
- The combined verification ran the workflow check against the repository YAML, passed 106 Node tests in 5.205 seconds and passed the desktop build. The eight-file unit selection passed 94 tests in 11.935 seconds. These groups overlap the preparation results.
- A partial rehearsal passed 27 checks. Its completion flag correctly stayed off. The unfiltered rehearsal on the 7,239-file projection `ea19c8f504bcabe720fa5680986af6fc838a98fafd4d8d1117b75e5a04291e85` passed 38 of 38 checks in 521.038 seconds, including the incompatible-schema refusal and the backup and restore. Its 11 Playwright results included setup, five desktop web cases, four mobile web cases and the Electron case. There were no skips, unexpected results or flaky retries. The independent counters recorded two publications and two conversations. Cleanup passed.
- The protected input manifest for this plan has SHA-256 `ef3cd09983c0878515d21ef6bba1e6915b05f6cb86407587b561b04330ee8e7f`. The complete local rehearsal and the exact final repository verification are separate checks. See [scenario A](12-33-SUMMARY.md) and [scenario B](12-34-SUMMARY.md) for the observed handoffs and access changes.

## Reproduction and limits

```sh
node scripts/gate/artifact-acceptance.mjs --check-workflow
node --test --test-concurrency=1 scripts/gate/*.test.mjs
pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/artifact-proof.test.ts e2e/support/scenario-a.test.ts e2e/support/scenario-b.test.ts
pnpm --filter @ocw/desktop build
OCW_ART_PROOF=1 PRIVATE_RUN_DIR="${PRIVATE_RUN_DIR:?}" pnpm gate:compose
pnpm verify
```

OrbStack's default network pools were occupied. The private test launcher supplied dedicated local subnets after comparing the rendered service definitions and network membership. It left existing projects and volumes intact. The non-root synthetic model also needs readable fixture files within the build. A private copy with owner-only source file modes stopped before the browser journey. The working copy kept the outer directory private and matched the repository modes on the verified fixture inputs. The packaged desktop runtime used the exact local development archive.

## Self-Check

The rehearsal reported zero signed installations, physical controllers and live providers. The signed installer, approval chain from 09-36, two physical computers, real providers, assistive technology and operator observation remain outstanding. ART-06 stays open. Only local checks were run. No external CI, release job or distribution was requested.
