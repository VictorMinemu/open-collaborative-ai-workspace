---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "10"
status: complete
subsystem: web
tags: [work-zone, settings, artifacts, accessibility, policy]
requires:
  - phase: "12-04"
    provides: "Private browser runner and checked reports"
  - phase: "12-05"
    provides: "Revision-checked storage policy and Settings compatibility"
provides:
  - "Explicit storage modes and retention in Work Zone Settings"
  - "Conflict recovery and cancellation of retired administrative changes"
affects: [12-18, 12-31, 12-35, settings]
tech-stack:
  added: []
  patterns: [Changed fields only, revision-aware saves, permission-scoped cancellation]
key-files:
  created: []
  modified:
    - apps/web/components/settings/work-zone-policy-settings.test.tsx
    - apps/web/components/settings/work-zone-policy-settings.tsx
    - apps/web/lib/workzone-policy-queries.ts
    - e2e/tests/work-zone-policy.spec.ts
key-decisions:
  - "Keep drafts local until valid and include the expected revision only for deliberate artifact edits."
  - "Confine optimistic Git site changes to their own cached view."
requirements: [ART-03]
requirements-completed: []
duration: 12min
completed: 2026-12-16
actuals:
  tokens: 14482
  tasks: 2
  commits: 0
---

# Phase 12 Plan 10 · Edit storage policy without restoring stale settings

**An administrator can change storage mode or retention, reload the saved values and recover from a concurrent restriction. Losing management access cancels pending work and removes the controls.**

## Behavior and trust boundaries

- The labeled Cloud Artifact Storage group offers Disabled, Enabled and Encrypted only. Both enabled modes require protection. The explanation stays conditional because the policy view has no live storage health result. Partial views do not expose these edits.
- Retention accepts 7, 30 or 90 days and custom integers from 1 through 3650. Invalid input stays local and disables Save. The form sends only edited fields with an expected revision for storage changes. A separate temporary-folder edit preserves the existing storage values and revision.
- The current organization, user, session and management decision bind each request. A failed, lost or invalidated decision retires cached authority. A later grant cannot validate an earlier response. A 409 refreshes the effective policy and moves focus to the conflict. A transport failure leaves the draft editable.
- The Git sites card shares the endpoint. It now compares its own pending view by identity and cancels on eviction or owner change. A delayed success or rollback cannot overwrite newer restrictions.

## Test-first evidence and corrections

1. The missing section failed 1/56 in 2.738s. The first implementation passed 56/56 in 1.764s, then 71/71 in 2.012s. The same four first-task files passed 71/71 in 2.454s and 1.701s.
2. Failed identity and permission reads left controls visible in 2/73 cases in 2.009s. Including the absent mutation guard yielded 8/79 failures in 1.461s. Guarded requests restored 79/79 in 2.343s, 2.544s and 2.631s. The earlier candidate passed 272/272 and 48/48 in 7.533s and 3.479s.
3. Delayed site success, rollback and eviction failed 3/82 in 2.346s. The corrected selection passed 82/82 in 2.277s. Adjacent Settings and permissions passed 48/48 in 4.064s. The final five-file group passed 275/275 in 8.041s. Web types passed in 9.577s. E2E types passed in 3.521s before the final query and unit test changes. The browser spec stayed unchanged. Biome passed all four paths in 0.214s.

## Protected production-build checks

Attempts 181 and 182 exited nonzero before producing a numeric browser report. Their outcomes provide no case counts. The two completed runs used distinct source and build digests. Each passed setup, required both widths, recorded one attempt per case and reported zero skipped, unexpected or flaky cases. Both cleanups and runner exits succeeded.

| Run | Source selection | Desktop | Mobile | Setup | Passed | Report seconds |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 183 | First task | 3 | 3 | 1 | 7/7 | 36.796 |
| 185 | Final four paths | 4 | 4 | 1 | 9/9 | 44.876 |

The browser checks cover the original policy journeys, saved modes, retention and unrelated edits. Run 185 adds concurrent restriction and role withdrawal. The transport failure branch aborts one request before the API. Conflict and direct denial use the real API. Keyboard handling, focus, touch sizes, axe, both themes, reduced motion and enlarged text are automated observations.

