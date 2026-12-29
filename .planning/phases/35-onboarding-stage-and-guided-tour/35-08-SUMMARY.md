---
phase: 35-onboarding-stage-and-guided-tour
plan: "08"
subsystem: web
status: complete
tags: [tour, spotlight, a11y, motion, forced-colors, tracer]
requires:
  - "35-03: TOUR_STEPS / TOUR_COPY / stepsFor / anchorFor, the tour-model store (drop, origin)"
  - "35-05: TourLayer, TourCoachmark, the drawer slot, user-menu-tour, guided-tour.spec"
provides:
  - "spotlight.ts: holeFor(rect, viewport, pad = 8), cardPlacement(hole, cardHeight, viewport), RING_REACH"
  - "TourLayer: spotlight on the 4 px grid, scroll-into-view + scrollend/400 ms, anchor re-check and drop, motion, forced colours"
  - "TourLayer: sr-only role=status `tour-status`, focus return by origin, popstate = skip, re-run via /agent, cross-768 re-render"
  - "TourCoachmark props: placement (bottom | top), entrance (slide | fade), leaving, onHeight; data-placement"
affects: [35-09, 35-11, 35-13]
tech-stack:
  added: []
  patterns:
    - "A veil (the scrim colour, opacity only) fades in while the spotlight fades out between steps, so the dim never lifts"
    - "Step effect keyed by id and form; the step object and the shell's drawer callbacks read through refs"
key-files:
  created:
    - apps/web/components/tour/spotlight.ts
    - apps/web/components/tour/spotlight.test.ts
    - apps/web/components/tour/tour-coachmark.test.tsx
  modified:
    - apps/web/components/tour/tour.tsx
    - apps/web/components/tour/tour-coachmark.tsx
    - e2e/tests/guided-tour.spec.ts
decisions:
  - "The hole is kept RING_REACH (4 px: 2 px ring + 2 px offset) inside its container, so the drawer's left edge and the top bar's top edge no longer cut the ring (35-05 hand-off)"
  - "Re-run rule made concrete: a menu re-run goes to /agent when a step points at the Agent section's own entries (agent-entry-*), or when the page shows none of the steps' anchors; never when the tour has no Agent step"
  - "A step whose anchor is already fully in view opens at once; scrollend / 400 ms is waited for only when a scroll was needed"
metrics:
  duration: "~70 min (about half waiting for the shared e2e lock)"
  completed: 2026-12-28
actuals:
  tokens: 9500
  tasks: 3
  commits: 3
---

# Phase 35 Plan 08: Spotlight, scroll, placement, motion, end status and re-run Summary

Each tour step now cuts the spotlight around the real element. The hole is the anchor plus 8 px, snapped to the 4 px grid and kept 4 px inside its container, so the ring is never cut at the drawer's edge or at the top bar. The spotlight follows its anchor on resize, scroll and layout changes, and moves by `transform` only. Before a step shows, its anchor is scrolled into view, then checked again; a missing anchor drops the step and the count drops with it. On a phone the card moves to the top when it would cover the anchor. Steps cross-fade, the first card slides in, nothing moves under reduced motion, and forced colours keep a 2 px CanvasText outline. When the tour ends, a status line says how, focus returns to the launcher, browser Back skips, a re-run from Settings goes to `/agent` first, and crossing 768 px re-renders the same step in the other form.

## What was built

- **`spotlight.ts`** (pure):
  - `holeFor(rect, viewport, pad = 8)`: grows the rect by `pad`, floors and ceils the edges to the 4 px grid, then clamps them to `[4, size − 4]` (the bounds are also on the grid). It returns null for a zero-size rect or one wholly outside.
  - `cardPlacement(hole, cardHeight, viewport)`: returns `top` when `hole.y + hole.height > viewport.height − cardHeight`, otherwise `bottom`.
