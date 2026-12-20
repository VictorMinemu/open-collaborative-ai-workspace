---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "37"
subsystem: desktop
tags: [verification, artifacts, desktop]
requires:
  - phase: 09-39
    provides: Protected Work Zone observer and release lookup
  - phase: 12-35
    provides: Evidence inventory and Compose exercises
provides:
  - The signed journey command uses the reviewed Phase 9 transition
  - The inventory checks the complete set of independent observations
affects: [MVP2]
key-files:
  modified:
    - scripts/gate/artifact-acceptance.mjs
    - scripts/gate/artifact-acceptance.test.mjs
    - docs/workzone/artifact-acceptance.md
requirements: [ART-06]
requirements-completed: []
actuals:
  tasks: 2
  commits: 0
completed: "2026-12-18"
status: complete
---

# Phase 12 Plan 37 · Acceptance of installed journeys

The signed command asks the Phase 9 provider for the reviewed transition. It verifies the build and installation again while observing each journey. It permits one completed callback to request one record. The separate evidence inventory detects repeated transition IDs, observations dated before installation, mismatched targets and an incomplete pair of physical controllers.

## Local evidence

The initial tracer could not reach the observer. A delayed callback retained a write opportunity in the first revision. The corrected checks require all ten measurements before recording and reject subsequent calls. Simulation exercised three target platforms with inert local fixtures. Running the real entry without an approved release refused the request.

The acceptance and Compose checks passed all 40 cases. The three desktop suites passed 45 more without skips. The workflow check and scoped Biome checks passed. The checks ran locally on the same release provider as [09-39](../09-desktop-shell-and-adapter-hardening/09-39-SUMMARY.md).

## Open qualification

ART-06 remains open. No signed installation ran and no protected evidence was issued. The [operator guide](../../../docs/workzone/artifact-acceptance.md) calls for three authenticated desktop transitions, three corresponding Work Zone reports and five independent observations. A reviewer must still verify the evidence and decide acceptance. The protected workflow stays disabled.
