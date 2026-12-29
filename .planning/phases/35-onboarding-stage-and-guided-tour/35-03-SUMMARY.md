---
phase: 35-onboarding-stage-and-guided-tour
plan: "03"
subsystem: web
status: complete
tags: [tour, nav, onboarding, zustand]
requires: []
provides:
  - "visibleNavItems(can, me, { secondary, items }) — the one nav visibility rule (rail, drawer, tour)"
  - "immersiveRoute(pathname) — true only for /agent/<id>/welcome"
  - "TOUR_STEPS, TOUR_COPY (es/en), stepsFor, anchorFor in components/tour/tour-steps.ts"
  - "tourReducer, keyAction, useTour, startTour, dispatchTour, endTour, IDLE_TOUR in components/tour/tour-model.ts"
affects: [35-05, 35-08]
tech-stack:
  added: []
  patterns: ["pure reducer + zustand store with plain exported functions (composer-prefill pattern)"]
key-files:
  created:
    - apps/web/components/tour/tour-steps.ts
    - apps/web/components/tour/tour-steps.test.ts
    - apps/web/components/tour/tour-model.ts
    - apps/web/components/tour/tour-model.test.ts
  modified:
    - apps/web/components/shell/nav.ts
    - apps/web/components/shell/nav.test.ts
    - apps/web/components/shell/nav-list.tsx
decisions:
  - "Each resolved step carries `anchors` (best first) as well as `anchor`; anchorFor returns the first present one, so Pending/Docs fall back from the Agent section to the rail entry off agent routes."
  - "stepsFor takes `lang: ConnectLanguage` because it returns resolved title/body."
  - "visibleNavItems takes an optional `items` (default NAV_ITEMS) so the `visible` rule can be tested without editing NAV_ITEMS."
  - "Settings step desktop side is `right` (UI-SPEC says right / top; below 768 the coachmark is a bottom card, so no side applies)."
metrics:
  duration: "~15 min"
  completed: 2026-12-28
actuals:
  tokens: 9200
  tasks: 2
  commits: 2
---

# Phase 35 Plan 03: One nav rule, tour catalog and tour state machine Summary

NavList now filters through the exported `visibleNavItems`, which is also what the tour's `stepsFor` reads. The nine UI-SPEC § 5 steps are a fixed ES/EN catalog with anchors, sides and phone drawer flags. A pure tour reducer and an in-memory zustand store let any surface start the tour, and `immersiveRoute` provides the stage's full-screen check.

## What was built

- **nav.ts**
  - `visibleNavItems` is NavList's former inline predicate, copied without change. A test compares it with that predicate for every permission set and for the secondary group.
  - `immersiveRoute` matches `/^\/agent\/[^/]+\/welcome$/`.
- **nav-list.tsx**: `const items = visibleNavItems(can, me, { secondary })`. Nothing else changed, and the rendered nav is the same.
- **tour-steps.ts**
  - `TourStepId` and `TOUR_STEPS`: desktop and phone anchors, side, `phoneDrawer` (true for steps 1-7).
  - `TOUR_COPY.es/en` holds every step string word for word plus the tour strings: count, buttons, statuses, "Ver tutorial" / "Take the tour".
  - `stepsFor({ visible, hasPersonalAgent, isDesktop, lang })` and `anchorFor(step, present)`.
  - Tools anchors `workspace-tools` only when there are more than one tool item, otherwise `nav-skills` when Skills is the only tool item, otherwise the step is dropped. No step ever anchors `agent-more-tools`.
- **tour-model.ts**
  - `TourOrigin`, `TourRun`, `TourAction` and `tourReducer`: start, begin, next, back, skip, drop.
  - `keyAction` maps → / ← / Esc to next / back / skip.
  - `useTour` with `startTour(origin)`, which is ignored while a tour is starting or running, plus `dispatchTour` and `endTour`.
  - Nothing is persisted, and the file never uses localStorage or sessionStorage.

## Hand-offs for later plans

- **05 (layer):**
  - After `startTour`, call `dispatchTour({ type: "begin", steps: stepsFor(...) })` with `visible = visibleNavItems(can, me)`.
  - When a step is reached, call `anchorFor(step, present)`. Null means `dispatchTour({ type: "drop", id })`.
  - Fill `{shortcut}` in the desktop search body with `RailSearchButton`'s rule: `/Mac|iPhone|iPad/` gives ⌘K, anything else Ctrl+K.
  - `begin([])` goes straight to `done`.
  - Both `done` and `skipped` are terminal. Save the outcome with `PUT /me/tour`, then call `endTour()`.
- **The count:** "{n} de {N}" is filled by the caller from `run.index + 1` and `run.steps.length`.

## Verification

- RED observed for both tasks before implementation: `visibleNavItems is not a function`, the missing tour modules, and the failing `immersiveRoute` case.
- `pnpm exec vitest run apps/web/components/tour apps/web/components/shell/nav.test.ts`: 3 files, 58 tests pass. The whole `components/shell` + `components/tour` folders: 8 files, 126 tests pass.
- `pnpm exec biome check apps/web/components/shell apps/web/components/tour`: clean.
- `pnpm --filter @ocw/web typecheck`: no errors in this plan's files. The only errors are in parallel executors' RED test files: `components/agent/onboarding/stage/stage-model.test.ts`, `lib/tour-handover.test.ts`, and earlier `components/chat/use-direct-chat-send.test.ts`. They are not owned here and were left untouched.

## Deviations from Plan

None in behaviour. There are small additive API choices, listed in the frontmatter `decisions`: an `anchors` list on each step, a `lang` parameter on `stepsFor`, and an `items` option on `visibleNavItems`.

## Known Stubs

None.

## Self-Check: PASSED

- FOUND: apps/web/components/tour/tour-steps.ts, tour-steps.test.ts, tour-model.ts, tour-model.test.ts
- FOUND: f333797a7 (Task 1), 3d8900293 (Task 2)
