---
phase: 11-work-zone-ui
plan: "10"
status: complete
subsystem: work-zone
tags: [people, presence, visibility, follow, web]
requires:
  - phase: 11-06
    provides: "Shared timeline and a responsive session panel registry"
provides:
  - "One current roster in the header and People panel"
  - "Share and inspect-only audience views with a time-limited, revalidated Undo"
affects: [work-session, visibility, session-panels]
tech-stack:
  added: []
  patterns: [Viewer-scoped presence, one visibility writer, deadline-bound Undo]
key-files:
  created:
    - apps/web/components/work-zone/session-people.test.tsx
    - apps/web/components/work-zone/session-people.tsx
    - e2e/tests/work-zone-people.spec.ts
  modified:
    - apps/web/components/work-zone/session-panels.tsx
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/components/work-zone/visibility/visibility-chip.tsx
    - apps/web/components/work-zone/visibility/visibility-panel.test.tsx
    - apps/web/components/work-zone/visibility/visibility-panel.tsx
    - apps/web/lib/visibility-queries.ts
    - e2e/tests/work-zone-session-owners.spec.ts
    - e2e/tests/work-zone-visibility.spec.ts
key-decisions:
  - "Use the existing presence snapshot and shared Follow hook. Require separate authority for Share and owner assignment."
  - "Hide Undo during refresh and restore it only for the same editor and audience within the original eight seconds."
requirements: [WZUI-07, WZUI-06]
requirements-completed: []
duration: 20min
completed: 2026-12-16
actuals:
  tokens: 28232
  tasks: 2
  commits: 0
---

# Phase 11 Plan 10 · Show the current roster and protect audience changes

**The header and People panel use one live roster. A participant can follow, inspect the audience or change it only as permitted for that action.**

## Behavior and trust boundaries

- The existing snapshot deduplicates windows for the same person and supplies Controlling, Viewing diff, Typing, Following and Away. The panel shares the header’s Follow control and reports pending, refused and disconnected states. Authorship and sponsorship grant no presence or editing rights.
- People opens as a contextual panel and restores focus on keyboard dismissal. The four existing session tabs keep their preferences. Share requires both the session decision and the audience decision. A reader can inspect only the permitted audience. Assignment, device-owner protection and departure warnings keep their existing checks.
- When authority changes the dialog clears private options and focuses a surviving control. The visibility writer checks current authority before sending and before accepting a reply. Undo hides names and actions during refresh, waits for the current audience even after the panel closes and resumes only the remaining portion of its original eight seconds. A different audience, user, login or final denial clears the offer.

## Test-first evidence

1. **Roster.** A missing module failed the first suite in 5.83s while 31 existing tests passed. The next run failed 1/32 in 8.05s because the People panel had no destination. Registering the panel and connecting the shared state restored 36/36 in 6.39s and 9.30s.
2. **Share and Undo.** Stale editing and a missing label were among 6/59 failures in 2.48s. Both the writer and the full selection then passed 59/59 in 1.85s and 2.70s. A further race failed 1/61 in 2.78s when the audience changed during the confirmation read. Rechecking the latest cached audience before sending restored 61/61 in 2.09s.

| Preparation selection | Passed | Vitest seconds | Wall seconds |
| --- | ---: | ---: | ---: |
| People and session view | 36/36 | 6.58 | 7 |
| Audience dialog and policy | 61/61 | 2.13 | 3 |
| Twelve overlapping web files | 330/330 | 13.73 | 15 |

All three selections ran without skips. Web and E2E types passed in 51s and 5s including scheduling. Biome checked eleven files in 56ms. Discovery listed 21 entries in 1s, including setup and both viewports.

## Coordinator checks and deviations

The ten planned files required an update to the existing visibility writer. The preparation and final inventories have the same eleven paths. Six changed after preparation, comprising the chip, dialog, dialog test, writer and both ownership and visibility browser specs. The owner test accounts for typographic quotes. The visibility case dismisses the sheet by keyboard and checks Undo after unmount.

| Additional visibility checks | Initial failures | Passing selection |
| --- | ---: | ---: |
| Renewed writer and editor | 2/63 in 2.09s | 63/63 in 1.61s |
| Offer during refresh | 1/64 in 2.38s and 2.41s | 64/64 in 1.88s |
| Detail before audience | 1/65 in 2.18s | 65/65 in 2.48s |
| Temporary suspension | 1/66 in 2.48s | 66/66 in 2.88s |

These are successive selections of the same two files. The last Biome check covered five paths in 86ms. Web and E2E type checks on the final graph exited zero in 11s and 5s. The earlier disposable database job passed 24/24 in 67.721s including scheduling, with 6 assignment, 4 follow and 14 visibility cases. Its graph matches the preparation inventory. All three integration test files retain their hashes on the final graph.

## Browser controls

The owner group first failed run 174 with 7 passes, 2 failures and 4 skips in 223.977s. The first audience journey timed out on both viewports in runs 175 and 178. It failed on both in 180, 184, 186, 189 and 190. Run 188 had one failure and one timeout. Each of these eight audience attempts passed setup and skipped the six remaining entries. The numeric results establish the affected journey. They cannot isolate a cause for each failed attempt.

