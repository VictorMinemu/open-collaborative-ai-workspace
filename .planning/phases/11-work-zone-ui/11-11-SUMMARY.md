---
phase: 11-work-zone-ui
plan: "11"
status: complete
subsystem: work-zone
tags: [terminal, web, accessibility, device-link, ephemeral-output]
requires:
  - phase: 11-09
    provides: "Signed browser device and checkout authority"
  - phase: 11-10
    provides: "Current session roster and panel access"
provides:
  - "Read-only live Terminal with byte offsets and bounded rendering"
  - "Withdrawal and completion handling with no duplicate timeline output"
affects: [11-15, session-panels, work-session]
tech-stack:
  added: []
  patterns: [Current-scope delivery, bounded UTF-8 batches, selectable inert text]
key-files:
  created:
    - apps/web/components/work-zone/terminal-output.test.ts
    - apps/web/components/work-zone/terminal-output.ts
    - apps/web/components/work-zone/terminal-panel.tsx
  modified:
    - apps/web/components/work-zone/event-stream.tsx
    - apps/web/components/work-zone/session-panels.tsx
    - apps/web/lib/use-live-session.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
    - e2e/support/work-zone-device.ts
    - e2e/tests/work-zone-panels.spec.ts
key-decisions:
  - "Keep one active command and at most one pending batch inside the authorized Terminal."
  - "Preserve only the verified prefix after a gap and remove live output from the general timeline."
requirements: [WZUI-06]
requirements-completed: []
duration: 14min
completed: 2026-12-16
actuals:
  tokens: 17628
  tasks: 2
  commits: 0
---

# Phase 11 Plan 11 · Keep live command output in Terminal

**An authorized reader can select and scroll live output in one Terminal tab. Closing the tab or losing access releases the text and queued updates.**

## Behavior and trust boundaries

- Only authenticated ephemeral command frames feed Terminal. Each batch checks the current session and grant. Stream offsets count original UTF-8 bytes. Duplicates add no text. A gap stops the affected stream at its verified prefix and marks the omission.
- The panel handles split control sequences, truncation, completion and reconnect. It exposes selectable text, keyboard scrolling, a Jump to latest action and status announcements. There is no command input, shell or interactive emulator. The transcript, Activity and replay cannot reconstruct the output.
- The current command and one pending batch each allow up to 65,536 bytes and 512 rows across streams. A pending batch also allows at most 256 fragments. Independent tests reached 65,535 bytes at a complete character boundary, 512 rows and 256 fragments.
- The synthetic split-character test measured 1,408 bytes, 129 rows and 202 fragments. One paint and one completion update left zero callbacks. Its 8ms duration measures the reducer and static render. These observations support the in-tree text log and establish no native terminal throughput target.

## Test-first evidence

| Preparation selection | Initial outcome | Passing result | Vitest seconds |
| --- | --- | ---: | ---: |
| Terminal, live session and timeline rows | 5/56 failed in 7.18s | 57/57 twice | 5.34 and 4.47 |
| Query authority | One selected case failed in 1.70s | 112/112 | 3.01 |
| Batch and bounds | 7/13 failed in 4.76s | 14/14 | 3.78 |
| Eight overlapping web suites | Includes 16 Terminal cases | 222/222 | 9.83 |
| Codex and Claude adapter mappers | Two unit files | 80/80 | 1.33 |

The initial implementation left one failing static fixture in 4.24s. It used a closing tag that the wire schema rejects. A separate assertion now covers rejection. A focused withdrawal test exposed a stale grant and filtered 111 other cases. The query change clears both terminal decisions during loss of authority and preserves them on a diff-only refusal. The missing batch owner and a focused 521-row result against a 512-row limit led to trimming before scheduling. The row reproduction took 4.00s and filtered thirteen cases. The full passing selections had no skips.

Narrowing a fixture type corrected the first compiler failure. Formatting corrected earlier style checks. Final web and E2E types passed in 1s and 5s. Biome checked nine files in 211ms. Discovery listed seven entries in 1s.

## Coordinator checks and deviations

The seven planned files gained the query module and its test during preparation. The additional general timeline fix brings the final inventory to ten paths. Eight preparation files are unchanged. The corrected terminal test and event stream supply the other two paths. The final manifest digest below is reconstructed from those ten hashes in sorted path order.

