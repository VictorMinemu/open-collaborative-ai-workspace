---
phase: 33-proactive-onboarding
plan: "10"
subsystem: e2e
status: complete
tags: [onboarding, hero, fog, e2e, playwright, profile]
requires:
  - "33-01 MEMORY_LIMITS.profileBytes 6,144 and the ten PROFILE_SECTIONS"
  - "33-07 the hero on /agent (onboarding-start, onboarding-later, onboarding-start-compact, hero fog)"
  - "33-08 the subtle fog in [data-chat-tray] while the interview runs"
  - "33-09 the derived 6 KB sentences on the card and editor"
provides:
  - "e2e/tests/proactive-onboarding.spec.ts: 7 hero tests per project (desktop, mobile) and the 0033-hero* review screens"
  - "onboarding.spec.ts: ten-section SECTIONS, every size literal derived from MEMORY_LIMITS.profileBytes, the tray-fog case"
  - "agent-section, personal-bots, chmu-agent-setup and the bots-real-cell proof follow the hero's onboarding-start"
affects: ["33-11 (runs these specs against the isolated stack and keeps the 0033-* screenshots)"]
tech-stack:
  added: []
  patterns:
    - "Motion-on review screens hold the fog still by setting data-motion=off on the DOM node for the capture only"
    - "Limit text in e2e is built from the contract constant (PROFILE_KB = MEMORY_LIMITS.profileBytes / 1024)"
key-files:
  created:
    - e2e/tests/proactive-onboarding.spec.ts
  modified:
    - e2e/tests/agent-section.spec.ts
    - e2e/tests/personal-bots.spec.ts
    - e2e/support/chmu-agent-setup.ts
    - e2e/proof/bots-real-cell.proof.ts
    - e2e/tests/onboarding.spec.ts
decisions:
  - "MEMORY_LIMITS is imported from ../../packages/contracts/src/memory.ts, the path the spec already uses; no e2e file imports @ocw/contracts"
  - "Oversize fixtures repeat a filler to ceil(profileBytes / filler length), so they exceed the limit whatever it becomes"
  - "The with-agent case skips the interview first, so no chat of the agent's can carry the tray fog"
metrics:
  duration: "~25 min"
  completed: 2026-12-28
actuals:
  tokens: 9500
  tasks: 2
  commits: 3
---

# Phase 33 Plan 10: Browser proof for the hero and the tray fog Summary

The browser specs now cover the Phase 33 UI. A new `proactive-onboarding.spec.ts` proves the hero on desktop and phone:
one tap, Not now, reduced motion, Spanish, cap, offline and the with-agent state. `onboarding.spec.ts` proposes the ten
sections, states the 6 KB limit from `MEMORY_LIMITS.profileBytes` and proves the interview's tray fog. The four specs
that named the removed `agent-create` button now use `onboarding-start`. Plan 11 runs everything against the stack.

## What was built

- **`agent-section.spec.ts`, the no-agent test:**
  - The old sentence regex is replaced by checks on `onboarding-hero` (`data-case="create"`), "Set up my Alter" and one
    `fog-background[data-variant=hero]` inside `agent-empty`.
  - The 360-wide typed loop and the typed "Create my agent" / "Yes" creation are unchanged. Both still assert
    "Shall I create it?".
  - The ready toast matcher is now `/ is ready\. Let's start in the chat\.$/`.
  - The cap part asserts that `onboarding-start` has count 0. The review names `0723-agent-empty` and `0723-agent-cap`
    are kept.
- **`personal-bots.spec.ts`, `chmu-agent-setup.ts`, `bots-real-cell.proof.ts`:** the create control is
  `getByTestId("onboarding-start")`. The keyboard round trip, the fit checks and the first-chat URL are unchanged.
- **`onboarding.spec.ts`:**
  - `MEMORY_LIMITS` is imported and `PROFILE_KB` is derived from it.
  - `SECTIONS` gains `people`, `howYouWrite` and `whenToReachYou`, so the first test's heading check
    (`PROFILE_SECTIONS.map(heading)`) matches all ten.
  - The oversize test builds `big` from all ten sections and checks the rendered UTF-8 size against `profileBytes`.
  - Test titles, comments, the proposal sentence check, the card's size regex, the editor's "of N KB" label and its
    refusal sentence are all built from `PROFILE_KB`.
  - The save tail and the editor paste repeat their filler up to the limit, so they exceed it by construction. The
    fixed 140 and 110 repeats would have fallen below 6 KB.
