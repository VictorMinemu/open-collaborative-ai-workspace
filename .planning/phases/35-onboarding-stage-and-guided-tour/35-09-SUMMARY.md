---
phase: 35-onboarding-stage-and-guided-tour
plan: "09"
subsystem: web
status: complete
tags: [onboarding, stage, strip, tour, toast, handover, tdd, tracer]
requires:
  - "35-04: STAGE_COPY (stripResume, stripResumeShort, chatFinishToast, chatFinishAction), takeTourHandover, shouldOfferTour"
  - "35-05: startTour, the tour layer and coachmark"
  - "35-06: welcomePath, the stage route"
  - "35-11: e2e/support/tour.ts resetTour / tourState"
provides:
  - "InterviewStrip: the resume link `a[data-testid=interview-resume]` to welcomePath(agentId), first action after the text"
  - "private-bot-chat-view.tsx: chatTourOffer, chatTourToast, CHAT_TOUR_DELAY_MS and the internal useChatTour hook"
  - "e2e/tests/interview-resume.spec.ts: resume link to the stage step, chat-finish toast, no automatic tour"
affects: [35-10, 35-13, 35-24]
tech-stack:
  added: []
  patterns:
    - "Pure decision helpers (chatTourOffer, chatTourToast) tested in node; the effects only wire them"
    - "A one-shot hand-over kept in a ref so a cleared Strict Mode timer starts the tour again, never twice"
key-files:
  created:
    - e2e/tests/interview-resume.spec.ts
  modified:
    - apps/web/components/agent/onboarding/interview-strip.tsx
    - apps/web/components/agent/onboarding/interview.test.tsx
    - apps/web/components/chat/private-bot-chat-view.tsx
    - apps/web/components/chat/private-bot-chat-view.test.tsx
decisions:
  - "The resume control is a real Next Link styled with buttonVariants({ size: 'sm' }) + STRIP_BUTTON, not Button with render: Base UI gives the rendered <a> role=button, while this control navigates, so it keeps the link role"
  - "The toast fires only when the chat itself saw running → done for its own conversation and me.tour is strictly null (me not loaded = no offer)"
  - "Toast id tour-offer:<conversationId> so a dock and a page showing the same chat show one toast"
  - "The hand-over is taken only once the viewer id is known; the 600 ms timer is cleared on unmount"
metrics:
  duration: "~70 min (mostly waiting for the shared e2e lock)"
  completed: "2026-12-28"
actuals:
  tokens: 9000
  tasks: 2
  commits: 5
---

# Phase 35 Plan 09: The chat side of the stage Summary

The interview chat's strip now has "Continue where I left off" ("Continue" below 640 px, Spanish "Seguir donde lo dejé" / "Seguir"). It goes back to `/agent/<id>/welcome` at the same step. When the profile is saved in the chat, a 10 s toast offers the tour and never starts it on its own. If the stage hands the tour over, the chat starts it once, 600 ms after it mounts.

## What was built

- **`InterviewStrip`**
  - The first action after the strip's text is a `Link` to `welcomePath(agentId)`. It uses the default Button look (`bg-primary`) with `STRIP_BUTTON`, so it is `h-7`, and `h-11` below 1024.
  - It has `data-testid="interview-resume"`. Its `aria-label` is always the full label. The visible text is the full label from 640 px and the short one below.
  - The labels come from `STAGE_COPY[stageLanguage()]`.
  - The strip's other words and the Skip button are untouched. Nothing here depends on Skip, so plan 24 can remove it.
  - The tray fog needed no change, because it keys on the same running strip.
- **`PrivateBotChatView`** calls `useChatTour({ conversationId, onboarding })`, which does two things:
  - It keeps the last onboarding status in a ref. When `chatTourOffer({ before, after, tour, rowConversationId, conversationId })` is true, it shows the sonner toast.
    - The toast has id `tour-offer:<id>`, 10 s, the chat-finish copy, and the action "Take the tour" / "Ver tutorial" that calls `startTour("toast")`.
    - Dismissing it writes nothing.
  - Once `me.user.id` is known, `takeTourHandover({ viewer, conversationId })` runs once, then `startTour("auto")` after `CHAT_TOUR_DELAY_MS` (600). The timer is cleared on unmount.
  - `DirectChatBody`'s JSX and props are unchanged.

## TDD record

- **Task 1**
  - RED (`6067a300a`): 3 failing cases, covering the resume link in ES and EN and the link appearing exactly where the tray fog shows.
  - GREEN (`5a54645bf`).
  - The first browser run failed on `toHaveText`, because `textContent` includes the hidden label. The spec now reads `span:visible`. The control also moved from `Button render={<Link/>}` (Base UI set role=button) to a real link styled as a button (`b10e31201`).