| Group | Run | Passed | Skipped | Assertions | Seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| People and session owners | 177 | 13/13 | 0 | 905 | 166.732 |
| Audience and Undo | 191 | 8/9 | 1 | 587 | 131.669 |

Both successful groups include their own setup. Each recorded zero retries and zero exit codes for relay, browser and teardown. Run 177 matches both owner and People specs and predates five final visibility changes. Run 191 matches all eleven final files. The inherited mobile-only check at line 614 intentionally skips desktop. The mobile case passed with 28 assertions. The skip does not count as a pass.

## Reproduction commands

Run from the workspace root. The commands omit private scheduling, reporter and output settings. Each selection can overlap earlier ones.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/session-people.test.tsx apps/web/components/work-zone/session-view.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/visibility/visibility-panel.test.tsx apps/web/lib/session-visibility.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/session-people.test.tsx apps/web/components/work-zone/session-view.test.ts apps/web/components/work-zone/session-panels.test.tsx apps/web/components/work-zone/session-owner/session-owner.test.tsx apps/web/components/work-zone/browser/work-live-panel.test.tsx apps/web/components/work-zone/visibility/ apps/web/lib/session-visibility.test.ts apps/web/lib/use-work-live.test.ts apps/web/lib/workzone-queries.test.ts apps/web/lib/use-live-session.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/components/work-zone/session-panels.tsx apps/web/components/work-zone/session-people.test.tsx apps/web/components/work-zone/session-people.tsx apps/web/components/work-zone/session-view.tsx apps/web/components/work-zone/visibility/visibility-chip.tsx apps/web/components/work-zone/visibility/visibility-panel.test.tsx apps/web/components/work-zone/visibility/visibility-panel.tsx apps/web/lib/visibility-queries.ts e2e/tests/work-zone-people.spec.ts e2e/tests/work-zone-session-owners.spec.ts e2e/tests/work-zone-visibility.spec.ts
pnpm exec playwright test -c e2e/playwright.config.ts e2e/tests/work-zone-people.spec.ts e2e/tests/work-zone-visibility.spec.ts e2e/tests/work-zone-session-owners.spec.ts --project=desktop --project=mobile --list --reporter=list
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/assign.int.test.ts apps/api/src/modules/work-session/follow.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts
bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/work-zone-{people,session-owners}.spec.ts --workers=1 --retries=0 --project=desktop --project=mobile
bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/work-zone-visibility.spec.ts --workers=1 --retries=0 --project=desktop --project=mobile
```

## Source identity

The isolated source graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 11 paths above are compared with 11-06. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 112,927 characters. The estimate rounds up after dividing by four and excludes this summary. Duration covers the rounded span of indexed check receipts from 18:24:12 to 18:44:07 UTC, including waits. Separate coordinator checks fall outside that measure.

- Existing inputs SHA-256 `65fd249031d0f71b3d16766eae893dde570877dbe8c32b6100e1f61fc57ff890`
- Source SHA-256 `ab60740dbb65263b1d8317559ab28ac75aa92f0132b4d059933392a4004faa3c`
- Per-file manifest SHA-256 `6e38d989509d24584367b74e2d86daec8a32cac71bd367e9ab1fc84381e3e4e6`
- Source graph SHA-256 `9c22a59206d4a181ba07cf19e76a4d8389b324d0c73e22aaaf5207ed2805f445`
- Private index of 29 checks SHA-256 `332b65e6380ea428b68db1fb62dd3a711d9b1c4f5ae0c858b34457935e70f0ca`
- Initial eleven files SHA-256 `86699087d49d33d60a0efc827441db85deb55d1649fbe57b04098c7780379eec`
- Database source graph SHA-256 `ee29547a41122d80a2b63a5bac314815e1fe8f959645e50415afaff009babe78`
- Grouped integration result SHA-256 `89fe23ce0887dfff734dd49f19781826d87663c2d6bf6213bf46d2f097575737`
- Final visibility follow-up log SHA-256 `9d4bacb9ed069c5465e3e0e0ebd6bdba5d2b9a198d34cca57175b451dc911138`
- Run 177 source graph SHA-256 `f8632190f6b24ad14c673e203758ecea00b30d4e9645455c579fa100571e5ff2`
- Run 177 numeric receipt SHA-256 `6d091b5a18bf2e456611666556bb976d3908b3a78148ba3de653b7490444f056`
- Run 191 numeric receipt SHA-256 `f0aaf5ae33160fad2a9db178d54dd642c6bb043186b0aef856ea9d1da8b67bb1`

## Remaining checks

Visual comparison and assistive technology review remain pending. The owner group covers its earlier graph. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 11 source hashes, the aggregate, the graph entries and all 29 indexed checks against their origins. Checked the additional visibility results, the database receipt, both browser input graphs, both builds and the mobile-only exception.
