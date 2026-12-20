---
phase: 11-work-zone-ui
plan: "20"
status: in_progress
subsystem: work-zone
tags: [work-zone, coordination, desktop, replay, accessibility]
requires:
  - phase: "11-18"
    provides: "Queue editing and checked file references"
  - phase: "11-19"
    provides: "Foreground editor selection on the executing desktop"
provides:
  - "Measured multi-client coordination and loss of access"
  - "Separate synthetic desktop and physical acceptance records"
affects: [12-01, 12-26, 12-33]
tech-stack:
  added: []
  patterns: [authoritative refresh, signed test host, private numeric reports]
key-files:
  created:
    - .planning/phases/11-work-zone-ui/11-EVIDENCE.md
    - apps/desktop/e2e/work-zone-coordination.ts
    - e2e/tests/work-zone-coordination.spec.ts
  modified:
    - apps/desktop/e2e/smoke.e2e.ts
    - apps/desktop/e2e/work-zone-alerts.ts
    - apps/desktop/e2e/work-zone-editor.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
    - e2e/support/work-zone-access.ts
    - e2e/support/work-zone-device.ts
    - e2e/tests/work-zone-layout.spec.ts
    - e2e/tests/work-zone-panels.spec.ts
    - e2e/tests/work-zone-steer.spec.ts
    - e2e/tests/work-zone.spec.ts
key-decisions:
  - "Refresh the active session if a later Changes denial interrupts its pending viewer decision."
  - "Require the real foreground desktop before exercising editor launch. Keep physical and synthetic results separate."
requirements: [WZUI-03, WZUI-05, WZUI-06, WZUI-07, WZUI-08, WZUI-09, DESK-06, DESK-07]
requirements-completed: []
duration: 116min
updated: 2026-12-17
actuals:
  tasks: 2
  commits: 0
---

# Phase 11 Plan 20 · Coordinate two people across the web and desktop workspace

**Both browser layouts passed the coordination checks. The desktop completed the queue and alert sequences, then stopped at the foreground check before opening an editor.**

[Phase evidence](11-EVIDENCE.md) maps the eight requirements to the selected revisions, first failures, changes, group counts, exclusions, times and outstanding hardware checks.

## Browser and server

The original session refresh could remain pending when a Changes read failed. A focused regression reproduced this with one failure in 114. Replacing the interrupted detail read restored all 114 checks. The client keeps the denied diff unavailable. The signed host then received the original prompt once across disconnect and the next person's prompt once after completion.

The combined groups passed 383 database checks, 736 web checks and 842 unit checks. The browser replay recorded 43 desktop cases, 44 phone cases and 11 setups in 1,664.477 seconds. The one phone-only check was excluded on desktop and passed on phone. The final two groups repeated the affected specs after correcting the folded tool summary and the replacement of the Steer trigger during a permission refresh.

## Desktop

The bundled renderer exercised three display modes and two changes of queue order. A stale movement was rejected before dispatch. A new request after loss returned 403. The synthetic notification checks measured five presentations at the primary and none at the secondary. The locked macOS console withheld focus. The smoke stopped with the editor closed. No OS registration, publisher or permission was changed.

## Reproduction commands

Run from the repository root with the pinned toolchain and disposable local services. Run one integration group at a time.

```bash
bash scripts/e2e-isolated.sh e2e/tests/work-zone-coordination.spec.ts e2e/tests/work-zone-layout.spec.ts e2e/tests/work-zone-panels.spec.ts --project=desktop --project=mobile
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/viewer-fields.int.test.ts
pnpm --filter @ocw/desktop test:smoke
pnpm verify
```

## Source identity

- Local source SHA-256 `8b76918419ca23dd8386b070f7efd6b7468d42f2cf2c61684d8ffd236555d6cf`
- File manifest SHA-256 `21a1d147900a2a5df800caa55df6f569a07e538b058acb7848fe1791e02293aa`
- Combined browser source SHA-256 `e0a7b29856020fc4c282f0b2d291ec59f6e41508adeea695c1c66c1cc557c94b`
- Phase evidence SHA-256 `ed59d3869c1bf25fb3f5b2c4656072d4fca630ef88b61bef6e81ea48767c07d2`
- Desktop source SHA-256 `9cc068b425396572a7b863ed85541f8a5649e4b8ff10c8165e2cf623202adebf`

## Remaining checks

Repeat the exact foreground smoke on an attended desktop. Keep the local combined verification, image review, paired physical client, accessibility and installed OS and editor observations open. Phase 12 can use the tested interfaces with these limitations. This record does not close Phase 11.

## Self-Check: PARTIAL

All 14 source files match the local manifest and its aggregate digest. No commit or external CI run was made.
