---
phase: 35-onboarding-stage-and-guided-tour
plan: "11"
subsystem: e2e
status: complete
tags: [e2e, onboarding, stage, tour, regression]
requires:
  - "35-01: GET /me tour, PUT /me/tour"
  - "35-06: /agent/<id>/welcome, onboarding-stage, stage-exit"
  - "35-07: the stage top bar"
provides:
  - "e2e/support/tour.ts: tourState(api), markTour(api, state), resetTour(userId)"
  - "The hero, Agent section, personal-bots, chmu setup and real-cell proof all expect the stage after the create"
affects: [35-05, 35-13, 35-15, the D-16..D-18 follow-up plan]
tech-stack:
  added: []
  patterns:
    - "A keyboard step on the stage waits for data-state to leave loading: the loading frame's top bar is a different tree from StageLive's"
key-files:
  created:
    - e2e/support/tour.ts
  modified:
    - e2e/tests/proactive-onboarding.spec.ts
    - e2e/tests/agent-section.spec.ts
    - e2e/tests/personal-bots.spec.ts
    - e2e/support/chmu-agent-setup.ts
    - e2e/proof/bots-real-cell.proof.ts
decisions:
  - "resetTour clears tour_state and tour_at for the user in every organization; asSuperuser refuses every database except the guarded e2e one"
  - "The chmu setup's keyboard Exit waits for the stage to settle instead of a source change: the loss of focus is a stage edge case owned by its plan, and a person cannot reach Exit within the loading frame's few hundred ms"
  - "personal-bots asserts that the URL's bot id equals the created agent's id (an added check, nothing dropped)"
metrics:
  duration: "~95 min"
  completed: "2026-12-28"
actuals:
  tokens: 4600
  tasks: 2
  commits: 3
---

# Phase 35 Plan 11: Old browser specs follow the onboarding stage Summary

The five tests that research listed expected the chat right after the create. They now expect `/agent/<id>/welcome`
and no "is ready" toast. From the stage they reach the chat the way a person does: Exit, or the interview skip in
personal-bots. Every later assertion is unchanged. Specs now have one shared tour helper, `e2e/support/tour.ts`.

## What was built

- **Hero (`proactive-onboarding.spec.ts`):** after one tap the spec checks the welcome URL, a visible
  `onboarding-stage`, `REMOVED_READY_TOAST` absent, and no "Shall I create it". Then `stage-exit`, the chat URL, "First
  chat", the toast still absent, and "one tap sends one create" kept. The header comment and the test title now
  describe the stage.
- **Agent section:** after the typed "Yes": the welcome URL, the stage, no `/ is ready\./`, `stage-exit`, the chat URL
  and "First chat". The cap case after it is unchanged.
- **personal-bots:** the dm id comes from the create response (`CreatePersonalBotResponse`). The bot id comes from
  the welcome URL and must equal `agent.id`. After `skipInterview`, the stage replaces to
  `/agent/<botId>/c/<dmId>` (the `ended` transition over the realtime `onboarding.updated`).
- **chmu setup:** the welcome URL is checked exactly. The spec waits for `data-state` to leave `loading`, focuses
  `stage-exit`, presses Enter and checks the exact chat URL. The strip skip and everything after it are unchanged.
- **Real-cell proof:** the welcome URL, `stage-exit`, then the dm id read from the chat URL as before. Type-checked
  only, not run (it needs a real cell).
- **`e2e/support/tour.ts`:**
  - `tourState(api)` parses `GET /api/v1/me` with `MeResponse` and returns `tour ?? null`.
  - `markTour(api, state)` sends `PUT /api/v1/me/tour`.
  - `resetTour(userId)` runs `asSuperuser` `update app.person_preferences set tour_state = null, tour_at = null
    where user_id = $1`.
  - It matches what 35-05-PLAN reads (`GET /me` `tour.state`). No 35-05 code had been committed when this plan ran.

## Verification

- `pnpm typecheck:e2e` (covers `e2e/proof/**`): 0 errors. `biome check` on the six files: clean.
- `bash scripts/e2e-isolated.sh e2e/tests/proactive-onboarding.spec.ts --project=desktop --project=mobile`: **15
  passed** (setup + 7 desktop + 7 mobile), 0 failed, 0 skipped.
- `bash scripts/e2e-isolated.sh e2e/tests/agent-section.spec.ts e2e/tests/personal-bots.spec.ts
  --project=desktop --project=mobile`:
  - agent-section: desktop 10/10 passed; mobile 9 passed and 1 skipped. The skip is the existing
    `test.skip(info.project.name !== "desktop", "the 1440 tracer…")` at line 157. That case is desktop-only by design
    and not touched here.
  - personal-bots: desktop 1/1, mobile 1/1 passed.
