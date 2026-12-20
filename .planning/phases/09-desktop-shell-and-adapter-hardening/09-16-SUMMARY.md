---
phase: 09-desktop-shell-and-adapter-hardening
plan: "16"
type: execute
status: complete
subsystem: work-zone
tags: [checkout, worktree, web, accessibility, realtime]
requires:
  - phase: "09-14"
    provides: Viewer-scoped session details and checked checkout projections
  - phase: "09-15"
    provides: A durable pending start and a single-use decision for the original requester
provides:
  - Keyboard and touch controls for an occupied checkout during session creation
  - Recovery of a late device refusal through the existing session detail
  - A two-window signed-device browser scenario with an isolated Git checkout
affects: ["09-25", "09-37", "RUNTIME-10"]
tech-stack:
  added: []
  patterns: [viewer-scoped detail read, one-use confirmation, query invalidation, explicit keyboard focus]
key-files:
  created:
    - apps/web/components/work-zone/checkout-choice.tsx
    - e2e/tests/work-zone-checkout.spec.ts
  modified:
    - apps/web/components/work-zone/new-session-dialog.tsx
    - apps/web/components/work-zone/new-session/surfaces.test.tsx
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/components/work-zone/session-view.test.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
key-decisions:
  - Retain the current request and submit only the selected action and its server-issued attempt id.
  - Read private actions through the authorized session detail and remove them from list and shared snapshots.
  - Register one temporary Git repository on two signed test daemons to force a real delayed refusal.
requirements: ["RUNTIME-10"]
requirements-completed: []
actuals:
  tokens: 16015
  tasks: 2
  commits: 0
duration: "20 min"
completed: "2026-12-15"
---

# Phase 09 Plan 16: Choosing a separate working copy

**A person whose folder is busy can wait, retry, cancel or explicitly choose an eligible separate copy. The original request keeps its session, selected device, mode, prompt and ordered attachments.**

## Task 1. Handle a known conflict during creation

The dialog preserves the draft while the server holds the start. It checks the caller’s authorized detail before displaying a choice, focuses the heading for keyboard access and returns focus to the original prompt after confirmed cancellation. Only a confirmed eligible offer includes **Work in a separate copy**. A waiting user can open the same session. A failed upload keeps the existing composer handoff.

A decision submits only `attemptId` and `choice` to the original session. The query checks the organization, viewer, sign-in, session, owner, status and allowed actions. A synchronous guard prevents duplicate creation and a per-client guard serializes decisions for each session. A missing or contested reply triggers a fresh authorized read. A refused read or decision removes the private offer. A failed status check provides a read-only retry.

## Task 2. Recover a delayed refusal

The open session uses its existing detail query and a separate check of the live session, viewer and prompt rights. Shared updates can trigger a fresh read. Neither a list nor a shared stream can supply the private choice. Disconnection, removal and permission changes cancel old reads and retire cached actions. A provisioning session refreshes on navigation and window focus. The inline control uses the same fixed wording, fits the mobile dock and avoids moving focus away from a person already working.

The Playwright case registers one temporary repository on two independently paired synthetic devices. It verifies a known refusal, keyboard cancellation with the real reply interrupted, a late physical conflict under a different project id, a fresh offer after daemon restart and reload, rejection of the previous attempt and two simultaneous browser confirmations. It checks the real worktree count, directory identity, branch and starting commit, a single uploaded file, prompt identity, one first turn, and the original session remaining online and idle. Both responsive widths use light and dark themes, reduced motion, touch sizing and axe checks.

## Evidence

The source mirror used graph `0915`, SHA-256 `7622f8c9cd7c86ae3f530780a14700d69002e2b7ad84f179d8309b3ae1f161f1`. Node 24.22.1 and pnpm 12.8.1 used the frozen offline workspace with one Vitest worker. Reported groups overlap.

