---
phase: 34-personal-whatsapp-for-alter
plan: "04"
subsystem: web
status: complete
tags: [whatsapp, copy, contrast, fog, qr, ui-foundations]
requires: []
provides:
  - "PERSONAL_WA_COPY[lang][key] + fill() (apps/web/components/messaging/personal-copy.ts)"
  - "PairQr / watchQr / cancelPair / pairStep by basePath (apps/web/components/messaging/pair-qr.tsx)"
  - "FogBackground variant band + --fog-band token"
affects: [34-14, 34-17, 34-18]
tech-stack:
  added: []
  patterns:
    - "typed ES/EN copy record (EN as const, ES typed by its keys), as in CONNECT_COPY"
    - "QR lifecycle as a pure watchQr() with injectable window/document targets, tested in node with fake timers"
key-files:
  created:
    - apps/web/components/messaging/personal-copy.ts
    - apps/web/components/messaging/personal-copy.test.ts
    - apps/web/components/messaging/personal/personal-contrast.test.ts
    - apps/web/components/messaging/pair-qr.tsx
  modified:
    - apps/web/app/globals.css
    - apps/web/components/agent/onboarding/fog-background.tsx
    - apps/web/components/agent/onboarding/fog-background.test.tsx
    - apps/web/components/messaging/whatsapp.tsx
    - apps/web/components/messaging/whatsapp.test.tsx
decisions:
  - "Fog budget: the test now checks 33's block (without the band) at 3,072 B or less and the band rules at 614 B or less, as the 34 UI-SPEC allows (the band adds up to 0.6 KB). Measured: 3,065 + 520 = 3,585 B."
  - "LocalCode and usableFrame move into pair-qr.tsx and are re-exported from whatsapp.tsx, so existing imports still work and no import cycle is created."
  - "PairQr takes a caller-mapped PairStatus (linked, pairing, stale, lost or waiting) plus a render prop. The org dialog's mapping (orgPairStatus) reuses shouldCancelPair, so its leave rules match the old effect."
metrics:
  duration: "~40 min"
  completed: 2026-12-28
actuals:
  tokens: 19000
  tasks: 2
  commits: 3
---

# Phase 34 Plan 04: Web foundations for personal WhatsApp Summary

This plan adds the ES/EN copy for the personal WhatsApp screens and a contrast test that recomputes the UI-SPEC table from the real tokens. It also adds a static `band` fog variant (520 B) for the link card. The org QR polling moves into a shared `PairQr({ basePath })`, and the org dialog behaves exactly as before.

## What was built

- **`personal-copy.ts`**: `PERSONAL_WA_COPY.es/.en` holds every string of the UI-SPEC Copywriting Contract, about 230 keys per language. Keys are grouped as `card.`, `flow.`, `picker.`, `page.`, `followUps.`, `send.`, `admin.` and `risk.`. The fixed D-06 copy is in `risk.unofficial`, `risk.privacy` and `risk.admin`. `fill()` replaces only the `{name}` tokens it is given and never re-reads a filled value as a template.
- **`personal-copy.test.ts`**: checks that both languages have the same keys and the same placeholders and that no value is empty. Values must contain no `!`/`¡`, no double space and no run of 7 or more digits. Every D-06 point is checked in both languages, and the key strings are checked word for word.
- **`personal/personal-contrast.test.ts`**: a pure oklch → sRGB proof using the `fog-contrast.test.ts` maths. App tokens come from `globals.css` and pill colours from the pinned Tailwind `theme.css`. All 13 UI-SPEC rows pass in light and dark: text ≥ 4.5:1, checked-control and focus-ring rows ≥ 3:1. Each row is also held within 0.06 of its recorded value, so the table and the tokens cannot drift apart unnoticed.
- **Band fog**: `--fog-band` is 0.55 in `:root` and 0.6 in `.dark`. The `.ocw-fog[data-variant="band"]` rules hold the bottom mask, the token opacity and the three clouds with the § 1.2 geometry. They also set `bottom: auto`, so the blue cloud's default `bottom` does not fight the band's `top`. There is no filter or backdrop-filter, forced colours hide the band through the existing rule, and `fog-motion.test.ts` passes unchanged. `FogBackground`'s `variant` now accepts `"band"`, which renders three clouds.
- **`pair-qr.tsx`**: contains the moved `CodeDialog` logic:
  - `watchQr` runs the 1 s poll of `{basePath}/qr`, paints fresh frames only and drops each one at its expiry. It hides on blur, pagehide, visibilitychange, the deadline and a failed read.
  - `cancelPair(basePath, pair)` cancels through `{basePath}/pair/cancel`.
  - `pairStep` holds the leave rules.
  - `PairQr` holds the frame state, the completion, "seen pairing" and ended refs, and the render prop.