The integration run on the same source graph as 185 passed 65/65 in 194.214s with zero skips. It includes one sharing case, 47 policy cases and 17 audience cases. No second policy-only run is counted.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The local commands omit private scheduler settings. The browser line shows the public selection only. Both runs used the 12-04 protected launcher with a fresh owner-only output directory and validated production build. The selection needs that setup before execution.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/settings/work-zone-policy-settings.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/settings/work-zone-policy-settings.test.tsx apps/web/components/work-zone/new-session-dialog.test.ts apps/web/components/chat/agent-card.test.tsx apps/web/components/chat/work-session-card.test.tsx apps/web/components/chat/thread-panel.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/settings/clone-hosts-card.test.tsx apps/web/components/settings/device-projects-fact.test.tsx apps/web/components/settings/external-mcp-settings.test.tsx apps/web/lib/permission-replay.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json --incremental false
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/components/settings/work-zone-policy-settings.tsx apps/web/components/settings/work-zone-policy-settings.test.tsx apps/web/lib/workzone-policy-queries.ts e2e/tests/work-zone-policy.spec.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/files/delg-sharing-download.int.test.ts apps/api/src/modules/work-session/policy.int.test.ts packages/db/src/work-session-audience.int.test.ts
bash scripts/e2e-isolated.sh --workers=1 --retries=0 --trace=off --project=desktop --project=mobile e2e/tests/work-zone-policy.spec.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 4 paths above are compared with the protected runner and 12-05 Settings input. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 57,927 characters. The estimate rounds up after dividing by four and excludes this summary. Duration is the rounded span of the recorded checks from 19:24:24 to 19:36:39 UTC on 2026-12-16, including waits. The span covers local preparation checks. The protected browser and integration results have their own durations.

- Existing inputs SHA-256 `fe590e86f19e4a9ec5788d3675571ca49a450ade9eb7eb5ec5d5ea3e93ae721d`
- Source SHA-256 `ceb4f0344dbff1833c4d3b98a1bec310baf4ba69c3fcca51be7f09fcbaf3beae`
- Per-file manifest SHA-256 `2c4671cd1171db2ac0acdf0387d258417a34c855ca281602aabb863639d5ec92`
- Baseline graph SHA-256 `27c9f68ec3ccb63dada30be6d3e633f93696c2e79b12015e856c7b5dc817a781`
- Combined source graph SHA-256 `85a99f4626110dff31ac1f406ddfb56bef61101435dbfcf94b4198f805fa27b1`
- Check index SHA-256 `9587d793c3aee81cf32dbcc7ea92517bfcd4354d57df96ada30cda639d2ce08a`
- Command index SHA-256 `528ef145317f69a209531ddf62a6ee1e64380f630912dd7b4f7887679caffa64`
- Run 183 source graph SHA-256 `57b962fd391a054767399aa441cdb6571617649c6da3b62478b73019e1ec79aa`
- Run 183 browser report SHA-256 `0907a472ca3b12fc2a3cfcf17137827cf35dac1744b43710bbb4a4ad8c4aa6c4`
- Run 183 web build SHA-256 `032e40bc22b3f2ceff52883e00e7ecb9066e068cb90eebabfe64adc285411988`
- Run 185 browser report SHA-256 `571d57f766cab057a7b5cbd71eadda2a54c422e95b562c406be8e1c9eb293fc9`
- Run 185 web build SHA-256 `ac97a15629c7ad6be835db46cf8578809b41b70b4655cd33b4708ff7c2365925`
- Combined integration report SHA-256 `274e2e3bd8c30d8d6b56649e150d8388e5ab914a2ca08b18f0d57639826eadd6`

## Remaining checks

Human review of screen-reader labels, focus and the explanation of retention consequences in the shared desktop renderer remains open. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 4 source hashes and the aggregate against the combined source graph. Matched 27 indexed preparation logs, the two sets of four browser input hashes, both protected reports and cleanup statuses, and the three integration files with their numeric results.
