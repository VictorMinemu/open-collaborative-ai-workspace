---
phase: 35-onboarding-stage-and-guided-tour
plan: "20"
subsystem: e2e
status: complete
tags: [e2e, onboarding, fixtures, D-16, D-17]
requires:
  - "35-16: endInterview and the creation helpers that already end the interview"
provides:
  - "approvals-notices, assistant-import, background-follow-ups, background-pulse, background-recovery and file-actions reach normal agents without the owner's interview skip"
  - "background-real-cell and sandbox proofs end the interview with endInterview after their direct create"
affects: [35-27]
tech-stack:
  added: []
  patterns:
    - "A spec that is not about the interview gets its normal agent from the shared creation helpers, or from endInterview after a direct create"
key-files:
  created: []
  modified:
    - e2e/tests/approvals-notices.spec.ts
    - e2e/tests/assistant-import.spec.ts
    - e2e/tests/background-follow-ups.spec.ts
    - e2e/tests/background-pulse.spec.ts
    - e2e/tests/background-recovery.spec.ts
    - e2e/tests/file-actions.spec.ts
    - e2e/proof/background-real-cell.proof.ts
    - e2e/proof/sandbox.sandbox-proof.ts
decisions:
  - "approvals-notices drops both local helpers (skipInterview and samWithQuietAgent) and calls samWithFreshAgent directly, since freshPersonalAgent already ends the interview"
  - "The proofs assert endInterview returns skipped, so a proof that starts with a running interview fails at setup rather than at the D-17 gate"
  - "The Needs you axe failure was a fade-in: the check now waits for the card's pill to be visible and settled (test-only, no product change)"
metrics:
  duration: "~4 h wall clock (most of it queued behind the shared e2e lock and the pause)"
  completed: "2026-12-29"
actuals:
  tokens: 1500
  tasks: 2
  commits: 4
---

# Phase 35 Plan 20: Specs and fixtures without the owner skip Summary

Six specs and two proofs no longer use the owner's interview skip. The specs now delete the skip calls,
because their agents come from helpers that already end the interview. The two proofs, which create their agents
directly, call `endInterview`. Every assertion is unchanged.

## What changed

| File | Diff (+/-) | Change |
| --- | --- | --- |
| e2e/tests/approvals-notices.spec.ts | +20 / -37 | Removed `skipInterview` and `samWithQuietAgent`, so the 12 callers use `samWithFreshAgent`. Removed the unused `APIRequestContext` import. Added a settle wait before the desktop "Needs you" axe check (7 lines). |
| e2e/tests/assistant-import.spec.ts | +3 / -5 | Removed the skip after `freshPersonalBot` and reworded two comments. |
| e2e/tests/background-follow-ups.spec.ts | +0 / -3 | Removed the skip after `addAgent`. |
| e2e/tests/background-pulse.spec.ts | +0 / -4 | Removed the skip loop over `freshNamedAgent` + `addAgent`. |
| e2e/tests/background-recovery.spec.ts | +0 / -3 | Removed the skip after `freshPersonalBot`. |
| e2e/tests/file-actions.spec.ts | +0 / -12 | Removed the local `skipInterview` and its call in `freshNova`. |
| e2e/proof/background-real-cell.proof.ts | +2 / -3 | The direct create now calls `expect(await endInterview(ownerBot)).toBe("skipped")`. |
| e2e/proof/sandbox.sandbox-proof.ts | +3 / -0 | The local `freshPersonalBot` (a direct create that never skipped) now calls `endInterview`, so the D-17 gate sees a normal agent. |

`grep -c 'action: "skip"\|skipInterview'` prints 0 for all eight files. No `test.skip` or `fixme` was added.

## Verification

- `pnpm typecheck:e2e`: 0 errors. This also covers both proofs, because `e2e/tsconfig.json` includes `**/*.ts`.
  The proofs need a real cell or sandbox and were not run.
