---
phase: 35-onboarding-stage-and-guided-tour
plan: "05"
subsystem: web
status: complete
tags: [tour, shell, drawer, popover, a11y, immersive, tracer]
requires:
  - "35-01: PUT /api/v1/me/tour, MeResponse.tour"
  - "35-03: visibleNavItems, immersiveRoute, TOUR_STEPS/TOUR_COPY/stepsFor/anchorFor, tour-model store"
provides:
  - "ShellContextValue.openMobileNav (no-op default; AppShell: setMobileOpen(true))"
  - "TourLayer (components/tour/tour.tsx), mounted once in AppShell; tourHoldsDrawer()"
  - "TourCoachmark (components/tour/tour-coachmark.tsx): popover from 768 px, bottom card below, one anatomy"
  - "useSaveTour (lib/tour-queries.ts): PUT /me/tour into queryKeys.me, retry 1, no toast"
  - "data-tour-slot in RailContent (drawer only)"
  - "user-menu-tour item (Compass, after Settings, before Sign out)"
  - "Immersive AppShell on /agent/<id>/welcome: no MobileTopBar, no RightDock"
  - "e2e/tests/guided-tour.spec.ts: phone spike + walk, desktop popover + walk"
affects: [35-08, 35-09, 35-11, 35-13]
tech-stack:
  added: []
  patterns:
    - "Layer portalled into the modal drawer's own slot so the coachmark stays focusable (no change to the drawer's modal behaviour)"
    - "Per-step container wait: rAF poll for the settled drawer slot (no data-starting/ending-style) or for the drawer's removal"
key-files:
  created:
    - apps/web/components/tour/tour.tsx
    - apps/web/components/tour/tour-coachmark.tsx
    - apps/web/lib/tour-queries.ts
    - e2e/tests/guided-tour.spec.ts
  modified:
    - apps/web/components/shell/shell-context.tsx
    - apps/web/components/shell/app-shell.tsx
    - apps/web/components/shell/app-rail.tsx
    - apps/web/components/shell/user-menu.tsx
decisions:
  - "A2 held: the coachmark inside Base UI's modal drawer takes focus; no fallback was needed"
  - "A first spotlight (anchor rect + 8 px, box-shadow scrim, ring with offset) is in tour.tsx so the steps are readable; plan 08 replaces its measuring and motion"
  - "The spec's two tests branch on the project instead of test.skip, so both projects report 0 skipped"
  - "The bottom card's entry uses Tailwind's starting: variant (@starting-style), so no globals.css keyframes were added"
metrics:
  duration: "~75 min"
  completed: 2026-12-28
actuals:
  tokens: 9800
  tasks: 3
  commits: 3
---

# Phase 35 Plan 05: Guided tour layer, phone drawer spike and immersive stage shell Summary

"Take the tour" in the user menu starts the guided tour. On a phone, steps 1 to 7 render inside the modal nav drawer, where the coachmark holds focus and passes axe. Search and Settings move to the page with the drawer closed, and Back reopens it. On desktop the coachmark is a Base UI popover beside the real rail entry. Done or Esc is stored through `PUT /me/tour`. The stage route `/agent/<id>/welcome` now renders without the phone top bar or the right dock.

## Spike result (A2)

**A2 held.** In the `mobile` project, after tapping `user-menu-tour` in the top bar:
- the drawer opens and `[data-mobile-nav] [data-tour-slot] [data-testid="tour-coachmark"]` shows with `data-step="alter"`;
- `tour-next` is focused, and Tab, Tab, Tab, Shift+Tab all keep focus inside the coachmark;
- `expectNoSeriousA11y("[data-mobile-nav]", { failOn: ["aria-hidden-focus"] })` passes;
- tapping the scrim changes neither the URL nor the drawer nor the step;
- Esc removes the coachmark and closes the drawer, and `GET /me` reads `tour.state = "skipped"`.

The drawer's modal behaviour was not changed. The only shell change is that its close requests are ignored while a tour drawer step shows (`tourHoldsDrawer`); the tour closes the drawer itself.

## What was built

- **Shell:**
  - `openMobileNav` in the context.
  - `onMobileNavChange` wraps the drawer's `onOpenChange`.
  - `<TourLayer me={me} />` is mounted once.
  - The immersive check (`immersiveRoute(pathname)`): on the stage route there is no `MobileTopBar` below 768 px and no `RightDock` at any width. The rail and `PoolAlertBanner` stay.
- **RailContent:** the root is `relative`. In the drawer only, it has an empty `data-tour-slot` (`absolute inset-0 overflow-hidden empty:hidden`, pointer events only for its children).
- **User menu:** `user-menu-tour` with the `Compass` icon, between Settings and Sign out. It is labelled from `TOUR_COPY[connectLanguage(navigator.language)]` and calls `startTour("menu")`.
- **TourLayer:**
  - On `starting`, once permissions have loaded, it dispatches `begin` with `stepsFor({ visible: visibleNavItems(can, me), hasPersonalAgent: me.personalAgents.count > 0, isDesktop, lang })`.
  - For each step it opens the drawer (drawer steps) or closes it (phone page steps). It then waits for the container (the settled drawer slot, or the drawer gone), resolves the anchor with `anchorFor`, scrolling it into view, and dispatches `drop` when the anchor is missing or the container never appears (about 2 s).
  - It portals the scrim, spotlight and coachmark into the slot or `document.body`.
  - On `done` or `skipped` it calls `useSaveTour().mutate`, closes the drawer and calls `endTour()`.
