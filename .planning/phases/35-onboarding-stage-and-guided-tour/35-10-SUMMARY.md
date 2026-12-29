---
phase: 35-onboarding-stage-and-guided-tour
plan: "10"
subsystem: web
status: complete
tags: [onboarding, stage, completion, tour-handover, motion, a11y, tdd, tracer]
requires:
  - "35-04: COMPLETION timings, stageTransition, the ocw-stage CSS block, tour-handover.ts"
  - "35-06/07: OnboardingStage, StageLive, StageStep, StageProgress"
provides:
  - "StageCompletion({ heading, body, status, focusHeading }): the completion block (orb, heading, body, role=status)"
  - "completionFor({ before, after, skipPending, tour }) and startCompletion({ viewer, conversationId, offerTour, reduced, onLeave, onReplace }) exported from onboarding-stage.tsx"
  - "StageLive exported, with an optional `completion` prop"
  - "e2e: the completion case in onboarding-stage.spec.ts"
affects: [35-09, 35-11, 35-13, 35-18]
tech-stack:
  added: []
  patterns:
    - "The completion is decided in the render that first sees `done` (the previous-render state pattern), so the live tree, fog included, never unmounts and the clouds pause in place"
    - "A review frame inside a sub-second moment: Playwright's page clock is paused and stepped in 20 ms slices until the state appears"
key-files:
  created:
    - apps/web/components/agent/onboarding/stage/stage-completion.tsx
  modified:
    - apps/web/components/agent/onboarding/stage/onboarding-stage.tsx
    - apps/web/components/agent/onboarding/stage/onboarding-stage.test.tsx
    - e2e/tests/onboarding-stage.spec.ts
decisions:
  - "The completion keeps StageLive mounted (the live tree is never swapped for the loading frame), so data-phase=settle pauses the running cloud animations instead of restarting them"
  - "An unknown tour state (`me.tour` undefined, an older server) offers no tour and shows the short body"
  - "Focus goes to the heading if the active element is inside a stage card, or, when the browser blurred a disabled Save to body, if the last focusin on the page was inside one"
  - "The completion block is centred (orb, heading, body), unlike the left-aligned waiting state: it is the finale, not a step"
metrics:
  duration: "~40 min"
  completed: "2026-12-28"
actuals:
  tokens: 6400
  tasks: 2
  commits: 3
---

# Phase 35 Plan 10: The completion moment Summary

If the profile card's Save lands while the stage is open, here or in another tab, the stage now plays the completion.
It shows "{agent} knows you now", the clouds pause in place, the glow brightens and the stage fades from 300 ms. At
900 ms it replaces to the interview chat with the whole conversation, and it leaves the one-shot tour hand-over only
when `me.tour` is null.

## What was built

- **`StageCompletion`**: `FogOrb`, then the heading at 26/32 px / 600 with `tabIndex={-1}` and
  `max-w-[24ch] text-balance`, then the 16 px muted body (`ocw-stage-in`, 100 ms after the heading) and the sr-only
  `role="status"` "Profile saved. Opening the chat.". It is centred in the panel with extra vertical room. It uses no
  new keyframe or CSS.
- **`OnboardingStage`**:
  - A `running → done` change, seen in the render that first sees `done`, sets the completion state at once. The
    root gets `data-phase="settle"` and `data-state="completing"`. The step, the composer and the drawer leave in the
    same frame, and progress reads 1 ("Interview finished").
  - The routing effect calls `startCompletion`. It sets `data-leaving` at `COMPLETION.leaveAtMs`, except under
    `prefers-reduced-motion`. At `COMPLETION.replaceAtMs` it calls `leaveTourHandover({ viewer, conversationId })`
    when `shouldOfferTour` held, then `router.replace(chatHref)`.
  - Once the completion plays, the effect routes nothing else, so the guard cannot replace early. An unmount cancels
    the timers.
  - `running → skipped` (a system end) is still `ended`: the toast and the chat, with no completion and no hand-over.
  - The trigger is the refetched row status, so a Save in another tab plays the same moment (T-35-10-01).

## TDD record

- RED `cc54d9412`: 10 cases failed: the settle markup, both bodies, Spanish, the 300/900 ms timeline, one hand-over or
  none, reduced motion, cancel and the leaving frame. The "a first read of a done row plays nothing" case passed from
  the start; it guards existing behaviour.
- GREEN `61bffca05`. Tasks 1 and 2 write the same files, so their cases were written first together and implemented in
  one commit.
- Tracer gate: `<verify>` re-run end to end, green.