- `chmu-agent.spec.ts` only runs on its protected loopback profile. `chmuFixtures` requires 69xx origins, so it was run
  as `OCW_E2E_WEB_PORT=6989 OCW_E2E_API_PORT=6990 OCW_E2E_FAKE_PORT=6991 OCW_E2E_STORAGE_PORT=6992 bash
  scripts/e2e-isolated.sh e2e/tests/chmu-agent.spec.ts --project=desktop --project=mobile`. Result: **17 passed, 6
  failed**. The plan's scenario (`chmu-agent-setup.ts`, both tests) passes on **desktop and mobile**. The 6 failures
  are in scenarios this plan does not touch (see Deferred Issues).
- `grep -rn "Let's start in the chat" e2e/` prints two absence assertions: the hero spec's `REMOVED_READY_TOAST`
  constant (used only with `toHaveCount(0)`) and `onboarding-stage.spec.ts:103` (35-06's own, not this plan's file).
- `grep -n "/welcome"` prints at least one line in each of the proof, chmu setup, personal-bots and agent-section.

## Deviations from Plan

**1. [Rule 1 - Bug, test-side] Keyboard Exit raced the stage's loading frame**
- **Found during:** Task 2. In the first chmu run, `chmu-agent-setup.ts:42` (the chat URL after Exit by Enter) failed
  on desktop and mobile.
- **Investigation:** I ran a temporary spec with the normal reporter on the same profile. It was deleted and never
  committed. In some profiles `document.activeElement` was `null`, or `composer` at ≥ 1024, after `exit.focus()`.
  The loading frame (`onboarding-stage.tsx:211`) and `StageLive`'s frame (`:360`) are different trees. Once the
  interview is read, the focused Exit is replaced, and focus falls to `body`, or to the composer's mount autoFocus,
  which UI-SPEC § 1.5 requires.
- **Fix:** the setup waits for `onboarding-stage` to leave `data-state="loading"` before the keyboard step, as a person
  would. After that, all 11 desktop profiles had Exit focused, and the scenario passed in both projects. No source
  change. The stage's own focus loss is listed below for its owner.
- **Commit:** 2cf51e5a2

**2. [Rule 3 - Blocking] chmu-agent needs its 69xx profile.** The plan's single command runs chmu-agent on the
default 42xx/32xx stack. There every `chmuFixtures` scenario fails in under 3 ms on `assertLocalOrigins`, so it ran in
its own invocation with the ports above, as 33-11 did.

## Skip callers (D-16..D-18, for the follow-up plan)

These specs still reach a normal agent through the owner's interview skip. They were left as they are on purpose, and
no new skip dependency was added:

- `e2e/tests/personal-bots.spec.ts`: `skipInterview(samApi, botId)` (owner `POST /agents/:id/onboarding {skip}`).
  The new stage → chat check after it relies on that skip.
- `e2e/support/chmu-agent-setup.ts`: the strip's `interview-skip` button by keyboard ("decline the interview").
- `e2e/proof/bots-real-cell.proof.ts`: owner `POST /agents/:id/onboarding {skip}` right after the stage's Exit.
- Seen while reading, not changed by this plan: `e2e/support/chmu-agent-world.ts` (`startAgentWorld` skips Nova and
  Atlas) and `e2e/support/skills.ts` `skipInterview`, which many specs use.

## Deferred Issues

- **chmu-agent failures outside this plan** (the protected reporter prints no assertion text):
  - desktop `chmu-agent-actions.ts:48`: "Copy text" moved out of the ⋯ menu (33 deferred-items).
  - desktop `chmu-agent-permissions.ts:40`: the PDF card's `p[title]` (33 deferred-items).
  - mobile `chmu-agent-actions.ts` steer, `expectAgentFit` (33 deferred-items).
  - mobile `chmu-agent-records.ts` restore dialog, `expectAgentFit` (33 deferred-items). In the second run the second
    records test failed as well, at `chmu-agent-records.ts:169`.
  - mobile `chmu-agent-permissions.ts:39`, `expectAgentFit` on the file card. 33-11 recorded this as passing, so it is
    new since phase 33, but it failed in both runs here, before and after this plan's change. It does not touch the
    stage or the setup scenario.
- **Stage focus loss (owner: the stage plans, 35-06/07/13):** focus held on Exit (or any top-bar control) during the
  loading frame is lost when `StageLive` mounts, because the two frames are different trees. A real keyboard user
  rarely gets there within that window. Rendering one `StageFrame` across loading → live would fix it.

## Known Stubs

None.

## Threat Flags

None. T-35-11-01: `resetTour` goes only through `asSuperuser`, which refuses any database but `ocw_e2e` (or the CI
loopback `ocw`). T-35-11-02: no test was skipped, loosened or deleted. Each changed expectation states the stage
behaviour, and personal-bots gains a bot-id check.

## Commits

- `220c02adc` test(e2e): the hero spec follows one tap to the stage and Exit to the chat; shared tour helper (35-11)
- `2cf51e5a2` test(e2e): agent section, personal bots, the chmu setup and the real-cell proof follow the stage (35-11)

## Self-Check: PASSED

- FOUND: e2e/support/tour.ts and the five modified files
- FOUND commits: 220c02adc, 2cf51e5a2
