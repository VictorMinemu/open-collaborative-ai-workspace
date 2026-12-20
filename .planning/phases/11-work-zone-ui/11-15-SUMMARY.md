---
phase: 11-work-zone-ui
plan: "15"
status: complete
subsystem: work-zone
tags: [context, usage, web, accessibility, work-zone]
requires:
  - phase: 11-04
    provides: "Viewer-authorized session usage, settlement and cost attribution"
  - phase: 11-11
    provides: "Responsive session panels and terminal controls"
provides:
  - "A shared Context indicator and panel for authorized usage and effective model settings"
  - "Bounded settlement refresh and removal of billing data on loss of access"
affects: [11-17, session-panels, work-zone]
tech-stack:
  added: []
  patterns: [Shared authorized detail, bounded refresh, scoped cache removal]
key-files:
  created:
    - apps/web/components/work-zone/session-usage.test.tsx
    - apps/web/components/work-zone/session-usage.tsx
    - e2e/tests/work-zone-usage.spec.ts
  modified:
    - apps/web/components/work-zone/session-panels.tsx
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/lib/use-live-session.test.ts
    - apps/web/lib/use-live-session.ts
    - apps/web/lib/workzone-queries.ts
    - e2e/support/work-zone-device.ts
key-decisions:
  - "Use the confirmed model window and measured counts without calculating occupancy."
  - "Drop cached usage on grant changes and transfer keyboard focus only from the disappearing retry button."
requirements: [WZUI-06, WZUI-09]
requirements-completed: []
duration: 25min
completed: 2026-12-16
actuals:
  tokens: 17111
  tasks: 2
  commits: 0
---

# Phase 11 Plan 15 · Read and refresh authorized session usage

**The header and Context panel share one usage record. A pending receipt can settle without a new prompt, and withdrawing access removes the previous viewer's costs.**

## Behavior and trust boundaries

- The existing panel selector opens Context on desktop and phone. The confirmed runtime settings supply the context window. Marked token subsets are counted once. The indicator makes no occupancy estimate. The personal cost display distinguishes recorded and estimated amounts, a measured zero and missing pricing.
- While settlement is pending, the current detail query allows five further reads with gaps of 1, 2, 4, 8 and 16 seconds. Changing settings, refocusing or choosing Retry can refresh the detail. The query checks the viewer, session generation and latest stream position. Unmounting, a scope change or loss of authority stops stale work.
- Two additional files support the seven planned paths. The query cache clears `sessionUsage` on a grant reset while preserving the editor. The signed device fixture exposes a usage peer exclusive of the file and terminal peers. A historical measured-zero entry in the isolated database exercises the zero case because the direct grant lacks a price. The app adds no ledger writes or transcript subscription.

## Test-first evidence

1. The first web run could not load the new module in 6.674s with 31 other tests passing. The selector then failed 1/36 in 8.165s. Wiring the indicator into the panel selector yielded 36/36 in 5.717s. Manual refresh failed 1/37 in 4.991s. The implemented refresh passed 37/37 twice in 4.055s and 4.018s. The usage integration selection passed 7/7 in 42.098s and 18.226s.
2. Live detail refresh and withdrawal first failed 10/41 in 5.364s and 12/43 in 4.922s with the panel cases included. Guarded refresh and cache clearing passed 43/43 in 6.197s. The integration selection passed 9/9 in 26.917s and 11 web files passed 270/270 in 16.708s.

The first E2E type check failed in 4.306s on an HTML-specific measurement. The corrected check passed in 3.705s. Supplemental signed device checks passed all 36 selected cases in 4.472s. The fixture creation case that requires Git was filtered in that supplemental run. No required plan case was excluded.

## Browser checks and corrections

The first list reporter returned no count. Explicit collection found two initial usage cases, then ten usage and controls cases together, including four usage cases on the final selection. Collection excludes setup. The signed browser runs below include setup, and elapsed times include both viewport projects.

| Run | Selection | Passed | Assertions on successful runs | Seconds |
| --- | --- | ---: | ---: | ---: |
| 193 | Initial usage | 1/3 | — | 23.767 |
| 194 | Initial usage repeat | 1/3 | — | 24.489 |
| 195 | Keyboard scrolling | 3/3 | 169 | 23.777 |
| 197 | Settlement and controls | 9/11 | — | 153.432 |
| 198 | Corrected usage | 5/5 | 433 | 49.605 |
| 199 | Corrected usage and controls | 11/11 | 811 | 148.114 |

