---
phase: 11-work-zone-ui
plan: "02"
status: complete
subsystem: work-zone
tags: [responsive-layout, accessibility, keyboard, web, desktop]
requires:
  - phase: 11-01
    provides: "Per-viewer session access, cancellation and replay controls"
provides:
  - "A single selection for Queue, Changes and Browser across the dock and Sheet"
  - "A compact header with authorized execution context and reachable controls"
affects: [11-06, session-panels, work-zone-browser]
tech-stack:
  added: []
  patterns: [Controlled manual tabs, focus restoration, current viewer checks]
key-files:
  created:
    - apps/web/components/work-zone/session-panels.test.tsx
    - apps/web/components/work-zone/session-panels.tsx
    - e2e/tests/work-zone-panels.spec.ts
  modified:
    - apps/web/components/skills/surfaces-wiring.test.tsx
    - apps/web/components/work-zone/browser/browser-status-chip.test.tsx
    - apps/web/components/work-zone/session-footer.tsx
    - apps/web/components/work-zone/session-view.test.ts
    - apps/web/components/work-zone/session-view.tsx
    - e2e/support/screenshots.ts
    - e2e/support/work-zone-device.test.ts
    - e2e/tests/work-zone-browser.spec.ts
    - e2e/tests/work-zone-layout.spec.ts
key-decisions:
  - "Restore a saved selection only after validating it against current permissions. Browser always needs an explicit action."
  - "Keep active content mounted in one layout at a time and preserve the selected queue row by prompt ID."
requirements: [WZUI-06, WZUI-07]
requirements-completed: []
duration: 50min
completed: 2026-12-16
actuals:
  tokens: 19656
  tasks: 3
  commits: 0
---

# Phase 11 Plan 02 · Keep one session panel across layouts

**Queue follows the reader across the 1280 px breakpoint. Moving focus through Browser leaves it idle.**

## Behavior and trust boundaries

- The dock and Sheet share one registry, one selected panel and one labeled active body. Arrow keys, Home and End move focus. Enter or Space selects. Escape returns focus to the opener or surviving heading. Losing permission removes the entry and body immediately.
- Missing or invalid preferences leave the session usable. Desktop can restore Changes after a fresh grant. A withdrawn mobile Sheet stays closed. Dock focus waits for the tab index to initialize and respects intervening user focus.
- The header shows the permitted project, device, availability, runtime, effective model, branch, owner, permission mode, pending settings and account context. Share follows edit rights. Queue keeps its count. Checkout type, Browser, tools and diff totals remain in the footer.

## Test-first evidence

1. **Selection.** Two of 26 cases failed in 7.20s on safe restoration. Both repeats passed 26/26 in 8.53s and 6.64s. The first compiler pass found an obsolete Browser flag. Sign-in now checks current capability.
2. **Tabs.** Two of three failed in 6.68s without a linked panel. Two still failed in 13.72s when static markup counted hydration script text as another tablist. Excluding that text gave 29/29 in 13.37s and the focused rerun passed 3/3 in 5.38s.
3. **Header.** Missing context helpers failed 5/31 in 12.86s. Both reruns passed 31/31 in 6.46s and 5.41s. The caller group then passed 296/297. A focused Skills check reproduced the obsolete footer expectation with 15 unrelated cases filtered. Updating both caller assertions retained positive header coverage.
4. **Private test handling.** The shared journey checks first failed 11/47 in 2.29s and passed 47/47 in 2.59s after layout and runner classification changes. A separate visibility check found an absent panels fixture and a missing classification, failing 2/48 in 2.69s. Its repeat passed 48/48 in 2.35s. The initial visibility log is outside the index below.

## Browser controls

Each group includes one setup case and recorded zero retries and exit code 0.

| Run | Passed | Assertions | Seconds |
| --- | ---: | ---: | ---: |
| 168 | 7/7 | 995 | 191.437 |
| 169 | 7/7 | 383 | 104.488 |
| 170 | 5/5 | 682 | 124.553 |

## Commands and results