- **Task 2**
  - RED (`b09c80ee0`): 4 failing cases for `chatTourOffer`, `chatTourToast` and `CHAT_TOUR_DELAY_MS`.
  - GREEN (`c5231f66f`).
- **Tracer gate:** after Task 1 the unit tests, typecheck and biome were green. The browser run for the Task 1 case was batched with Task 2's case to save stack runs on the loaded machine, and both passed.

## Verification

- `pnpm exec vitest run apps/web/components/agent/onboarding apps/web/components/chat`: **65 files, 947 tests passed**.
  - One earlier run showed 1 failure while a parallel executor was mid-edit. A rerun with no change of mine was 65/65.
- `pnpm --filter @ocw/web typecheck`: 0 errors.
- `pnpm typecheck:e2e`: no errors in my files. The only error was in 35-16's in-progress `e2e/support/interview-seed.test.ts`.
- `biome check` on the five touched files: clean.
- `bash scripts/e2e-isolated.sh e2e/tests/interview-resume.spec.ts e2e/tests/onboarding.spec.ts --project=desktop --project=mobile`: **23 passed (setup + 11 desktop + 11 mobile), 0 failed, 0 skipped**.
  - The first attempt died during setup ("database system is shutting down") and was retried once.
- `git diff --stat -- e2e/tests/onboarding.spec.ts`: empty.
- Screenshots in `/Users/victor/.t3/userdata/attachments/ocw-35-screens/`: `0035-strip-resume-{1440,390}{,-dark}.png` and `0035-chat-finish-toast-{1440,390}.png`.
  - The 390 strip shows the primary "Continue" at 44 px next to Skip.
  - The 1440 toast shows "Profile saved. Want a quick look around?" with "Take the tour".
- **Not run:** `pnpm verify` and `pnpm guard` (coordinator rule: guard runs once at the end of the phase).
  - The browser run was built before 35-19's interview gate landed (23:44). The spec opens the interview conversation by its own URL, which D-17 keeps reachable, but this spec has not been re-run against the gate.

## Deviations from Plan

1. **[Rule 1 - Bug/a11y] The resume control is a real link, not `Button render={<Link/>}`.** Base UI puts `role="button"` on the rendered `<a>`, but this control navigates. It is styled with the same `buttonVariants` (default variant, `sm`) plus `STRIP_BUTTON`, so it looks the same. The spec asserts `toHaveRole("link")`.
2. **The tour reset uses plan 11's shared `resetTour`** (`e2e/support/tour.ts`, which wraps `asSuperuser`) instead of an inline update. The plan expected that helper only for later specs, but it already existed.
3. **Unit tests for Task 2 go through pure helpers.** The web tests have no DOM renderer, so the decision (`chatTourOffer`), the toast options (`chatTourToast`) and the delay are exported and tested in node. The effects only wire them up, and the browser spec proves the toast end to end.

## Hand-offs

- **35-10:** call `leaveTourHandover({ viewer: me.user.id, conversationId })` before replacing to the chat. The chat takes it and starts the tour 600 ms later. Nothing else is needed on the chat side.
- **35-24:** removing `interview-skip` from the strip leaves the resume link as its only action. No test or spec of mine references Skip. In `interview.test.tsx`, the resume cases only check that the link comes after the strip's text.
- **35-13:** test ids `interview-resume` and toast id `tour-offer:<conversationId>`.

## Known Stubs

None.

## Threat Flags

None.
- T-35-09-01: `takeTourHandover` matches viewer and conversation and fires once.
- T-35-09-02: the tour starts automatically only from the hand-over. The spec asserts no coachmark after a chat finish.
- T-35-09-03: the reset goes through `asSuperuser`, which refuses anything but the guarded e2e database.

## Proposed text for the coordinator

None needed for AGENTS.md / STATUS.md from this plan alone.

## Commits

- `6067a300a` test(web): failing cases for the interview strip's resume link to the stage (35-09)
- `5a54645bf` feat(web): the interview strip links back to the onboarding stage at the same step (35-09)
- `b09c80ee0` test(web): failing cases for the chat-finish tour toast and the stage hand-over delay (35-09)
- `c5231f66f` feat(web): a profile saved in the chat offers the tour by toast; the stage's hand-over starts it (35-09)
- `b10e31201` test(e2e): the strip's resume link opens the stage at the same step; a chat finish offers the tour by toast only (35-09)

## Self-Check: PASSED

- FOUND: e2e/tests/interview-resume.spec.ts, interview-strip.tsx, interview.test.tsx, private-bot-chat-view.tsx, private-bot-chat-view.test.tsx
- FOUND commits: 6067a300a, 5a54645bf, b09c80ee0, c5231f66f, b10e31201