- **Measuring (`useHole`):** the measure runs synchronously in a layout effect, then once per rAF. It is triggered by a `ResizeObserver` on the anchor and on the container (the drawer slot, or `<html>` in the page), plus capture `scroll` and `resize` listeners. Coordinates are relative to the container: the slot's box in the drawer, `clientWidth/Height` in the page.
- **Step flow:**
  1. The last step fades out over 150 ms (skipped under reduced motion).
  2. The drawer opens or closes. A layer from the other container is removed first, so it never dims the drawer's motion.
  3. The layer waits for the container (about 2 s) and the anchor (about 0.5 s), else the step is dropped.
  4. If the anchor is clipped by the viewport or a scrolling ancestor, it gets `scrollIntoView({ block: "nearest", smooth | auto })`. The step waits for `scrollend` (a capture listener on the document) or 400 ms, then checks the anchor again and drops the step if it has gone.
  5. The step shows.
- **Motion (UI-SPEC § 4.5), all `motion-safe:` and opacity or translate only:**
  - The scrim fades in over 200 ms through `starting:`.
  - Between steps, the spotlight fades out over 150 ms ease-in while a veil in the scrim colour fades in, so the page never flashes undimmed. Both reverse over 200 ms ease-out.
  - The popover enters with `translate-y-1` → 0.
  - The card slides from its edge (300 ms, `cubic-bezier(0.2,0,0,1)`) on its first appearance in a container, and fades in on later steps there.
  - While it is leaving, the coachmark is `inert`, `opacity-0` and ignores actions.
  - The veil is `forced-colors:hidden`. The spotlight gets `forced-colors:outline-2 outline-solid outline-[color:CanvasText]`.
- **Card (`TourCoachmark`):**
  - `placement` sets `top-0 rounded-b-3xl border-b pt-[max(20px,env(safe-area-inset-top))]` or the bottom form, and exposes `data-placement`.
  - `onHeight` reports the card's height through a ResizeObserver. Until the first report, the layer assumes 45% of the container, so the first frame never covers the anchor.
- **End (UI-SPEC § 4.4):**
  - The layer saves the outcome, closes the drawer and returns to idle.
  - Once the drawer has gone (its outside is inert while it shows), the persistent sr-only `role="status"` (`data-testid="tour-status"`) receives `TOUR_COPY.endStatus` or `skipStatus`.
  - Focus then goes to the visible `user-menu` trigger for `menu`, or to the composer's textarea for `auto` and `toast`. If neither is there, the active element is blurred.
  - The status is cleared when the next tour begins.
- **Browser Back:** a `popstate` while the tour is running dispatches `skip`.
- **Re-run:**
  - Applies to `menu` origin only, outside `/agent` and `/agent/*`.
  - When the tour should go to `/agent` (see Decisions), the layer calls `router.push("/agent")` and begins once the path matches and, from 768 px, the steps' `agent-entry-*` anchors render (about 5 s at most, then it begins anyway).
  - This is decided once per run, so the `pathname` change does not repeat it.
- **Cross-768:** the current step is re-resolved with `stepsFor` for the new viewport, matched by id. The step effect is keyed by id and form, so the same step re-renders as a popover or a card with the run's count and index. `tourHoldsDrawer()` now reads a flag set by the step effect instead of the stored step's `drawer`, which is stale after a resize.

## Verification

| Check | Result |
| --- | --- |
| `pnpm exec vitest run apps/web/components/tour` | 5 files, **47 passed** (spotlight 9, coachmark anatomy 9, and the plan-03 model and steps) |
| RED first | spotlight.test failed while the module was missing. tour-coachmark.test had 3 cases failing: placement, top variant, motion/leaving |
| `pnpm --filter @ocw/web typecheck` | clean |
| `pnpm exec biome check apps/web/components/tour e2e/tests/guided-tour.spec.ts` | clean |
| `bash scripts/e2e-isolated.sh e2e/tests/guided-tour.spec.ts --project=desktop --project=mobile` | Task 1: 5 passed (setup + 2×2). Final: **7 passed, 0 failed, 0 skipped** (setup + 3 tests × 2 projects) |
| `grep -n "transition-\[width\|transition-\[height\|transition-all"` on tour.tsx and tour-coachmark.tsx | nothing |
| `git diff --stat -- apps/web/package.json pnpm-lock.yaml` | empty: no tour library, no dependency (D-12) |

**New spec cases:**
- The spotlight sits around `nav-agent` (± 4 px, clamped 4 px inside the viewport) in the phone drawer and in the desktop popover, and again after a resize to 1280 × 800.
- After Esc, the status reads "Tour skipped. You can take it again from your user menu." and the user-menu trigger has focus, on both projects. After Done, it reads "Tour finished."
- A re-run from `/settings/profile` lands on `/agent` at "1 of N" with the spotlight on `nav-agent`. `page.goBack()` then ends the tour, returns to `/settings/profile`, stores `skipped` and announces it, on both projects.