- `biome check` on the 8 files: clean.
- **Tracer (first run, before the pause):** approvals-notices failed on desktop with 5 passed, 1 failed and 9 not run.
  The failure was in "Needs you": axe measured `color-contrast` 1.18 on the pending `agent-card-status` pill. The
  text was amber-800 blended almost into the background, which matches a fade-in. Mobile passed 13, and its 1 skip is
  the existing desktop-only tracer.
- **Batch 1 (after the settle fix, desktop and mobile, 77 tests):** 72 passed, 4 failed, 1 skipped. By spec,
  desktop / mobile:
  - approvals-notices 14/14 passed; on mobile 13 passed and 1 skipped (the existing desktop-only tracer at line 147).
  - assistant-import 10 / 10, file-actions 10 / 10, background-pulse 1 / 1, background-recovery line 24 1 / 1.
  - background-follow-ups failed on both projects: the spec asserts it runs with GreenMail (`OCW_E2E_MAIL=1`).
  - background-recovery line 113 failed on both projects (see Deferred Issues).
- **Batch 2 (`OCW_E2E_MAIL=1`):** background-follow-ups passed on desktop and mobile, and background-recovery line 24
  passed again. Line 113 failed again on both projects.
- **A/B for line 113:** I ran a temporary copy of the spec at its version before this plan, which still has the owner
  skip, on desktop alone. It fails the same way (`not_in_turn` instead of `needs_reconnect`), so the failure does not
  come from this plan. The copy was deleted and never committed.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug, test-only] The Needs you axe check read a card mid-fade**
- **Found during:** Task 1 (tracer)
- **Issue:** On desktop, the open chat's proposal card fades in. `reviewScreen` ran axe while the pill's text was
  still near the background colour, which gave contrast 1.18.
- **Fix:** On desktop, wait for the first `agent-card-status` to be visible, then run `waitForTransitions` on it
  before `reviewScreen`. The pill passes once settled, and no product colour changed.
- **Files modified:** e2e/tests/approvals-notices.spec.ts
- **Commit:** 52390cb2d

**2. Commit order (coordinator pause).** The coordinator paused this plan in the middle of verification, so both
tasks were committed (1d9406503, f26d386aa) before their full e2e run, with that noted in the commit bodies. The run
finished after the resume.

## Deferred Issues

- **background-recovery.spec.ts:113 "three expired-connection runs pause once…", desktop and mobile.** The cell's
  `POST /connectors/call` on the automation turn answers 409 `not_in_turn`, but the spec expects `needs_reconnect`
  (line 221). The connector tool is not offered on that turn at all. The version of the spec from before this plan
  fails the same way, and the owner-skip route is a no-op on an already-ended interview (`onboarding.ts`, `case "skip"`
  only acts on a `running` row), so this comes from elsewhere. Likely places: the tool listing for automation turns in
  `agent-channel/connectors.ts`, or parallel changes to new-agent defaults or the interview gate. This is for the owner
  of background-recovery or the connector bridge.
- **An orphan API seen during the pause.** Before the pause, an orphaned e2e API from another agent (project `ocw33onb`,
  `interview-gate` specs) held 127.0.0.1:4290 and blocked every ordinary slot-1 run. It had gone by the resume.

## Not run

- Both proofs (`background-real-cell.proof.ts`, `sandbox.sandbox-proof.ts`): they need a real cell or the real sandbox
  broker. They only type-check.
- `pnpm verify` and `pnpm guard` (coordinator rule). No CI, push or PR.

## Proposed text for the coordinator

None. This plan changes only e2e fixtures and does not need an update to STATE, ROADMAP, AGENTS.md or STATUS.

## Threat surface

No new surface. `endInterview` is plan 16's helper and writes only through `asSuperuser`, which refuses every database
but `ocw_e2e` and the CI loopback (T-35-20-01). Only the skip lines and the one settle wait changed, and the table above
lists each file's diff size (T-35-20-02).

## Self-Check: PASSED

- FOUND: all 8 modified files
- FOUND commits: 1d9406503, f26d386aa, 52390cb2d