| Check | Result | Time |
| --- | --- | --- |
| Initial dialog and query regressions | 16 failed, 118 passed | 6.58 s |
| First implementation | 134 passed | 5.99 s |
| Added cached-owner regression and explicit reply fixture | 1 failed, 137 passed in each run | 4.80 s and 5.02 s |
| Corrected tracer before expansion | 138 passed in 3 files | 5.98 s |
| Required tracer repeat | 138 passed in 3 files | 5.43 s |
| Initial delayed-choice regressions | 4 failed, 103 passed | 6.17 s |
| Intermediate session-view compile error | 1 file failed to load, 90 passed in 2 files | 5.27 s |
| Corrected delayed-choice selection | 107 passed in 3 files | 5.97 s |
| Daemon, Codex runtime and inventory wave | 481 passed in 4 files | 84.43 s |
| Work Zone components, dialog helpers, live session and queries | 927 passed in 51 files | 35.04 s |
| Final dialog selection including refresh cases | 141 passed in 3 files | 4.73 s |
| Final delayed-choice selection | 107 passed in 3 files | 5.67 s |
| Web, desktop and browser test TypeScript checks | All three passed | 136 s including slot waits |

No test was skipped in the executed selections. Biome checked all eight paths without changes. Offline Semgrep 1.178.0 scanned all eight with zero findings and zero errors. The added code contains no unfinished controls. This change uses the existing API and adds no dependency or permission.

### Reproduction

The compiler checks used the coordinator’s shared typecheck lock. These are the underlying commands in the offline snapshot.

```sh
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/new-session/surfaces.test.tsx apps/web/lib/workzone-queries.test.ts apps/web/components/work-zone/new-session-dialog.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/session-view.test.ts apps/web/components/work-zone/new-session/surfaces.test.tsx apps/web/lib/workzone-queries.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/ apps/web/lib/new-session- apps/web/lib/use-live-session.test.ts apps/web/lib/workzone-queries.test.ts
pnpm --workspace-concurrency 1 --filter @ocw/web --filter @ocw/desktop run typecheck
pnpm run typecheck:e2e
```

### Source identity

| Scope | SHA-256 |
| --- | --- |
| Six pre-existing inputs | `3494bbcc5e639866baeed3c43bd8536b9734826e91e8664d02b509e32edf8f95` |
| Five tracer files before expansion | `7cb60c8a95de66ab8ec4c9ee643d0d2848b244227e045b1c2241d524a8c7b34e` |
| Four production web inputs | `e435d0ed274ec6873e2e81af2f11f3c1d3c3838a1985a8688c1421d85607ef2a` |
| All eight final paths | `2d78905603ab2a23ee12390cf136fc16c08f4ace78fbcc8210ed7f75d7f944df` |

The digest uses sorted repository-relative paths, each followed by NUL, raw contents and NUL. It excludes this summary. The size estimate uses 64,059 unified-diff characters divided by four and rounded up.

## Deviations and corrections

- **Rule 1.** The first implementation accepted a cached owner change without a new detail read. The regression reproduced `accepted` where `denied` was required. Reader identity now includes the observed owner, and a late reply must still match the cached owner.
- **Rule 1.** The initial session-view edit reused a name belonging to the diff guard. The compiler and test loader caught it. The decision guard now has a distinct name. Existing diff and private folder restrictions remain in place.
- **Rule 2.** Delayed-choice tests also exercise invalidation in the plan’s existing query and test paths. All changes stay within the eight assigned files.

## Remaining gates

The coordinator owns the single protected browser run. The browser case has been typechecked. No browser, production build or external CI ran in this execution slot. The protected command is `pnpm exec playwright test -c e2e/playwright.config.ts --workers=1 --project=desktop --project=mobile e2e/tests/work-zone-checkout.spec.ts`. It needs the signed source runtime, qualified Git, local native compiler, synthetic setup and attachment service. The installed shell operation list remains with 09-25. RUNTIME-10 remains open for integrated proof. The coordinator also owns planning updates and the combined `pnpm verify` before any commit. The non-Git mirror has no commits.

## Self-Check: PASSED

All eight assigned inputs exist, the source digest matches the recorded value, and the scoped selections, compiler and static checks passed. The protected browser proof and repository-wide gate remain separate.