**Not run** (coordinator rules): `pnpm verify` and `pnpm guard`; `pnpm guard` runs once at the end of the phase. `pnpm typecheck:e2e` currently fails only in `e2e/support/interview-seed.test.ts` (`expireInterview`), another plan's file in progress; guided-tour.spec has no errors.

## Screenshots

Captured again in `/Users/victor/.t3/userdata/attachments/ocw-35-screens/` by the final run (light and dark). The ring that 35-05 left clipped now shows in full:
- `0035-tour-drawer-390.png` and `-dark.png`: drawer step 1. The ring around "My Alter" stays inside the drawer's left edge.
- `0035-tour-sheet-390.png` and `-dark.png`: the Search page step. The ring around the top-bar search button stays inside the top edge.
- `0035-tour-popover-1440.png` and `-dark.png`: the desktop popover beside the rail entry, with the ring whole.

## Deviations from Plan

1. **[Rule 1 - Bug] The ring was clipped at container edges (35-05 hand-off).** Clamping to the viewport alone keeps the ring at −4..0 px, where `overflow-hidden` still cuts it. The hole is therefore clamped `RING_REACH` (4 px) inside. As a result, the plan's example `holeFor({ x: 10, … })` gives x = 4, not 0; the test states this.
2. **[Rule 1 - Bug] `tourHoldsDrawer` read the stored step's `drawer`,** which is wrong after a mid-tour resize. It now reads a module flag set by the step effect.
3. **[Rule 2 - UX] A veil between steps.** A literal fade of the spotlight would lift the dim on every step, since the dim is the spotlight's own shadow. The veil keeps it with opacity-only transitions.
4. **[Spec rule made concrete] Re-run navigation.** On `/settings/profile` the desktop rail still shows `nav-agent`, so "none of the steps' anchors" never held there. The rule is now: go to `/agent` when a step uses the Agent section's own entries, or when no step anchor is on the page (see Decisions).
5. **[Scope of tasks] `cardPlacement` and its tests landed in Task 1's commit,** and Task 3's layer code landed in Task 2's commit, because both tasks rewrote the same `tour.tsx`. Task 3's commit is the spec. Every case was observed failing before the code it covers.
6. **Popover anatomy is not in the static test.** Base UI's portal renders nothing on the server. The popover shares `CoachmarkBody`, and the e2e spec proves its name, `aria-modal` and focus.

## Hand-offs

- **35-09 / 35-11:** `startTour("auto" | "toast")` now returns focus to `[data-testid="composer"]` (its textarea) at the end. Keep that test id on the chat composer.
- **35-13:** the status line is `[data-testid="tour-status"]`, and the card exposes `data-placement`.
- **35-14:** `skipInterview` in `samWithAgent()` is still the plan-05 line (D-16 prohibition respected). Swap it for `endInterview` when plan 16's helpers land.

## Known Stubs

None.

## Threat Flags

None. T-35-08-01: the transparent scrim still catches every pointer event (the plan-05 tap cases pass), and a leaving coachmark is `inert`. T-35-08-02: a dropped step is removed before render, and the count comes from `run.steps.length`.

## Commits

- `ad07f9347` feat(web): the tour's spotlight cuts out the real element on the 4 px grid and follows it (35-08)
- `38c550993` feat(web): tour steps scroll into view, drop missing anchors, keep the card clear and move only by opacity and translate (35-08)
- `bf79e0e54` test(e2e): the tour announces its end, returns focus to the user menu, ends on Back and re-runs from Settings on /agent (35-08)

## Proposed text for the coordinator

None: this plan adds nothing that AGENTS.md, STATUS.md, STATE.md or ROADMAP.md should carry beyond the phase's own row.

## Self-Check: PASSED

- FOUND: apps/web/components/tour/spotlight.ts, spotlight.test.ts, tour-coachmark.test.tsx, tour.tsx, tour-coachmark.tsx, e2e/tests/guided-tour.spec.ts
- FOUND commits: ad07f9347, 38c550993, bf79e0e54