## Verification

- `pnpm exec vitest run apps/web/components/agent/onboarding/stage`: 3 files, **78 passed**.
  `apps/web/components/agent apps/web/components/shell`: **1119 passed**.
- `pnpm --filter @ocw/web typecheck` and `pnpm typecheck:e2e`: 0 errors. `biome check` on the stage folder and the spec
  is clean.
- `bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/onboarding-stage.spec.ts --project=desktop --project=mobile`:
  run twice, with screenshots and without, **7 passed each time (setup + 3 desktop + 3 mobile), 0 failed, 0 skipped**.
  The new case covers these steps:
  1. Q1 is the lead. The answer's turn proposes the profile, and the profile card appears on the stage.
  2. Save sets `data-phase="settle"` and `data-state="completing"`. The heading reads "… knows you now" and has focus.
     The status sentence shows, the step and the composer are gone, and the bar reads "Interview finished".
  3. Within 2 s the page is at `/agent/<id>/c/<dmId>`. There the anchor card, Q1, the answer and the profile card with
     "Saved by you" are shown, and the row is `done`.
- Screenshots of the completion frame, taken inside the moment on a paused page clock with the fog held:
  - `/Users/victor/.t3/userdata/attachments/ocw-35-screens/0035-stage-completion-1440.png` and `-1440-dark.png`
  - `/Users/victor/.t3/userdata/attachments/ocw-35-screens/0035-stage-completion-390.png` and `-390-dark.png`
  - `/Users/victor/.t3/userdata/attachments/ocw-35-screens/0035-stage-completion-360.png` and `-360-dark.png`
- Not run: `pnpm verify` and `pnpm guard` (coordinator rules: guard runs once at the end of the phase), and the § 2.4
  Chrome performance trace (not in this plan's verify).

## Deviations from Plan

1. **[Rule 1 - Bug] The live tree stays mounted during the completion.** Plan 06's `OnboardingStage` rendered the loading
   frame for any status other than `running`. A `done` would have unmounted `StageLive` and the fog, restarting the
   clouds (a jump) and dropping focus. The completion is now decided during render and `StageLive` keeps rendering.
2. **[Rule 2] Focus when Save is disabled.** Chromium moves focus to `body` when a focused button becomes disabled, so a
   page-level `focusin` ref records whether the last focus was inside a `stage-card`. The spec confirms that the
   heading receives focus.
3. **Review frames hide the toaster.** The profile card's own "Profile saved." toast shows during the moment. The
   shared `captureReview` waits toasts out, which cannot happen on a paused clock, so the spec-local
   `captureCompletion` hides `[data-sonner-toaster]` for the frame only. The test assertions run unchanged.
4. **Skip untouched.** Plan 18 removes the stage's Skip (D-16). Nothing in this plan uses it, and the 35-07 Skip spec
   case still passes.

## Hand-offs

- **35-09 (chat):** the hand-over is left before `router.replace`, for `(me.user.id, row.conversationId)`. Calling
  `takeTourHandover` on first paint matches it.
- **35-18:** `skipPending` / `skipped-here` remain in `OnboardingStage` only for the Skip you remove. `completionFor`
  takes `skipPending` but never depends on it for `done`.
- **35-11/13:** test ids `stage-completion`, `stage-completion-heading`, `stage-completion-status`; the root carries
  `data-state="completing"`, `data-phase="settle"` and `data-leaving`.
- The toast and the completion now say the same thing. If the duplicate looks redundant, the profile card could skip
  its toast when the stage is mounted. That file is not this plan's.

## Proposed text for the coordinator

None required. Optional `docs/STATUS.md` line: "35-10: the onboarding stage plays the completion moment (settle,
glow, fade, chat at 900 ms) and hands the auto tour to the chat only when the person has no tour state."

## Known Stubs

None.

## Threat Flags

None. T-35-10-01: the completion reacts only to the refetched owner-only `GET /agents/:id/onboarding` status. T-35-10-02:
the hand-over is left only after an observed `running → done` with `me.tour === null`. Unit cases cover a stored tour,
an unknown tour state and a system end.

## Commits

- `cc54d9412` test(web): failing cases for the onboarding stage's completion moment and tour hand-over (35-10)
- `61bffca05` feat(web): the onboarding stage's completion moment and the tour hand-over (35-10)

## Self-Check: PASSED

- FOUND: stage-completion.tsx, onboarding-stage.tsx, onboarding-stage.test.tsx, e2e/tests/onboarding-stage.spec.ts
- FOUND commits: cc54d9412, 61bffca05