- **TourCoachmark:**
  - Anatomy: count, title, body, then Skip / Back / Next or Done. There is no Back on step 1. On the last step Skip is hidden and Done replaces Next.
  - It is `role="dialog" aria-modal="true"` with labelledby and describedby, `data-testid`, `data-step` and `data-form`.
  - Keys: Tab cycles inside it, and `keyAction` handles Esc, → and ←.
  - Card form: `fixed` in the page, `absolute` in the drawer. In the drawer, Back is icon-only with `aria-label` "Atrás" / "Back". Buttons are `h-11` below 1024 px and `h-9` from 1024 px.
  - Popover form: controlled with `modal="trap-focus"`, anchored with `side`, `sideOffset 16`, `collisionPadding 16`, `initialFocus` on the primary button, and a 12 px arrow. Only `escape-key` maps to skip; outside press and focus-out change nothing.

## Verification

- `pnpm --filter @ocw/web typecheck`: clean. `pnpm typecheck:e2e`: clean. Biome on shell, tour, tour-queries and the spec: no errors.
- `pnpm exec vitest run apps/web/components/shell apps/web/components/tour`: 8 files, 126 tests passed.
- `bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/guided-tour.spec.ts e2e/tests/mobile-drawer.spec.ts --project=mobile --project=desktop`: **6 passed, 0 failed**.
  - guided-tour: 2 tests × 2 projects, 0 skipped.
  - mobile-drawer.spec passes in mobile, so the drawer is unchanged outside a tour. Its desktop run is that spec's own pre-existing project guard.
- Immersive frame check (read-only run of 35-06's case): `onboarding-stage.spec.ts -g "the hero opens the stage"` with mobile and desktop gives 3 passed. The 390 capture shows the stage's own bar only, with no app top bar. The formal browser assertion is plan 13's.
- `git diff --stat -- apps/web/package.json pnpm-lock.yaml`: empty. No tour library and no new dependency.

## Screenshots

In `/Users/victor/.t3/userdata/attachments/ocw-35-screens/`:
- Drawer step: `0035-tour-drawer-390.png`, `-dark.png`
- Phone page step (bottom card): `0035-tour-sheet-390.png`, `-dark.png`
- Desktop popover: `0035-tour-popover-1440.png`, `-dark.png`
- Immersive stage: `0035-stage-immersive-{390,1440}{,-dark}.png`

## Deviations from Plan

1. **[Rule 2 - Correctness/UX] A first spotlight in `tour.tsx`.** Without it, the scrim dims the anchor too and a step does not show what it names. It is a minimal version: the anchor rect plus 8 px, `rounded-xl`, the `--tour-scrim` spread shadow, the ring with its offset, and re-measurement on resize and scroll. Plan 08 owns the real one (`holeFor`, clamping, the 4 px grid, a ResizeObserver, motion). The current one is not clamped, so the ring is cut at a container edge: the drawer's left edge, and the phone top bar's top edge on Search.
2. **[Test structure] No `test.skip` per project.** The phone and desktop cases are functions dispatched by project inside two tests, so both projects report 0 skipped as the acceptance asks.
3. **Task 2 needed no code beyond Task 1.** Task 1's layer already handled the drawer-to-page hand-off and Back, so its commit is the spec only.

## Coordinator decision D-16..D-18 (received mid-plan)

Nothing here builds a skip-to-chat path. The tour's Skip only ends the tour. The spec still reaches a finished interview through `skipInterview` (the owner's skip route) in `samWithAgent()`, because no shared seed helper exists yet. **Hand-off:** when the server refuses an owner skip (`interview_required`), replace that one line with the shared e2e helper that seeds the onboarding state in the ephemeral database. Otherwise, with D-17, `/agent` would land on the immersive stage, which has no user menu.

## Hand-offs

- **35-08:**
  - Replace `Spotlight` in `tour.tsx` with `holeFor`.
  - Add the card's top placement (`cardPlacement`), the end `role="status"`, `finalFocus` to the launcher, browser Back as skip, the navigate-to-`/agent` re-run and the cross-768 re-render.
  - The layer exposes `data-testid="tour-layer"`, `tour-scrim` and `tour-spotlight`.
  - The coachmark exposes `tour-next`, `tour-back`, `tour-skip`, `tour-done` and `data-form`.
- **35-09 and 35-11:** start the tour with `startTour("auto" | "toast")`. The layer resolves everything else.
- **35-13:** the immersive frame assertion: on the stage, the phone shows no `mobile-nav-trigger`.

## Known Stubs

None.

## Threat Flags

None. T-35-05-01: the scrim swallows pointer events, and the spec taps it in both projects. T-35-05-02: steps come from `stepsFor(visibleNavItems)`, and missing anchors are dropped. T-35-05-03: Esc skips from every step, and the drawer's close is ignored only while a drawer step shows.

## Commits

- `5326edfba` feat(web): the guided tour starts from the user menu with its phone steps inside the nav drawer (35-05)
- `1cc1d7aa4` test(e2e): the tour walks between the drawer and the page on a phone and as a popover on desktop (35-05)
- `c9bf3b030` feat(web): the onboarding stage route is immersive: no phone top bar, no right dock (35-05)

## Self-Check: PASSED

- FOUND: apps/web/components/tour/tour.tsx, tour-coachmark.tsx, apps/web/lib/tour-queries.ts, e2e/tests/guided-tour.spec.ts
- FOUND commits: 5326edfba, 1cc1d7aa4, c9bf3b030