- **`whatsapp.tsx`**: `CodeDialog` now renders `PairQr` with `accountPath(account.id)`. Its copy, markup order, Cancel and close behaviour are unchanged, and the unmount cancel uses the same route.

## Verification

- `pnpm exec vitest run` on the two Task 1 suites: 41 passed.
- `pnpm exec vitest run` on `fog-background.test.tsx`, `fog-motion.test.ts` and `whatsapp.test.tsx`: 39 passed. The whatsapp suite passed before the move (19 tests across the three files) and again after.
- `pnpm exec vitest run apps/web/components/messaging apps/web/components/agent/onboarding`: 20 files and 169 tests passed.
- `pnpm --filter @ocw/web typecheck` passed, and `biome check` reports no errors on the touched files.
- RED observed first: the copy suite failed because the module was missing. The band CSS tests failed because the token and rules were missing. The whatsapp suite failed because `pair-qr` was missing.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] Two UI-SPEC contrast numbers do not match the tokens**
- **Found during:** Task 1.
- **Issue:** the UI-SPEC records 5.02 for dark `--destructive-foreground` on `--destructive`; the tokens measure 4.94, still above 4.5. The prose gives the dark checked-control contrast as 5.26, but that is `--primary-text`. A checked control paints the `--primary` fill, which measures 3.85, still above 3.
- **Fix:** the test records the measured values and a comment names the UI-SPEC figure. No token changed and no threshold was lowered.
- **Files:** `apps/web/components/messaging/personal/personal-contrast.test.ts`
- **Commit:** 2d5a53b6b

**2. [Rule 3 - Blocking] The fog budget could not fit the band**
- **Found during:** Task 2.
- **Issue:** 33's block was at 3,065 of 3,072 B, so the band could not fit.
- **Fix:** the 34 UI-SPEC explicitly allows a band of 0.6 KB or less, so the budget test now asserts 3,072 B or less for the block without the band and 614 B or less for the band. Nothing else in 33's block changed.
- **Files:** `apps/web/components/agent/onboarding/fog-background.test.tsx`
- **Commit:** 31ba6dc63

**3. [Rule 3 - Blocking] The web tests run without a DOM**
- **Found during:** Task 2.
- **Issue:** the plan expects polling and blur tests, but the web tests have no DOM.
- **Fix:** the lifecycle is extracted as `watchQr` with injectable `win`/`doc` targets and driven with fake timers and a mocked `api.post`. Org leave rules are tested through `orgPairStatus` and `pairStep`.
- **Commit:** 31ba6dc63

**4. Placeholder example in the copy**
- The EN number placeholder is `+44 7700 900123`, a UK range reserved for fiction, because the UI-SPEC gives only the ES example.
- The digit-run test exempts only the placeholder key from the spaces-stripped check and pins both example values.

### TDD Gate Compliance

The tests were written and observed failing before each implementation. Each task was committed as one `feat` commit (test and implementation together) instead of separate `test`/`feat` commits.

## Known Stubs

None. The copy record is consumed by plans 14, 17 and 18.

## Self-Check: PASSED

- FOUND: apps/web/components/messaging/personal-copy.ts, personal-copy.test.ts, personal/personal-contrast.test.ts, pair-qr.tsx
- FOUND: commits 2d5a53b6b, 31ba6dc63