- **`proactive-onboarding.spec.ts` (new, serial, 7 tests × desktop and mobile):**
  - **One tap:**
    - Checks the hero `data-case="create"` and that the hero fog has `data-motion="on"`.
    - Review screens: `0033-hero`, `0033-hero-768` (desktop only) and `0033-hero-360`.
    - Counts POST `/api/v1/agents/personal`, presses `onboarding-start` once, then checks the toast, that no "Shall I
      create it", the chat URL, "First chat" and exactly one create request.
  - **Not now:**
    - The compact link is focused.
    - After a reload the hero is still compact, with the compact sentence (`0033-hero-later`).
    - Removing the `ocw.onboardingHero.later/` keys and reloading shows the full panel again.
  - **Reduced motion:** every `.ocw-fog__layer` (at least 4) has `animationName` "none" and the panel is visible
    (`0033-hero-reduced`).
  - **Spanish:** an init script sets `navigator.language` to "es-ES". The test checks "Hola", "Preparar mi Alter",
    "Ahora no" and the section's aria-label.
  - **Cap:**
    - The POST is routed to 409 `personal_bot_limit`, at 360×640.
    - The fog goes from `on` to `off` and the hero and `agent-empty` both read `data-case="cap"`.
    - The cap sentence shows and `onboarding-start` has count 0 (`0033-hero-cap`).
  - **Offline:** the POST is aborted with `internetdisconnected`. The offline sentence is the hero's `role="alert"`, the
    CTA is enabled and the URL stays `/agent`.
  - **With an agent:** created through the API with its interview skipped. `/agent` shows `agent-today` with no
    `agent-empty`, `onboarding-hero` or `fog-background`.
- **The tray-fog case in `onboarding.spec.ts` ("the interview" describe):**
  - Reuses `interviewCell`, `freshNova` and `startTurn`.
  - While the strip runs, `[data-chat-tray] [data-testid=fog-background][data-variant=subtle]` has count 1 and is
    `aria-hidden`. `message-list` has no fog. The screen is captured as `0033-interview-fog-<tag>`.
  - After Skip: the toast shows, the strip leaves, the fog has count 0 within 2 s and the status is `skipped`.

## Verification

- `pnpm typecheck:e2e`: exit 0 after each task.
- `pnpm exec biome check e2e`: 0 errors (527 infos, all of them older than this plan).
- `playwright test --list`: 7 tests per project for `proactive-onboarding.spec.ts` (desktop and mobile), and the tray-fog
  test in both projects.
- Acceptance greps:
  - `grep -rn "agent-create" e2e`: nothing.
  - `grep -n "4 KB\|4_096" onboarding.spec.ts`: nothing.
  - "Would you like me to set one up" is absent from `agent-section.spec.ts`.
  - "Shall I create it" is still on lines 521, 542 and 576.
  - `grep -c "^test("` = 7.
  - All four `0033-hero-*` names are present.
  - `data-variant=subtle` is on line 721.
- Not run here: the specs against the real stack and the screenshot capture. Both belong to plan 11.

## Deviations from Plan

**1. [Rule 1 - Bug] The oversize fixtures did not exceed 6 KB**
- **Found during:** Task 1
- **Issue:** The card-save tail repeated its filler 140 times and the editor paste 110 times. On top of the ten-section
  card, both land below 6,144 bytes, so the refusals they assert would never happen.
- **Fix:** Both repeat `ceil(MEMORY_LIMITS.profileBytes / filler.length)` times.
- **Commit:** 4a20c50a8

**2. [Detail] Import path for `MEMORY_LIMITS`**
- The plan names `@ocw/contracts`. No e2e file imports that package; the spec already imports from
  `../../packages/contracts/src/memory.ts`. `MEMORY_LIMITS` is added to that import, which is the same module.

**3. [Detail] Review names carry the project tag**
- `reviewScreen` adds `-1440` or `-390` (for example `0033-hero-360-1440`). The tray fog uses
  `captureReview(page, "0033-interview-fog-<tag>")` so the desktop and mobile captures do not overwrite each other.
- The motion-on hero captures hold the fog still through `data-motion="off"` for the capture only (UI-SPEC,
  Accessibility and verification) and then set it back to "on". The cap test asserts the app's own `on` → `off` switch
  before any hold.

**4. [Detail] The with-agent case skips the interview**
- A new agent's interview runs in its DM, and that chat's tray carries the subtle fog by design. The test skips the
  interview through the API first, so "no fog-background" tests the hero only.

## Known Stubs

None.

## Threat Flags

None. These are test-only changes. The cap state comes from a routed response in one browser context, and screenshots
are written only when `OCW_E2E_SCREENSHOT_DIR` is set (T-33-10-01). No test was skipped, loosened or deleted, and the
typed confirmation path keeps its assertions (T-33-10-02).

## Commits

- `4a20c50a8` test(e2e): browser specs follow the onboarding hero and the 6 KB ten-section profile (33-10)
- `a9a137970` test(e2e): browser proof for the onboarding hero and the interview tray fog (33-10)

## Self-Check: PASSED

- FOUND: e2e/tests/proactive-onboarding.spec.ts
- FOUND: e2e/tests/onboarding.spec.ts, agent-section.spec.ts, personal-bots.spec.ts, chmu-agent-setup.ts,
  bots-real-cell.proof.ts
- FOUND commits: 4a20c50a8, a9a137970
