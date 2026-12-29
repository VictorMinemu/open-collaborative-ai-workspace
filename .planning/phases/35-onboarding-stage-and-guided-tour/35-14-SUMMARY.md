---
phase: 35-onboarding-stage-and-guided-tour
plan: "14"
subsystem: e2e
status: complete
tags: [e2e, tour, a11y, keyboard, reduced-motion, i18n, module-access, D-16]
requires:
  - "35-05 / 35-08: TourLayer, TourCoachmark, the tour spec's drawer and popover cases"
  - "35-11: e2e/support/tour.ts (tourState, resetTour)"
  - "35-16: freshPersonalAgent ends the interview by default; endInterview(agentId, status)"
provides:
  - "e2e/tests/guided-tour.spec.ts: the tour review (axe per step, 0035-tour-* screenshots, keyboard, reduced motion) and what each person sees (7/9 steps, dropped anchors, earlier finishers, Spanish, 768 crossing)"
affects: [35-13, 35-15]
tech-stack:
  added: []
  patterns:
    - "A missing anchor is simulated in the page: a MutationObserver renames the anchors' data-testid, now and on every re-render"
    - "Clicks in the tour helpers are bounded (15 s), so an inert leaving card fails with a location instead of hanging until the test timeout"
key-files:
  created: []
  modified:
    - e2e/tests/guided-tour.spec.ts
decisions:
  - "The missing-anchor case starts on /agent and hides the Pending and Docs anchors in the page, because a menu re-run from /chat goes to /agent first (35-08's rule), where the anchors exist"
  - "Step 1's count is true when it shows (1 of N, nothing dropped yet); from the step after the drops every count is n of the shown length, and the last reads N of N"
  - "The menu screenshot is taken in a Spanish browser so it shows 'Ver tutorial'; the step screenshots stay in English like the earlier 0035-tour-* files"
  - "The 768 crossing runs in both projects (no skip): desktop 1440 → 700 → 1440, phone 390 → 1024 → 390"
metrics:
  duration: "~3 h wall time (most of it waiting for the shared e2e lock)"
  completed: "2026-12-29"
actuals:
  tokens: 12500
  tasks: 3
  commits: 4
---

# Phase 35 Plan 14: Guided tour browser review Summary

The guided tour now has a full browser review on desktop and phone. It checks every step with axe in both themes,
saves the `0035-tour-*` screenshots, walks the whole keyboard path, verifies reduced motion, filters steps by what
the person can open, drops missing anchors, never starts by itself for earlier finishers, shows Spanish copy and
keeps the same step across 768 px. The owner-skip route is gone from the spec (D-16).

## What was built

- **D-16 fix:** `samWithAgent()` no longer imports or calls `skipInterview`. The agent comes from
  `freshPersonalAgent` (35-16 ends the interview by default). `grep -c "skipInterview\|action: \"skip\""` prints 0.
- **review / first step (tracer):** the user menu open in a Spanish browser ("Ver tutorial"), axe on the open menu,
  saved as `0035-tour-menu-360` (phone) and `-1440` (desktop). Step 1 runs inside the drawer on a phone and as the
  popover on desktop. It goes through `reviewScreen` (`root` body, `touch` the coachmark) as `0035-tour-alter-390` /
  `-1440`, and on a phone again at 360×780 as `0035-tour-alter-360`.
- **review / every step:** Next through all steps. On each step: `screenChecks` in light and dark, the count reads
  "n of N", the primary button has focus, Back shows only after step 1, and the form is card on a phone and popover
  on desktop. Tools and Settings are saved at 390/1440 and at 360. No step repeats, and the tour ends on Settings
  with Done storing `done`.
- **review / keyboard:** Tab and Shift+Tab ten times each stay inside the coachmark, and inside the drawer on a
  phone. ← does nothing on step 1, and → / ← move one step. → reaches the last step, which shows Done and no Skip.
  Enter on Done stores `done` and focus returns to the user menu. A re-run followed by Escape stores `skipped` and
  focus returns again.
- **review / reduced motion:** a context with `reducedMotion: "reduce"`. Right after step 1 appears and right after
  every Next (including the drawer → page hand-over on a phone), `getAnimations({ subtree: true })` on the
  coachmark, the spotlight and the scrim is empty.
- **what each person sees** (member Tia, created by the spec; deny rules kept in a list and deleted in an `afterAll`,
  which also runs after a failure):
  - `work_zone` and `mini_apps` denied with the catalog's rows: "1 of 7", seven steps with no `work-zone` or
    `mini-apps`, and the last reads "7 of 7". With the rules removed: "1 of 9", the nine step ids in order, and the
    last reads "9 of 9".
  - Missing anchors: `agent-entry-approvals`, `nav-approvals`, `agent-entry-files` and `nav-memory` are renamed in
    the page. Pending and Docs are dropped when reached, Next from step 1 lands on Tools, the total shrinks by
    exactly 2, and the last step reads "N of N".
  - Earlier finisher (member Eri): the agent is created with `{ interview: "running" }`, then
    `endInterview(id, "done")` and `resetTour`. On `/agent`, the agent's DM and `/chat`, no coachmark appears within
    3 s, nor after a reload, and `tourState` stays null. The user menu still starts the tour, and Skip sends
    `PUT /api/v1/me/tour` with `{ state: "skipped" }`, which reads back as `skipped`.
  - Spanish (`es-ES`): "Ver tutorial", "Tu Alter", "1 de N", Siguiente, Saltar tutorial, Atrás, the last step
    "Tu cuenta y ajustes" with Listo and no Skip, no English button text, and "Tutorial terminado." at the end.
  - 768 crossing: at step 2, resize to the other form. The same step id and count show, Next keeps focus, and on
    desktop the card sits in the drawer. Then resize back.

