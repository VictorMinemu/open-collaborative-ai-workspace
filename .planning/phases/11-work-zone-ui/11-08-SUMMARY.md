---
phase: 11-work-zone-ui
plan: "08"
status: complete
subsystem: work-zone
tags: [changes, diff, web, accessibility, access]
requires:
  - phase: 11-02
    provides: "Responsive dock and permission-aware session panels"
provides:
  - "Unified and split layouts for the same authorized diff"
  - "Selection and anchor recovery across layout changes and fresh access decisions"
affects: [11-10, work-session, session-panels]
tech-stack:
  added: []
  patterns: [Hunk-aware alignment, scoped invalidation, one diff query]
key-files:
  created:
    - apps/web/components/work-zone/patch-rows.test.ts
    - apps/web/components/work-zone/patch-rows.ts
    - e2e/tests/work-zone-changes.spec.ts
  modified:
    - apps/web/components/work-zone/changes-panel.test.tsx
    - apps/web/components/work-zone/changes-panel.tsx
    - apps/web/components/work-zone/session-panels.test.tsx
    - apps/web/components/work-zone/session-panels.tsx
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
key-decisions:
  - "Use only current file metadata to identify a patch destination."
  - "Retain a layout preference without showing a previous patch while access is pending."
requirements: [WZUI-06]
requirements-completed: []
duration: 9min
completed: 2026-12-16
actuals:
  tokens: 15774
  tasks: 2
  commits: 0
---

# Phase 11 Plan 08 · Compare a file in two layouts

**Participants can switch between unified and side-by-side views of one authorized patch without losing the selected file or visible line.**

## Behavior and trust boundaries

- Unified opens by default. The split view pairs adjacent deletion and addition runs inside a single hunk, with separate line numbers, signs, accessible labels and blank cells. Long lines scroll inside the code area. Keyboard selection moves focus to the chosen disclosure.
- The parser preserves header-like content within a hunk. It handles quoted names, renames, binary and deleted files, missing final newlines, long lines and malformed or incomplete sections. Only an authorized source and destination can identify a file. Unmapped text cannot create an editor target.
- A new observation triggers a fresh read even when path and line totals match. Selection survives only when path, old path, status, repository, branch and revisions still agree. While checking access the panel hides prior content. The existing private-folder, scratch, no-Git and offline paths remain in place.

## Test-first evidence

The original parser lost a deletion and addition beginning with header markers and numbered the next context line 11/22 instead of 12/23. Together with the missing split renderer, five of seventeen tests failed in 2.88s. Hunk-aware classification restored 17/17 in 3.20s and again in 2.36s. The second selection failed 9/27 in 1.82s, including an unrelated addition paired with a prior deletion run. Restricting pairing and validating metadata restored 27/27 in 2.47s.

| Preparation selection | Passed | Vitest seconds | Wall seconds |
| --- | ---: | ---: | ---: |
| Changes panel then patch rows | 27/27 | 3.63 | 4.26 |
| Same two files in reverse order | 27/27 | 1.87 | 2.23 |
| Seven overlapping web files | 198/198 | 10.55 | 11.02 |
| Runtime diff frame and Git | 47/47 | 11.67 | 12.13 |
| Checkout diff on disposable PostgreSQL | 17/17 | 24.39 | 78.30 |

No passing selection skipped a case. Database wall time includes admission. Web and E2E types took 12.74s and 5.15s. Biome checked all five preparation files in 0.24s. Discovery found five cases in 1.40s including setup. The fixture comparison used the in-tree implementation. Pierre and Git Diff View were considered from research only. Neither package was installed or run.

## Coordinator checks and deviations

The existing 11-01 invalidation already refreshed the scoped diff on a changes event. The five original files retained their hashes. The coordinator also updated the panel registry, its test, the session view, the query module and its test. The query flags a pending decision. The sheet waits for that decision and remembers a prior dock selection through a resize. A final denial removes an unauthorized phone sheet.