The browser groups overlap and should be read separately. Preparation used the following workspace commands. The two focused web files passed 34/34 in 7.40s and the expanded 13 files passed 314/314 in 16.08s. Biome checked the nine preparation files in 0.41s. Web and E2E types passed in 19.81s and 5.38s and passed again after integration. Discovery listed 13 cases in 1.31s. These preparation times include runner overhead.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/session-view.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/session-panels.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/session-view.test.ts apps/web/components/work-zone/session-panels.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/{browser/browser-status-chip.test.tsx,browser/work-live-panel.test.tsx,changes-panel.test.tsx,meta.test.ts,prompt-state.test.ts,scratch-wiring.test.tsx,session-view.test.ts,session-panels.test.tsx} apps/web/lib/{session-visibility,use-live-session,use-work-live,workzone-queries}.test.ts apps/web/components/skills/surfaces-wiring.test.tsx
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/components/skills/surfaces-wiring.test.tsx apps/web/components/work-zone/browser/browser-status-chip.test.tsx apps/web/components/work-zone/session-footer.tsx apps/web/components/work-zone/session-panels.test.tsx apps/web/components/work-zone/session-panels.tsx apps/web/components/work-zone/session-view.test.ts apps/web/components/work-zone/session-view.tsx e2e/tests/work-zone-layout.spec.ts e2e/tests/work-zone-panels.spec.ts
pnpm exec playwright test --list --reporter=list --config=e2e/playwright.config.ts --workers=1 --retries=0 --project=desktop --project=mobile e2e/tests/work-zone-{panels,layout,browser,controls}.spec.ts

# Reproduce the plan selections separately. The recorded groups above may overlap.
bash scripts/e2e-isolated.sh e2e/tests/work-zone-panels.spec.ts e2e/tests/work-zone-layout.spec.ts --project=desktop --project=mobile
bash scripts/e2e-isolated.sh e2e/tests/work-zone-panels.spec.ts e2e/tests/work-zone-browser.spec.ts --project=desktop --project=mobile
bash scripts/e2e-isolated.sh e2e/tests/work-zone-layout.spec.ts e2e/tests/work-zone-controls.spec.ts --project=desktop --project=mobile
```

## Deviations and ownership

The seven planned files gained two caller tests and three shared test files for private handling and Browser consent. The joined version also updates dock focus and the layout fixture. The Browser fixture grants the synthetic project a scoped launch, retires that grant in cleanup and checks that shared tool cards and a masked approval omit private details. The nine-file preparation results and the 12-file source manifest cover different revisions.

## Source identity

Compared the 12 listed paths with 11-01. The source digest uses each sorted relative path, a zero byte, the file bytes and a zero byte. The summary is excluded. The token estimate uses the 78,623 characters in the unified diff divided by four and rounded up. This measures source size only. Duration is the rounded span of local receipts from 17:40:45 to 18:30:31 UTC, including waits.

- Existing inputs SHA-256 `c9a911ef214285d5116d1eb8bfd106386da5f184be4c3dbc7373802daa44ac20`
- Source SHA-256 `3532da029869df37871e28fef4f8e66aea5a518be00904ee4de525d01d7ce8ee`
- Per-file manifest SHA-256 `fef6800dca7715850ab2a5e1e90b6c9df71f22d9ea2de710041749089318ba07`
- Private index of 29 checks SHA-256 `22535efea80d9d7af399d75a654c26e8c9b08624c42d6c44493eb0b06c85aebd`
- Initial visibility log SHA-256 `43a5f453da2580f9e4d921e30db4ba8b1426b3e5bdcf185c4a088e834e710032`
- Run 168 numeric receipt SHA-256 `2f14c462e0a5e6666d47f8475c7de32f19dd3de3ae2c75c0757a6233b0a34ca5`
- Run 169 numeric receipt SHA-256 `38d9296cf2d2485d98c95a4361ea1c0dfb9f77c987906acc9d52a34999629d32`
- Run 170 numeric receipt SHA-256 `aeee3fd11ee86f453e33155866953627d41efacc7ac4c21fc88d3548891061f9`

## Remaining checks

Screen reader focus review and visual comparison remain pending. The coordinator retains the combined `pnpm verify` gate before any commit. Requirements remain open.

## Self-Check: PASSED

Verified all 12 source hashes, the aggregate and all 29 indexed receipts against their recorded origins. Cross-checked the numerical browser results separately.
