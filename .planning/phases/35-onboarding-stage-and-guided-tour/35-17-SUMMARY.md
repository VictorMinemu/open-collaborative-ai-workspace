---
phase: 35-onboarding-stage-and-guided-tour
plan: "17"
subsystem: api-testing
status: complete
tags: [onboarding, fixtures, integration-tests, D-16]
requires: []
provides:
  - "endInterviewForTest(su, agentId, status?) in apps/api/src/testing-onboarding.ts"
affects:
  - "plan 35-27 (server refuses the owner's skip): no fixture outside onboarding-routes.int.test.ts depends on the skip route any more"
tech-stack:
  added: []
  patterns: ["test-only seeding of app.agent_onboarding through the test stack's superuser pg.Client"]
key-files:
  created:
    - apps/api/src/testing-onboarding.ts
  modified:
    - apps/api/src/testing-exports.ts
    - apps/api/src/modules/automation/routines.int.test.ts
    - apps/api/src/modules/background/review-races.int.test.ts
    - apps/api/src/modules/agent-channel/agent-chat-delivery.int.test.ts
    - apps/api/src/modules/agent-channel/agent-chat-tools.int.test.ts
    - apps/api/src/modules/bot-capabilities/background-turn.int.test.ts
decisions:
  - "The helper writes only the row (status, updated_at, completed_at for done); it emits no audit and no onboarding.updated event, since no switched fixture asserted either."
metrics:
  duration: "~12 min"
  completed: 2026-12-28
actuals:
  tokens: 2500
  tasks: 2
  commits: 3
---

# Phase 35 Plan 17: endInterviewForTest and the integration fixtures Summary

A test-only helper `endInterviewForTest(su, agentId, status = "skipped")` ends a running onboarding interview with
one conditional update on the stack's superuser client. The six API fixtures that used the owner's skip route now
use it, so plan 27 can refuse the skip on the server without breaking them.

## What was built

- `apps/api/src/testing-onboarding.ts`: `update app.agent_onboarding set status = $2, updated_at = now(),
  completed_at = (now() when done) where agent_id = $1 and status = 'running'`, then reads and returns the row's status
  (null with no row). An ended row is left unchanged. The header says it is for tests only and never a production path.
- `routines.int.test.ts`: asserts the helper returns `skipped`. The test is now named "...optional after the interview
  ends...". Every `expect` is unchanged.
- `exportPersona` (`f.su`), `review-races` (`s.su`), `agent-chat-delivery` (file-level `su`), `agent-chat-tools`
  (`s.su`) and `background-turn` (`s.su`) call the helper where the skip used to be. Setup order is unchanged:
  `exportPersona` still sets the cell to `ready` before ending the interview. `background-turn` dropped its unused
  `ok`/`Res` import.

## Verification

- `grep -rn 'action: "skip"' apps/api/src | grep -v modules/agent/onboarding-routes.int.test.ts`: no output.
- Only the six fixture files import `testing-onboarding`; no production module does.
- The integration tests passed in 10 files with 36 tests:
  - First run: 7 files and 32 tests passed. These were `agent-chat-delivery`, `agent-chat-tools` and the five
    `exportPersona` callers (`delg-export-tasks`, `delg-export-memory`, `delg-export-worker`, `delg-export-inventory`,
    `delg-export-files`).
  - Three files failed during stack setup because a Redis lease errored with "The client is closed" under parallel
    load. No test body ran.
  - Retry: those three files passed, with 4 tests (`review-races` 2, `background-turn` 1, `routines` 1).
- `routines.int.test.ts` passed on its own (1/1) at the tracer gate.
- `pnpm --filter @ocw/api typecheck` is clean. Biome check is clean on the helper and all six changed files.

## Deviations from Plan

None. The plan was executed as written.

## Known Stubs

None.

## Commits

- 65e3dc972 test(api): endInterviewForTest helper and routines fixture on it (35-17)
- f32c01a94 test(api): the other five fixtures end the interview through endInterviewForTest (35-17)

## Self-Check: PASSED

- FOUND: apps/api/src/testing-onboarding.ts
- FOUND: 65e3dc972, f32c01a94
