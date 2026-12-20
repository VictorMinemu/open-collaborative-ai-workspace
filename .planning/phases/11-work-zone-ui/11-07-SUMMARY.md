---
phase: 11-work-zone-ui
plan: "07"
status: complete
subsystem: work-zone
tags: [queue, steering, web, concurrency, accessibility]
requires:
  - phase: 11-02
    provides: "Authorized panel registry and responsive header"
provides:
  - "One server-ordered waiting list for Queue, inline prompts and steering"
  - "Explicit recovery for stale edits and disconnected controllers"
affects: [11-08, work-session, work-zone-queue]
tech-stack:
  added: []
  patterns: [Revision-bound mutations, independent row actions, confirmed focus restoration]
key-files:
  created:
    - apps/web/components/work-zone/queue-panel.test.tsx
    - e2e/tests/work-zone-queue.spec.ts
  modified:
    - apps/web/components/work-zone/composer.tsx
    - apps/web/components/work-zone/prompt-state.test.ts
    - apps/web/components/work-zone/prompt-state.ts
    - apps/web/components/work-zone/queue-panel.tsx
    - apps/web/components/work-zone/queued-bubbles.test.tsx
    - apps/web/components/work-zone/queued-bubbles.tsx
    - apps/web/components/work-zone/steer.test.ts
    - apps/web/components/work-zone/steer.ts
    - apps/web/lib/use-live-session.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
    - e2e/tests/work-zone-steer.spec.ts
key-decisions:
  - "Bind each action to the displayed prompt and queue revisions and keep one operation identity per intent."
  - "Hide controls while the connection or the current row decision is unavailable."
requirements: [WZUI-05]
requirements-completed: []
duration: 18min
completed: 2026-12-16
actuals:
  tokens: 26732
  tasks: 3
  commits: 0
---

# Phase 11 Plan 07 · Coordinate a waiting queue across controllers

**A controller can promote the next waiting prompt without interrupting a running turn. Both surfaces use the same order, rights and confirmation.**

## Behavior and trust boundaries

- Queue and inline prompts distinguish waiting, steering and running work. Each row uses its own author and action grants. Run next replaces the prior pin. Arrows and drag stay within the permitted priority band.
- A pending mutation locks that revision. The next complete snapshot supplies the actual position and focus target. A stale edit stays available only to its authorized author, who must reconcile it with the current text before retrying. A confirmed denial clears the draft.
- The composer and shortcut use the first eligible waiting row. Composition, held keys, other editors and modal focus suppress the shortcut. A closed or reconnecting connection makes controls inert until live access returns.

## Test-first evidence

| Selection | Initial failures | First pass | Final pass | Final Vitest / wall seconds |
| --- | ---: | ---: | ---: | ---: |
| Next prompt and order | 2/7 in 4.76s | 7/7 in 3.60s | 13/13 | 4.39 / 5 |
| Inline edits and movement | 6/23 in 5.79s | 23/23 in 7.15s | 27/27 | 5.43 / 5 |
| Steering and revisions | 3/164 in 6.31s | 164/164 in 6.38s | 166/166 | 6.41 / 7 |
| Ten overlapping web suites | — | 331/331 in 13.66s | 335/335 | 12.90 / 13 |

The tracer first lacked the granted target and Run next. It passed again in 5.05s. Keeping editors open through confirmation and validating moves fixed the second selection. A denied pin, a missing target version and key handling exposed the third failure. A later review found three failures in 27 cases in 6.12s. Delivery fallback, action labels and the attachment explanation restored 27/27 in 5.47s.

Web and E2E types passed in 12s and 5s. Biome checked the eleven preparation files in 33ms. Discovery found five entries in 2s. The passing selections had no skipped cases. Wall times in the table come from whole-second records.

## Coordinator checks and deviations

- **Offline controls.** The original eleven files kept their preparation hashes. The coordinator added the live-session hook, query module and its test to cover a closed connection. The query selection failed 1/111 in 3.10s. Both closed and reconnecting states now invalidate the open session and device views. Reopening requests fresh detail. The four-file follow-up passed 175/175 in 10.42s and Biome checked three files in 77ms. This additional receipt records totals only for the passing selection.
- **Disposable database.** The source graph below matches all fourteen paths. Queue order passed 2/2, versioning 5/5 and steering 32/32. The grouped integration job took 218.271s including scheduling. No case was skipped.
- **Browser.** Runs 172, 173 and 176 failed in 329.548s, 337.882s and 295.789s. The first failed Queue on both viewports and Access on mobile. The next two failed Access alone. Run 187 passed 9/9 in 242.547s with 2,524 assertions including setup, Queue, Steer, Changes and Access on desktop and mobile. Queue accounted for 800 assertions and Steer for 256. The relay, browser and teardown each exited zero, with no retries. This is the same run reported in 11-08. Its graph retained twelve of the fourteen paths, including both browser specs. The query module and its test had advanced with 11-08.