- Runs 193 and 194 exposed an axe keyboard-scrolling failure at 320 CSS pixels and 200% text. A regression failed 1/37 in 4.892s. A named, focusable overflow region restored 37/37 in 5.621s. Run 195 checked Tab and PageDown on the amended six-file version.
- Run 197 passed both earlier usage cases and all six controls. Removing Retry lost desktop focus. A held mobile read finished during revocation. The UI transfers focus only if Retry owned it. The fixture joins delivery and disposal, allowing cancellation only for the same revoked request. The 404 response, unchanged ledger count, revoked display and accessible labels remain required.
- The focus regression failed 1/44 in 4.950s, then passed 44/44 in 4.972s. The final 11-file group passed 271/271 in 11.939s. Web and E2E types passed in 8.198s and 3.637s. Biome checked nine paths in 0.262s and the correction in 0.175s.
- Runs 198 and 199 used the same combined source and web build. Their overlapping selections had zero retries or skips. The relay, browser and teardown exited zero for each successful run.

## Reproduction commands

Run from the workspace root. The commands omit private scheduling, reporter and output settings. Each selection can overlap earlier ones.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/session-usage.test.tsx apps/web/components/work-zone/session-view.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/session-usage.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/work-zone-device.test.ts -t '^(?!.*keeps fixture creation)'
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/use-live-session.test.ts apps/web/components/work-zone/session-usage.test.tsx
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/session-usage.int.test.ts apps/api/src/modules/model-proxy/usage-attempts.int.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/use-live-session.test.ts apps/web/components/work-zone/session-usage.test.tsx apps/web/lib/workzone-queries.test.ts apps/web/components/work-zone/session-view.test.ts apps/web/components/work-zone/session-panels.test.tsx apps/web/components/work-zone/activity-panel.test.tsx apps/web/components/work-zone/session-people.test.tsx apps/web/components/work-zone/changes-panel.test.tsx apps/web/components/work-zone/terminal-output.test.ts apps/web/components/work-zone/queue-panel.test.tsx apps/web/components/work-zone/event-stream.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/components/work-zone/session-panels.tsx apps/web/components/work-zone/session-usage.test.tsx apps/web/components/work-zone/session-usage.tsx apps/web/components/work-zone/session-view.tsx apps/web/lib/use-live-session.test.ts apps/web/lib/use-live-session.ts apps/web/lib/workzone-queries.ts e2e/support/work-zone-device.ts e2e/tests/work-zone-usage.spec.ts
pnpm exec playwright test --config e2e/playwright.config.ts --list --no-deps --reporter=list --project=desktop --project=mobile e2e/tests/work-zone-usage.spec.ts e2e/tests/work-zone-controls.spec.ts
pnpm exec playwright test --config e2e/playwright.config.ts --list --no-deps --reporter=list --project=desktop --project=mobile e2e/tests/work-zone-usage.spec.ts
bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/work-zone-usage.spec.ts --workers=1 --retries=0 --project=desktop --project=mobile
bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/work-zone-{usage,controls}.spec.ts --workers=1 --retries=0 --project=desktop --project=mobile
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 9 paths above are compared with the 11-15 preparation graph. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 68,441 characters. The estimate rounds up after dividing by four and excludes this summary. Duration covers the rounded span of preparation receipts from 19:58:12 to 20:23:11 UTC, including waits. Later coordinator checks fall outside that measure.

- Existing inputs SHA-256 `a817457c2752d8781d78a7ad4f5fe9e9249d220806b1b52153457dc2b3ea0321`
- Source SHA-256 `6323c6cf3c1a0cb5a16b6ca24a538902217899e7a0ce180e8be374505250e337`
- Per-file manifest SHA-256 `899a7fe03f926bd965754a92b9c1025c8fa486c8537e158a2a1a8c8613eb8543`
- Baseline graph SHA-256 `c5403c95b734a92bd41d527f6320032c9a7547dd8aeffe277ff686ea9c52285c`
- Combined source graph SHA-256 `7383965473fccdfb1baaa0c7c0809d077a440be2a91d83c95b1af5cad0f3e799`
- Preparation check index SHA-256 `a76f1ce98889c752b16801138a096a6035709bd191032981545b3f0a5e37808b`
- Preparation receipt manifest SHA-256 `178cba3fcac1e158b0f097418e730e64dce25c7ad4d47560a78f0ae0a52208d4`
- Run 195 numeric receipt SHA-256 `6c4f0f948029d13e24b97b39139c3ab4fecc18a0abf0a7f8f81c5dcdc65b749f`
- Run 198 numeric receipt SHA-256 `2a5218f50ada51d720b697799307ec62124cc7fa1016579b59cba3f2f303606f`
- Run 199 numeric receipt SHA-256 `1603c076ae7313b3b008b5c2a93b8ed255515024fd8eb6470d2ccd6a727b7d0b`

## Remaining checks

The signed fixture exercises a controlled ledger and model configuration. Live provider billing and independent visual acceptance remain outside these selections. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 9 source hashes and the aggregate against the combined source graph. Matched 42 preparation checks with their command and outcome records, verified 94 receipt entries and checked the numeric browser results against their source versions.
