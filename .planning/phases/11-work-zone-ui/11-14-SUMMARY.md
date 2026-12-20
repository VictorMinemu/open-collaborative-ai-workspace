---
phase: 11-work-zone-ui
plan: "14"
status: complete
subsystem: work-zone
tags: [desktop, notifications, electron, privacy, work-zone]
requires:
  - phase: 11-05
    provides: "Canonical Work Zone notices and viewer-specific notification decisions"
provides:
  - "Primary-workspace notification deduplication and guarded activation"
  - "Synthetic Electron coverage for five alert sources across four real windows"
affects: [11-20, desktop, notifications]
tech-stack:
  added: []
  patterns: [Canonical source identity, bounded presentation records, activation revalidation]
key-files:
  created:
    - apps/desktop/e2e/work-zone-alerts.ts
    - docs/adr/0094-work-zone-desktop-alerts.md
  modified:
    - apps/desktop/e2e/smoke.e2e.ts
    - apps/web/components/notifications/os-notifier.test.tsx
    - apps/web/components/notifications/os-notifier.tsx
    - apps/web/lib/os-notifications.test.ts
key-decisions:
  - "Require the signed-in primary workspace and retire pending presentation when authority or preferences change."
  - "Keep fixed alert text and verify the route again before focusing the workspace."
requirements: [DESK-06]
requirements-completed: []
duration: 43min
completed: 2026-12-16
actuals:
  tokens: 8815
  tasks: 2
  commits: 0
---

# Phase 11 Plan 14 · Present each eligible Work Zone alert once

**The primary workspace presented five synthetic notifications across four real Electron windows. Secondary windows presented none. One double click produced a single authorized activation.**

## Behavior and trust boundaries

- The primary route subscription, installed origin and current viewer must agree. A desktop flag or URL alone cannot authorize presentation. The notifier rechecks system permission, preferences, foreground route and access after asynchronous reads. Losing the account or an eligible interval retires stale work.
- The deduplication key uses the workspace, organization, recipient, event kind and canonical source. Two sessions on one disconnected device share an episode. The renderer bounds pending reads at 64 and retains at most 2,048 presentations for ten minutes. Remounting preserves the record within the same window. A full restart can present an eligible event again.
- Clicking reads the notice, current session and notice again. The approval must remain actionable or the required follow relationship must still hold. Activation focuses the workspace and opens its permitted route once. It neither decides approvals nor starts a runtime. Fixed copy keeps names, paths, message text and arguments private.

## Test-first evidence

Three of 101 web cases failed in 2.71s when a held read survived a brief identity interruption, Do Not Disturb interval or mute. Retiring work at the interruption keeps the old reply from displaying and permits a later eligible delivery. The rerun passed 101/101 in 2.26s. Expanded coverage passed 108/108 in 3.40s.

| Check on the final graph | Passed | Wall seconds |
| --- | ---: | ---: |
| Notifier and delivery rules | 84 + 24 = 108/108 | 3.552 |
| Desktop alerts and follow notices | 4 + 5 = 9/9 | 229.808 |

Neither job skipped a case. The integration elapsed time includes admission to the disposable database. Biome checked five TypeScript paths in 55ms. The separate type and style job exited zero. The receipts do not isolate compiler duration.

## Electron profile and deviations

The first three attempts failed at the secondary-window stage. The fourth reached the device and session-state check. The failing smoke cases took 22.3s, 24.7s, 22.9s and 47.6s. The revised smoke requires the signed-in fixture, creates the real secondary windows and waits for the device episode before counting. The fifth attempt passed in 40.6s for the case. The sixth passed in 37.4s for the case, with Playwright reporting 1.1 minutes overall. Its recorded job timestamps span 363s including preparation. All 53 hashed smoke inputs match the final graph. The fifth run used earlier versions of the helper and smoke spec.

| Observation | Final smoke result |
| --- | ---: |
| Primary presentations across task completion, task failure, approval, mention and device disconnect | 5 |
| Secondary presentations in chat, file and Quick Chat windows | 0 |
| Windows / sessions / disconnect episodes | 4 / 4 / 1 |
| Activations after two clicks | 1 |

The helper replaced the operating-system notification object with a counting spy. The synthetic workspace used a real API, Electron windows and signed test device. The last two runs produced the same counts. No independent browser notification journey or packaged operating-system presentation was observed here. ADR-0094 is proposed.

## Reproduction commands

These project commands run from the workspace root. The Electron command used its own disposable signed-in profile and matching local services. The table reports the recorded selections with private reporter and scheduler details omitted.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/notifications/os-notifier.test.tsx apps/web/lib/os-notifications.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/desktop-alerts.int.test.ts apps/api/src/modules/work-session/follow-notices.int.test.ts
pnpm exec biome check apps/desktop/e2e/work-zone-alerts.ts apps/desktop/e2e/smoke.e2e.ts apps/web/components/notifications/os-notifier.tsx apps/web/components/notifications/os-notifier.test.tsx apps/web/lib/os-notifications.test.ts
pnpm --filter @ocw/desktop test:smoke
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 6 paths above are compared with 11-05. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 35,257 characters. The estimate rounds up after dividing by four and excludes this summary. Duration covers the rounded span of local receipts from 18:01:43 to 18:44:26 UTC, including waits. The elapsed span includes the isolated smoke runs.

- Existing inputs SHA-256 `17b9b8914ea3bdc4062f6909e4646810c9e1c57bb5522ea0c35791f8215b5c98`
- Source SHA-256 `7b43e661bf7de2e0a3ca082b07b276cc4e8502f6a05ce990699743fc4b9b9658`
- Per-file manifest SHA-256 `de6a237fa71e4ad4e099ed6f4a5e4a8787ded052bf15eedac81d3a213d523c87`
- Baseline graph SHA-256 `31d2e765058ce3374f1fcbc8cf18e68d7112f29246fc1aaeef571cea700e27fb`
- Combined source graph SHA-256 `f8b16d5399b9dc2fcc6544e1f6a76a3aad93f05b6d7938f8903da30d0da00ad1`
- Final web receipt SHA-256 `e4c5b51c667c66595a0fa8fecd1c2d47d091006efd7ad0963020c07bf85a61ae`
- Final database receipt SHA-256 `907ff7311903593da3d37bbde72cb0435e2774237c218f6c21c13e14b81cab91`
- Final smoke input manifest SHA-256 `62c14ea8b338302d9dc03df2feeaac6a49a35f2c88754f8ffbad7f2cdd1eb53c`
- Final smoke log SHA-256 `34fcf8cd1fab82f4cf6378c8b334d24da9f9ccdc286206887e95908011cbc003`

## Remaining checks

Packaged macOS, Windows and Linux notification-center delivery, lock-screen privacy, Do Not Disturb, dismissal and native focus still need separate observation. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 6 source hashes and the aggregate against the combined source graph. Checked both numeric test reports, six smoke outcomes, the final smoke manifest and the two matching synthetic notification records.