- **Database.** Four integration cases passed in 25.759s including scheduling on the earlier 11-10 graph. The terminal integration file has the same hash in the later browser graph. This job covers the API separately.
- **Duplicate output.** Browser run 192 passed five of seven cases in 78.410s. The Terminal case at line 349 failed on desktop and mobile. The first local reproduction failed 1/17 in 4.43s because the render needed a query provider. With that fixture corrected, 1/17 failed in 3.28s on duplicated command text. Removing the second rendering from the event stream kept content in Terminal after completion across Normal, Verbose and Summary. Four web files passed 96/96 in 8.32s. The recorded follow-up gives its count without the full file list.
- **Signed browser.** Run 196 used the same spec and helper hashes as 192. All 7 cases passed in 78.242s with 737 assertions, including setup. The Terminal cases accounted for 126 desktop and 128 mobile assertions. No skips or retries occurred. Relay, browser and teardown each exited zero. The web compiler passed on that graph in 11s. Seven of ten source hashes match the plan inventory. The panel registry, query module and query test include subsequent changes from the combined panel work.

The browser checked output updates during a burst, manual scroll, completion, acknowledgement progress, cleanup and withdrawal while session reading remained available. The numeric receipt retains totals and durations. It supplies no separate interaction latency value.

## Reproduction commands

Run from the workspace root. The commands omit private scheduling, reporter and output settings. Each selection can overlap earlier ones.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/terminal-output.test.ts apps/web/lib/use-live-session.test.ts apps/web/components/work-zone/timeline-rows.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/workzone-queries.test.ts -t 'withdraws terminal rights'
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/workzone-queries.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/terminal-output.test.ts -t 'limits the rendered command'
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/terminal-output.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/codex/mapper.test.ts apps/local-runtime/src/claude/mapper.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/terminal-output.test.ts apps/web/lib/use-live-session.test.ts apps/web/components/work-zone/timeline-rows.test.tsx apps/web/lib/workzone-queries.test.ts apps/web/components/work-zone/activity-panel.test.tsx apps/web/components/work-zone/session-view.test.ts apps/web/components/work-zone/session-panels.test.tsx apps/web/components/work-zone/session-people.test.tsx --silent=false
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/components/work-zone/session-panels.tsx apps/web/components/work-zone/terminal-output.test.ts apps/web/components/work-zone/terminal-output.ts apps/web/components/work-zone/terminal-panel.tsx apps/web/lib/use-live-session.ts apps/web/lib/workzone-queries.test.ts apps/web/lib/workzone-queries.ts e2e/support/work-zone-device.ts e2e/tests/work-zone-panels.spec.ts
pnpm exec playwright test -c e2e/playwright.config.ts e2e/tests/work-zone-panels.spec.ts --project=desktop --project=mobile --list --reporter=list
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/terminal.int.test.ts
bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/work-zone-panels.spec.ts --workers=1 --retries=0 --project=desktop --project=mobile
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 10 paths above are compared with the 11-10 preparation graph before later panel changes. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 70,511 characters. The estimate rounds up after dividing by four and excludes this summary. The log digest uses the same rule on sorted preparation log filenames and bytes. Duration covers the rounded span of preparation receipts from 18:49:50 to 19:03:43 UTC, including waits. Separate coordinator checks fall outside that measure.

- Existing inputs SHA-256 `e98af982dfb3a9cef382536421739dcc0486cf5e14154b3119ea9e056081608e`
- Source SHA-256 `be49f74b0a8ef2ef9fedda5b6338f542970501381159a6f864a8ad2564b40c43`
- Per-file manifest SHA-256 `3359f3f09e517420bfcfd9286278c836356084bde2ce7bf3922a8bcda8ff7c8f`
- Baseline graph SHA-256 `ee29547a41122d80a2b63a5bac314815e1fe8f959645e50415afaff009babe78`
- Aggregate of 25 preparation logs SHA-256 `43b5abb62f9c47a9707fad761ecf2bc097fc8bbefc1a0688decbf28c06bc63a1`
- Original nine files SHA-256 `fbf04781b116e6ef6711c028d0e74eba7027948986f92818e59d5c9277c00dfe`
- Original manifest SHA-256 `7a15e5fae2d88275757688979a034661ffb003a4f14f54e1eedb8fb89f4248d0`
- Database receipt SHA-256 `e12f7eeb12a2f1175455e00c192fd31d4103fefc06b8c3e1bc6a024203566a4f`
- Duplicate regression log SHA-256 `2cd43785f0e9337fc46dc525feafcf3e9cf94b5eb4abc1d12bac3433df6034fb`
- Four-file follow-up log SHA-256 `b29285332cd81359877bd2b492340ea9cd69a54bbfd222795c38db330b2bab1b`
- Run 196 source graph SHA-256 `d15313d48720f0b64f504528365f31f8fefc8c36badc427dd1a2d90e27ef7219`
- Run 196 numeric receipt SHA-256 `ba8388827e8d5951d2006e6e4fc02342292c38ee6dc37900a0219a272e86e3c4`

## Remaining checks

Visual review and assistive technology assessment remain pending. The standalone Terminal fixture and other signed browser profiles have separate source identities. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 10 source hashes, the source aggregate and the 25 preparation logs. Matched the integration report and browser build, checked run 192 against the same fixture inputs and verified the corrected type check against the run 196 graph.