| Follow-up | Failing selection | Passing selection |
| --- | ---: | ---: |
| Pending sheet | 2/115 in 6.06s | 189/189 in 7.99s |
| Personal sheet | 1/116 in 6.17s | 199/199 in 8.21s |
| Dock preference | 1/116 in 5.56s | 172/172 in 8.10s |

These additional logs record overlapping selections. The final web type check identifies the full graph below and spans 9s.

## Browser controls

The first shared run, 172, failed Queue on both viewports and Access on mobile in 329.548s. Run 173 failed mobile Access in 337.882s. Run 176 failed both Access cases in 295.789s. Changes passed on both viewports in each attempt. Access alone passed 3/3 including setup in run 179 in 59.896s.

Run 187 passed 9/9 in 242.547s with 2,524 assertions. It includes setup, Queue, Steer, Changes and Access on desktop and mobile. Changes accounted for 93 desktop and 94 mobile assertions. The relay, browser and teardown each exited zero. No case was skipped or retried. All ten listed source files match that graph. This is the same run cited in 11-07.

## Reproduction commands

Run from the workspace root. The commands omit private scheduling, reporter and output settings. Each selection can overlap earlier ones.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/changes-panel.test.tsx apps/web/components/work-zone/patch-rows.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/patch-rows.test.ts apps/web/components/work-zone/changes-panel.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/{changes-panel.test.tsx,patch-rows.test.ts,scratch-wiring.test.tsx,session-panels.test.tsx,session-view.test.ts} apps/web/lib/{use-live-session,workzone-queries}.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/diff-frame.test.ts apps/local-runtime/src/git.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/checkout-diff.int.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/components/work-zone/{changes-panel.test.tsx,changes-panel.tsx,patch-rows.test.ts,patch-rows.ts} e2e/tests/work-zone-changes.spec.ts
pnpm exec playwright test --list --reporter=list --config=e2e/playwright.config.ts --workers=1 --retries=0 --project=desktop --project=mobile e2e/tests/work-zone-{changes,access}.spec.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/workzone-queries.test.ts apps/web/components/work-zone/session-panels.test.tsx
bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/work-zone-{queue,steer,changes,access}.spec.ts --workers=1 --retries=0 --project=desktop --project=mobile
```

## Source identity

The isolated source graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 10 paths above are compared with 11-07 so the offline query correction is counted once. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 63,094 characters. The estimate rounds up after dividing by four and excludes this summary. Duration covers the rounded span of indexed check receipts from 18:15:32 to 18:24:30 UTC, including waits. Separate coordinator checks fall outside that measure.

- Existing inputs SHA-256 `5e2438b0fc2ed6835384c2e84d4024fa8e21a099158c4e7d8c40f999bfa0d1e0`
- Source SHA-256 `d5f2ce7c1b7e5c9df0d76efad778bc56848aaa50a9b4bdefb876cb3a6e28baa2`
- Per-file manifest SHA-256 `c39048c87dc95adff4a269683ff4b6a84e787d0f25b80f623e26b5ef5bbd8c67`
- Source graph SHA-256 `a35f8d53fd7b7ad45e6fc4515463496c4eaaa145abdab31dd1208696ad1327f0`
- Private index of 16 checks SHA-256 `d5406cfe7287d5aa6301585fd08caa8bb7f79fcb22894cd33f11bfe97883224f`
- Initial five files SHA-256 `a7a4de5e9cd546d90303f1487f3093de52d1f66e9024eff5b79f63c06fc8fcae`
- Final web type check SHA-256 `057aad473ccd3039b50d559328ef111418dd4a3dd4847490b458292064a833ce`
- Run 187 numeric receipt SHA-256 `047dc42bf98cbd99780b4f80408b2dd2e7d3082f6ff155f1b181ebd4393fb6e9`

## Remaining checks

The numeric receipts do not establish visual approval or screen reader quality. The additional passing web selections have counts without a complete invocation record. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 10 source hashes, the aggregate, the graph entries and all 16 indexed checks against their origins. Matched the grouped browser record, assertion totals, build and fixture inputs to the recorded graph.