## Verification

- `pnpm typecheck:e2e`: clean. `npx biome check e2e/tests/guided-tour.spec.ts`: clean. Both were also run on each
  task's intermediate version before its commit.
- Final run (`scripts/e2e-isolated.sh e2e/tests/guided-tour.spec.ts e2e/tests/module-gating.spec.ts
  --project=desktop --project=mobile`, through the thread's lock, `OCW_E2E_SCREENSHOT_DIR` set): **33 passed,
  2 failed, 2 did not run (3.8 min)**.
  - guided-tour: **desktop 12/12, mobile 12/12 passed, 0 skipped**.
  - module-gating: 4 passed per project. "Bots off: bot DMs leave every list…" (line 388) failed on both projects,
    and its serial follow-up did not run. That failure is not caused by this plan (see Deferred Issues).
- Earlier runs: run 2 (guided-tour only) found the missing-anchor count assertion wrong (step 1 read "1 of 9"
  before any drop, which is correct behaviour) and it was fixed. In run 3 the 7/9 case timed out once on desktop
  under load, after passing in run 2. The cause was an unbounded click, so the tour helpers' clicks are now bounded
  (15 s). Run 4 passed it on both projects.
- Screenshots (outside the repo, `/Users/victor/.t3/userdata/attachments/ocw-35-screens`):
  `ls | grep -c "^0035-tour-alter-\|^0035-tour-menu-"` → 10, `ls | grep -c "^0035-tour-tools-\|^0035-tour-settings-"`
  → 12. `git status --porcelain -- '*.png'` prints nothing.
- Not run, per the coordinator rules: `pnpm verify` (any form) and `pnpm guard` (left for the end of the phase).

## Deviations from Plan

1. **[Spec rule made concrete] The missing-anchor case does not start from `/chat`.** A menu re-run from `/chat`
   goes to `/agent` first (35-08: a step pointing at `agent-entry-*` needs the Agent home), and on `/agent` the
   anchors exist. The case instead starts on `/agent` and renames the four anchors in the page with a
   MutationObserver, so each step is dropped when reached. The re-run's trip to `/agent` is already pinned by
   "a re-run from Settings starts on /agent at step 1".
2. **[Rule 1 - test bug] Count assertion after a drop.** Step 1 shows "1 of N" before anything is dropped, which is
   true at that moment. The assertion now checks step 1 against the starting total and every later step against the
   shown length.
3. **[Rule 3 - blocking] Bounded clicks in `next()` and `takeTheTour()`.** Playwright's default action timeout is
   infinite here, so a click on an inert card hung until the 300 s test timeout with no location.
4. **Menu screenshot language.** "the user menu with 'Ver tutorial'" needs a Spanish browser, so the menu shot uses
   an `es-ES` context. The step screenshots stay English.
5. **Commits per task from one file.** All three tasks edit the same file, so they were written together, verified
   together, and then committed as three intermediate versions. Each version passed biome and typecheck. The last
   commit is byte-identical to the tested file.

## Deferred Issues

- **`module-gating.spec.ts:388` "Bots off: …" fails at its own `turnOn` (`delete rule <id>` not ok, line 53, called
  from line 503), on desktop and mobile.** It reproduced three times: twice with this spec in the same run, and once
  with module-gating alone on desktop (`5 passed, 1 failed, 1 did not run`). The tour spec only deletes rule ids it
  created for its own member (Tia). The cause is outside this plan (module-gating or the permission-rules route).
  Its owner should look at it.
- **Visual note for the tour owner (35-08/35-13), not a test failure:** in dark mode at 1440, the Tools step's
  spotlight (anchor + 8 px) covers about half of the Skills row under it (`0035-tour-tools-1440-dark.png`), and the
  scrim barely shows over the dark page. Both are product styling, not this plan's file.

## Known Stubs

None.

## Threat Flags

None. The spec writes per-user deny rows only for its own member and removes them in an `afterAll` (T-35-14-02).
Screenshots go only to the folder outside the repo (T-35-14-03).

## Proposed text for the coordinator

- docs/STATUS.md (phase 35 line): "35-14: guided tour browser review on desktop and phone: axe on every step in both
  themes, keyboard and focus, reduced motion, 7/9 steps by module access, dropped anchors, no auto-start for earlier
  finishers, Spanish, 768 crossing (guided-tour 12/12 per project)."

## Self-Check: PASSED

- e2e/tests/guided-tour.spec.ts: FOUND
- dbf3cd462, 305c50e34, 0045f5f7c: FOUND in git log