## Reproduction commands

Run from the workspace root. The commands omit private scheduling, reporter and output settings. Each selection can overlap earlier ones.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/queue-panel.test.tsx apps/web/components/work-zone/prompt-state.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/queue-panel.test.tsx apps/web/components/work-zone/queued-bubbles.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/steer.test.ts apps/web/components/work-zone/queue-panel.test.tsx apps/web/lib/workzone-queries.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/queue-panel.test.tsx apps/web/components/work-zone/prompt-state.test.ts apps/web/components/work-zone/queued-bubbles.test.tsx apps/web/components/work-zone/steer.test.ts apps/web/components/work-zone/event-stream.test.ts apps/web/components/work-zone/timeline-model.test.ts apps/web/components/work-zone/session-panels.test.tsx apps/web/components/work-zone/session-view.test.ts apps/web/lib/use-live-session.test.ts apps/web/lib/workzone-queries.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/components/work-zone/composer.tsx apps/web/components/work-zone/prompt-state.test.ts apps/web/components/work-zone/prompt-state.ts apps/web/components/work-zone/queue-panel.test.tsx apps/web/components/work-zone/queue-panel.tsx apps/web/components/work-zone/queued-bubbles.test.tsx apps/web/components/work-zone/queued-bubbles.tsx apps/web/components/work-zone/steer.test.ts apps/web/components/work-zone/steer.ts e2e/tests/work-zone-queue.spec.ts e2e/tests/work-zone-steer.spec.ts
pnpm exec playwright test -c e2e/playwright.config.ts e2e/tests/work-zone-queue.spec.ts e2e/tests/work-zone-steer.spec.ts --project=desktop --project=mobile --list --reporter=list
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/workzone-queries.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/queue-order.int.test.ts apps/api/src/modules/work-session/queue-version.int.test.ts apps/api/src/modules/work-session/steer.int.test.ts
bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/work-zone-{queue,steer,changes,access}.spec.ts --workers=1 --retries=0 --project=desktop --project=mobile
```

## Source identity

The isolated source graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 14 paths above are compared with 11-02. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 106,927 characters. The estimate rounds up after dividing by four and excludes this summary. Duration covers the rounded span of indexed check receipts from 18:03:22 to 18:20:53 UTC, including waits. Separate coordinator checks fall outside that measure.

- Existing inputs SHA-256 `2601ab7e8548ae93ee361da191c8b1d46e67f83e51917feeb8b74a18b0b93d84`
- Source SHA-256 `3b948722ba1df79af6c77307c6c73104ac5c1210a4336292f1375bbe354ea872`
- Per-file manifest SHA-256 `25428a60315f6e237d84d12f9402a28e89f25f88a018cd3a957cc99122e170b2`
- Source graph SHA-256 `7a82ee5c1eb058b4551b5b1876dff677dd6bfa9015f90c25c98087e9a0a8e213`
- Private index of 25 checks SHA-256 `2f055cf01f12e0463b50f819a96be7a93fb53aa73a933752e209d3737b7a46ff`
- Initial eleven files SHA-256 `1dccedb65401b649502a76e286cc04447f37d3c37ae3919257e35425adfaa179`
- Offline follow-up log SHA-256 `ee15bdb75ef685418a6bac6ee051d89c72ec1bbe8f137fc738d2771c1175a158`
- Grouped integration result SHA-256 `81f90ac4d5e2d96687f74179725964726e5abfef1612719d86995741e58dd62f`
- Run 187 source graph SHA-256 `a35f8d53fd7b7ad45e6fc4515463496c4eaaa145abdab31dd1208696ad1327f0`
- Run 187 numeric receipt SHA-256 `047dc42bf98cbd99780b4f80408b2dd2e7d3082f6ff155f1b181ebd4393fb6e9`

## Remaining checks

Visual comparison and assistive technology review remain pending. The grouped browser result applies to its recorded source graph. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 14 source hashes, the aggregate, the graph entries and all 25 indexed checks against their origins. Checked the offline results and separately matched the integration and browser receipts to their recorded inputs.
