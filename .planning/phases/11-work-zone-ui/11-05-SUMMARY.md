---
phase: 11-work-zone-ui
plan: "05"
status: complete
subsystem: work-zone
tags: [desktop, notifications, approvals, authorization, web]
requires:
  - phase: 11-01
    provides: "Per-viewer session access, cancellation and replay controls"
provides:
  - "A current-recipient Work Zone alert projection on the single notice read"
  - "One desktop popup per eligible event and a fresh access check on activation"
affects: [notices, desktop-transport, work-session]
tech-stack:
  added: []
  patterns: [Per-account deduplication, source revalidation, fixed notification copy]
key-files:
  created:
    - apps/api/src/modules/work-session/desktop-alerts.int.test.ts
  modified:
    - apps/api/src/modules/notice/approval-alerts.ts
    - apps/api/src/modules/notice/routes.ts
    - apps/api/src/modules/notice/service.ts
    - apps/web/components/notifications/os-notifier.test.tsx
    - apps/web/components/notifications/os-notifier.tsx
    - apps/web/lib/notice-queries.ts
    - apps/web/lib/os-notifications.test.ts
    - apps/web/lib/os-notifications.ts
    - e2e/tests/notifications.spec.ts
    - packages/contracts/src/desktop-operations.ts
    - packages/contracts/src/notices.ts
key-decisions:
  - "Reserve a notice ID during lookup and claim an authorized source only immediately before display."
  - "Revalidate the session and exact source before routing a click. Keep approval actions in the session."
requirements: [DESK-06]
requirements-completed: []
duration: 64min
completed: 2026-12-16
actuals:
  tokens: 22085
  tasks: 3
  commits: 0
---

# Phase 11 Plan 05 · Send one eligible desktop alert per Work Zone event

**The primary workspace coalesces repeated notices and opens a session only while the recipient can still read the event.**

## Behavior and trust boundaries

- The authenticated single-notice GET accepts `?workAlert=1` for a strict recipient projection. Ordinary reads, lists and PATCH keep the existing Notice shape. The private approval resolver and Work Zone decide current eligibility.
- Bounded account-scoped reservations survive notifier remounts. A refused lookup cannot suppress a later valid notice. Task completion, failure, a pending approval, a structured mention and device disconnection use fixed text. Preferences, foreground state, permissions, freshness and login are checked again after the lookup.
- Two followed sessions on one device yield one alert per recipient per disconnect episode. Direct mentions and approvals share source identity with follower notices. Resolution or resync triggers another source check. A click refreshes the notice and session and rechecks the source before focusing the validated route. Only scratch expiry links offer conversion.

## Test-first evidence

1. **Racing IDs.** The first targeted case issued zero reads for two notice IDs and failed in 1.86s. It passed in 1.84s after adding the primary lookup. Complete web runs passed 32/32 in 1.85s and 1.90s. Integration passed 27/27 in 37.19s and 34.57s before expansion.
2. **Eligible sources.** A targeted integration case returned the ordinary notice instead of recipient data. The first web selection failed 16 cases. Expanding transition coverage exposed 21/68 failures. After the source and suppression checks, 68/68 passed. Three further overlap cases failed on mention ordering and resync. The full rerun passed 73/73 in 1.96s. Five integration cases passed in 51.94s.
3. **Activation.** Four focused cases failed on conversion links and fresh reads. The full pair passed 95/95 in 2.51s. Three of five further cases found a missing second read during resolution or resync. All five passed after that correction. Focused web filters excluded 5, 32, 68, 89 or 93 unrelated cases and the approval probe excluded one integration case. Final full selections had no skips.

## Browser controls

Each group includes one setup case and recorded zero retries and exit code 0.

| Run | Passed | Assertions | Seconds |
| --- | ---: | ---: | ---: |
| 166 | 13/13 | 671 | 75.659 |

## Commands and results

| Selection | Passed | Vitest seconds | Wall seconds |
| --- | ---: | ---: | ---: |
| Notifier and notification helpers | 98/98 | 2.44 | 3 |
| Expanded web callers including that pair | 202/202 | 20.38 | 21 |
| Desktop transport and contracts | 95/95 | 3.24 | 4 |
| Four PostgreSQL integration files | 36/36 | 130.68 | 131 |

API, web, desktop, contracts and E2E typechecks passed in 89s, 23s, 5s, 5s and 6s including queue time. Biome checked 12 files and retained an existing informational template suggestion for meeting links. The commands below cover the complete selections.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/notifications/os-notifier.test.tsx apps/web/lib/os-notifications.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/desktop-alerts.int.test.ts apps/api/src/modules/notice/notices.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/desktop-alerts.int.test.ts apps/api/src/modules/notice/approval-push.int.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/notifications/os-notifier.test.tsx apps/web/lib/os-notifications.test.ts apps/web/lib/notice-*.test.ts apps/web/components/agent/notices/*.test.tsx
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/desktop-operations.test.ts packages/contracts/src/notices.test.ts apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/desktop-alerts.int.test.ts apps/api/src/modules/notice/notices.int.test.ts apps/api/src/modules/notice/approval-push.int.test.ts apps/api/src/modules/work-session/follow-notices.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p apps/desktop/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/api/src/modules/notice/approval-alerts.ts apps/api/src/modules/notice/routes.ts apps/api/src/modules/notice/service.ts apps/api/src/modules/work-session/desktop-alerts.int.test.ts apps/web/components/notifications/os-notifier.test.tsx apps/web/components/notifications/os-notifier.tsx apps/web/lib/notice-queries.ts apps/web/lib/os-notifications.test.ts apps/web/lib/os-notifications.ts e2e/tests/notifications.spec.ts packages/contracts/src/desktop-operations.ts packages/contracts/src/notices.ts

# Reproduce the plan selections separately. The recorded groups above may overlap.
bash scripts/e2e-isolated.sh e2e/tests/notifications.spec.ts e2e/tests/notification-prefs.spec.ts --project=desktop --project=mobile
```

## Deviations and ownership

Five supporting files joined the seven planned paths. The notice service, route and approval resolver supply the projection. The notice and desktop operation contracts restrict its use. Playwright discovery initially rejected worker recording settings in a nested group. Moving them to file scope restored discovery of 13 cases.

## Source identity

Compared the 12 listed paths with 11-01. The source digest uses each sorted relative path, a zero byte, the file bytes and a zero byte. The summary is excluded. The token estimate uses the 88,340 characters in the unified diff divided by four and rounded up. This measures source size only. Duration is the rounded span of local receipts from 17:05:42 to 18:09:33 UTC, including waits.

- Existing inputs SHA-256 `d87625d7781447f5a9f35f6613d47d905e4b2ea5204b556abc72e25d85f49daf`
- Source SHA-256 `bde570cd30959e80aa5c765e8e58cde690f2a2399fdcae954d4c44cb577e9b5a`
- Per-file manifest SHA-256 `73c134309ecdf47f80e267607dd9e13c50b9c583f0d491f9c6ed2bd25f9354cc`
- Private index of 41 checks SHA-256 `c7191b93d7ea53edb7f475bc5b8f894926bd98257091b01ed0c0d522520a6217`
- Run 166 numeric receipt SHA-256 `f976872ddf87e38a8de8e5431a1aea52f3cd146187fa59bead29160074f1f066`

## Remaining checks

The browser run covers the shared renderer. Packaged desktop notification delivery and activation still require native checks. The coordinator retains the combined `pnpm verify` gate before any commit. Requirements remain open.

## Self-Check: PASSED

Verified all 12 source hashes, the aggregate and all 41 indexed receipts against their recorded origins. Cross-checked the numerical browser results separately.
