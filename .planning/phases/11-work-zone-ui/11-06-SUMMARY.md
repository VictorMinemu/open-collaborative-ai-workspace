---
phase: 11-work-zone-ui
plan: "06"
status: complete
subsystem: work-zone
tags: [timeline, activity, web, accessibility, replay]
requires:
  - phase: 11-02
    provides: "Single authorized panel registry and responsive session header"
provides:
  - "Normal, Verbose and Summary views of one authorized timeline"
  - "An Activity panel linked to permitted steps in that same timeline"
affects: [11-07, work-session, session-panels]
tech-stack:
  added: []
  patterns: [Pure timeline selectors, stable turn anchors, one live announcer]
key-files:
  created:
    - apps/web/components/work-zone/activity-panel.test.tsx
    - apps/web/components/work-zone/activity-panel.tsx
    - apps/web/components/work-zone/stream-modes.test.ts
    - apps/web/components/work-zone/stream-modes.ts
  modified:
    - apps/web/components/work-zone/event-stream.tsx
    - apps/web/components/work-zone/session-panels.tsx
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/components/work-zone/timeline-rows.tsx
    - e2e/tests/work-zone-panels.spec.ts
    - e2e/tests/work-zone-timeline.spec.ts
key-decisions:
  - "Derive every view from one ordered timeline and keep Queue, approval actions and steer announcements mounted."
  - "Expose compact Activity labels and states only while the current viewer has a mounted conversation."
requirements: [WZUI-03, WZUI-06]
requirements-completed: []
duration: 36min
completed: 2026-12-16
actuals:
  tokens: 16249
  tasks: 3
  commits: 0
---

# Phase 11 Plan 06 · Change transcript density without losing the thread

**Participants can switch modes or open Activity while keeping their reading position, pending decisions and one live stream.**

## Behavior and trust boundaries

- Normal preserves existing folds. Verbose orders grouped steps and pinned notes without duplicate status lines. Summary retains authors, requests, answers, interruptions, warnings, errors, approvals and outcomes. Its details button keeps focus while toggled.
- Readers at the tail continue following it. Other readers return to the nearest surviving turn and offset. All modes share the queue, approval banner and one steer announcement region. Replaying an earlier join produces no new announcement.
- Activity presents approved action labels, states, author when available and time in server order. Each entry can return focus to its timeline item. Prompt bodies, answers, reasoning and tool inputs or outputs stay out. A pending or retired access scope hides prior rows. Activity is absent during separate history search.

## Test-first evidence

1. **Live and replayed work.** Duplicate replay ordering and a missing projection failed 2/89 in 6.90s. The tracer passed 89/89 in 6.20s and again in 7.15s. Completing the typed prompt fixture fixed the first compiler error.
2. **Summary.** Three of 50 failed in 7.68s on Summary, a truncated start and the nearest surviving anchor. All 50 passed in 5.89s and 7.25s.
3. **Activity.** The first run failed to load the Activity module in 7.10s even though nine other cases passed. The next run failed 1/13 in 5.95s because the registry lacked its fourth tab. Registration restored 13/13 in 7.64s.

## Browser controls

Each group includes one setup case and recorded zero retries and exit code 0.

| Run | Passed | Assertions | Seconds |
| --- | ---: | ---: | ---: |
| 171 | 9/9 | 1,144 | 200.216 |

## Commands and results

| Preparation selection | Passed | Vitest seconds | Wall seconds |
| --- | ---: | ---: | ---: |
| Stream and timeline model | 95/95 | 6.76 | 7.28 |
| Summary, rows and queue | 50/50 | 6.12 | 6.50 |
| Activity and mode selectors | 13/13 | 5.32 | 5.77 |
| Twelve overlapping caller files | 375/375 | 16.45 | 17.05 |

No full selection skipped a case. Web types passed in 11.46s before the final timeline fixture update. E2E types passed in 4.59s and Biome checked ten files in 0.53s. Discovery rose from seven to nine cases and the final listing took 0.92s. The preparation commands were run from the workspace root.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/stream-modes.test.ts apps/web/components/work-zone/event-stream.test.ts apps/web/components/work-zone/timeline-model.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/stream-modes.test.ts apps/web/components/work-zone/timeline-rows.test.tsx apps/web/components/work-zone/queued-bubbles.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/activity-panel.test.tsx apps/web/components/work-zone/stream-modes.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/{activity-panel.test.tsx,event-stream.test.ts,queued-bubbles.test.tsx,session-panels.test.tsx,session-view.test.ts,steer.test.ts,stream-modes.test.ts,timeline-model.test.ts,timeline-rows.test.tsx,work-memory.test.tsx} apps/web/lib/{use-live-session,workzone-queries}.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/components/work-zone/activity-panel.test.tsx apps/web/components/work-zone/activity-panel.tsx apps/web/components/work-zone/event-stream.tsx apps/web/components/work-zone/session-panels.tsx apps/web/components/work-zone/session-view.tsx apps/web/components/work-zone/stream-modes.test.ts apps/web/components/work-zone/stream-modes.ts apps/web/components/work-zone/timeline-rows.tsx e2e/tests/work-zone-panels.spec.ts e2e/tests/work-zone-timeline.spec.ts
pnpm exec playwright test --list --reporter=list --config=e2e/playwright.config.ts --workers=1 --retries=0 --project=desktop --project=mobile e2e/tests/work-zone-{timeline,steer,panels}.spec.ts

# Reproduce the plan selections separately. The recorded groups above may overlap.
bash scripts/e2e-isolated.sh e2e/tests/work-zone-timeline.spec.ts --project=desktop --project=mobile
bash scripts/e2e-isolated.sh e2e/tests/work-zone-timeline.spec.ts e2e/tests/work-zone-steer.spec.ts --project=desktop --project=mobile
bash scripts/e2e-isolated.sh e2e/tests/work-zone-panels.spec.ts --project=desktop --project=mobile
```

## Deviations and ownership

A second synthetic repository keeps the approval fixture separate from the first checkout lease. A second member without device use exercises access withdrawal. The joined source retains the 11-02 dock focus correction. That is the sole file difference from the ten-file preparation inventory. The initial baseline matches 11-02 on the other five existing files. The 11-07 steering changes remain separate.

## Source identity

Compared the 10 listed paths with 11-02. The source digest uses each sorted relative path, a zero byte, the file bytes and a zero byte. The summary is excluded. The token estimate uses the 64,993 characters in the unified diff divided by four and rounded up. This measures source size only. Duration is the rounded span of local receipts from 17:57:05 to 18:33:07 UTC, including waits.

- Existing inputs SHA-256 `3cbecc382949db2654f44611bfd84e933546ad4c78497ecf5e0b3fb4bf732833`
- Source SHA-256 `8f08e3ec711ba12af04344c20702c5cc020bef39e270251c57a47543fcd90fa0`
- Per-file manifest SHA-256 `ce62458dde93f2dfa2f69b9835a233797423d732cdd3a821a318fb215c16d57e`
- Private index of 23 checks SHA-256 `e83f11015ae1f076b870822a0a8874201fd7d4613a0ea6fc9f1afd6e67604491`
- Run 171 numeric receipt SHA-256 `5de59721ba28b75a6dc651267d640be7a28b824fdcfa502fb245958705001dce`

## Remaining checks

Responsive image comparison and screen reader review remain pending. The coordinator retains the combined `pnpm verify` gate before any commit. Requirements remain open.

## Self-Check: PASSED

Verified all 10 source hashes, the aggregate and all 23 indexed receipts against their recorded origins. Cross-checked the numerical browser results separately.
