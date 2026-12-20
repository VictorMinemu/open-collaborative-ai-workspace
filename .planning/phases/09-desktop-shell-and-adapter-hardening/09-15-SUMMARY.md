---
phase: 09-desktop-shell-and-adapter-hardening
plan: "15"
type: execute
status: complete
subsystem: work-zone
tags: [checkout, device-link, postgresql, git, queue]
requires:
  - phase: "08-15"
    provides: Signed sockets and command authority checks
  - phase: "08-17"
    provides: Current device generations
  - phase: "08-19"
    provides: Synthetic signed pairing fixtures
  - phase: "09-05"
    provides: The immutable admission and failed start constraint
  - phase: "09-09"
    provides: Physical writer ownership in the Local Runtime
  - phase: "09-13"
    provides: Checked checkout status
  - phase: "09-14"
    provides: Viewer-scoped access and post-wait checks
provides:
  - One durable pending decision for a refused in-place checkout
  - Authorized copy, retry and cancel operations on the original session
  - Preservation of queue order, attached files and the original requester
affects: ["09-16", "09-37", "RUNTIME-10", "RUNTIME-08"]
tech-stack:
  added: []
  patterns: [signed command acknowledgment, compare-and-set, tenant transaction, fresh permission resolution]
key-files:
  created:
    - apps/api/src/modules/work-session/checkout-conflict.int.test.ts
  modified:
    - apps/api/src/modules/device/checkout-negotiation.int.test.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/ocw-mcp/device-calls.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/local-runtime/src/checkout.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/work-session.ts
key-decisions:
  - Use a failed start with no send timestamp as the durable record for a preflight refusal.
  - Keep the pending decision private to the original human requester on the current signed connection.
  - Check all queued authors and uploads again after command preparation before allowing the transaction to commit.
requirements: ["RUNTIME-10", "RUNTIME-08"]
requirements-completed: []
actuals:
  tokens: 19129
  tasks: 2
  commits: 0
duration: "45 min"
completed: "2026-12-15"
---

# Phase 09 Plan 15: Recovering from a busy working copy

**A person can keep the original session, prompts and uploads while deciding whether to retry the original checkout, start a separate copy or cancel their own queued work.**

## Tested inputs

The coordinator supplied the offline graph `0914b` with 6,904 inputs, SHA-256 `096ec148a252a4c5a1b12576edfb3c3314aed9259b405ea5d08bd6a2f67b78f7`. The signed-device prerequisites and exclusive service and hub allocation were confirmed before edits. The preflight included 19 passing signed and legacy PostgreSQL cases across three files in 50.37 s and 259 passing unit cases across two files in 93.22 s.

| SHA-256 coverage | Digest |
| --- | --- |
| Eleven existing input files before edits | `cce437e60aba421006213650bb87a42f891d41db65503e71c9ceed2427d85d7e` |
| Eight files at the repeated tracer gate | `4f524f210db7ce94b3efaa65bbc628c2c3d8b92187f1b74f7fdb919a3568754f` |
| Eight planned source and test paths at completion | `fadaec6dbada224867365e52a0070ab4e13d22f11118412a91df8a1a0cea78c5` |
| Twelve changed paths including reviewed additions | `6f9ecea8db21ecf9ae9f9b1b533a1d4642e7f7c334a66059cfc608328eb9308a` |

Each sorted relative path, a NUL byte, its raw contents and a final NUL byte entered the digest. The summary is excluded. The size estimate uses 76,514 unified-diff characters divided by four and rounded up.

## Task 1. Preserve late refusals

Both physical claim refusals yield a typed error. The daemon checks the repository identity and commit locally. Only a signed checkout negotiation and the exact offered start can return the fixed busy reason and eligibility bit. Redelivery preserves the original result and projects an ordinary refusal when the replacement peer or command lacks the extension. An unrelated adapter diagnostic cannot create a choice.

The hub binds the start to the actual socket write before another callback can run. The service checks the signed authority, latest pending start, project, session and provisioning state under lock. It records the refusal and keeps an eligible session provisioning without dispatching queued work. Replay, stale events and reconnect cannot revive the refused start. Explicit worktrees, bot or proposal starts and ordinary failures keep their terminal behavior.

## Task 2. Decide once

Ordinary in-place launches serialize on the project row. Signed active-writer hints also cover a writer outside the requester's audience. A row alone can defer a launch but cannot prove a committed Git base. Preflight records a failed start in the existing ledger without sending it. The physical claim and the device's worktree checks remain authoritative.

Creation and authorized detail responses can include `checkoutConflict` with `attemptId` and `choices`. The handle binds the original actor, refused command, project, settings, connection and device generation. A list or shared event never carries the offer. `POST /api/v1/work-sessions/:id/checkout` accepts the handle and one of `copy`, `retry` or `cancel`. The route reloads the live controls, project, device and actor and checks the original creation audit. Confirming a copy or retry validates every queued author and the original ordered upload grants, uses a single conditional update and reuses the existing admission path. It checks authority again after command preparation. Revocation rolls back the command, audit and decision together. Cancellation retires only the requester's queued prompts. The audit records the fixed choice without competitor identifiers, paths or content.

## Local verification

Node 24.22.1 and pnpm 12.8.1 used the frozen workspace. Vitest used one worker and real disposable PostgreSQL and Redis under the shared integration slot. The compiler ran through the shared typecheck slot. Counts include repeated selections as separate runs.

| Selection | Outcome | Duration |
| --- | --- | --- |
| Initial daemon regressions | 2 failed, 229 passed | 84.70 s |
| Initial conflict, command replay and negotiation | 3 failed, 10 passed | 41.26 s |
| First daemon and integration tracer | 231 and 5 passed | 82.39 s and 23.88 s |
| Downgrade regression filter | 2 failed, 2 passed, 228 outside filter | 2.86 s |
| Duplicate import during the correction | Collection failed before tests | 1.55 s |
| Full tracer before expansion | 232 daemon and 6 integration passed | 82.74 s and 24.44 s |
| Required repeat before expansion | 232 daemon and 6 integration passed | 80.73 s and 23.44 s |
| Initial decision cases | 4 failed, 53 passed | 44.44 s |
| First decision implementation | 2 failed, 55 passed | 70.99 s |
| Isolated database constraint diagnostic | 1 failed, 6 outside filter | 15.32 s |
| Corrected ledger | 7 passed | 16.25 s |
| Revoked secondary author | 1 failed, 11 passed | 21.35 s |
| Secondary author and bot proposal | 2 failed, 11 passed | 20.39 s |
| Initial green decision, start, prompt files and bot start | 63 passed in 4 files | 73.62 s |
| Initial runtime, inventory, Git, contracts and protocol | 650 passed in 12 files | 132.02 s |
| Compatibility wave before the duplicate capability fix | 148 passed, 1 failed in 15 files | 162.46 s |
| Unchanged checkout trace in isolation | 4 passed | 16.71 s |
| Held grant with identical, withdrawn and restored reports | 15 passed, 1 failed | 24.16 s |
| Corrected decisions, original checkout trace and MCP checks | 73 passed in 8 files | 94.16 s |
| Runtime, inventory, Git, contracts and protocol repeat | 650 passed in 12 files | 121.58 s |
| Full compatibility repeat after the fix | 152 passed in 15 files | 172.83 s |

No required test was skipped. The two narrow diagnostic filters listed above excluded unrelated cases, all of which ran in the full selections. Early type checks caught the callback's error type and a duplicate import. The final five package checks passed in 65 s. Biome passed on all 12 paths. Offline Semgrep 1.178.0 checked the same 12 files with no errors or findings.

### Reproduction

The coordinator's local locks wrap integration and compiler commands. These are the underlying commands on the offline snapshot. Each Vitest invocation used a single worker.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/checkout-conflict.int.test.ts apps/api/src/modules/device/command-replay.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/checkout-conflict.int.test.ts apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/prompt-files.int.test.ts apps/api/src/modules/work-session/bot-start.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/checkout.test.ts apps/local-runtime/src/checkout-binding.test.ts apps/local-runtime/src/git.test.ts packages/contracts/src/work-session.test.ts packages/contracts/src/device-link-skills.test.ts packages/protocol/src/index.test.ts packages/protocol/src/events.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/checkout-conflict.int.test.ts apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/prompt-files.int.test.ts apps/api/src/modules/work-session/bot-start.int.test.ts apps/api/src/checkout-trace.int.test.ts modules/ocw-mcp/device-churn.int.test.ts modules/ocw-mcp/ocw-mcp-device.int.test.ts modules/ocw-mcp/device-principal.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts apps/api/src/checkout-trace.int.test.ts modules/device/checkout-negotiation.int.test.ts modules/work-session/checkout-admission.int.test.ts modules/work-session/checkout-diff.int.test.ts modules/device/command-replay.int.test.ts modules/work-session/checkout-conflict.int.test.ts
pnpm --workspace-concurrency 1 --filter @ocw/api --filter @ocw/web --filter @ocw/local-runtime --filter @ocw/contracts --filter @ocw/protocol run typecheck
```

The static checks used `pnpm exec biome check` and `semgrep scan --config .semgrep/rules.yml --error --metrics=off --disable-version-check --no-git-ignore --jobs=1` on the 12 files above.

## Deviations from Plan

- **Rule 2, typed contention.** The coordinator approved `apps/local-runtime/src/checkout.ts` and `apps/local-runtime/src/daemon.test.ts`. Only the two physical refusal points establish contention. A test covers the same diagnostic from an adapter, replay, downgrade and signed versus legacy delivery.
- **Rule 1, negotiation expectations.** The coordinator approved `apps/api/src/modules/device/checkout-negotiation.int.test.ts`. Its assertions now distinguish a recoverable refusal from an ordinary terminal refusal.
- **Rule 1, preflight and late authorization.** The database rejected a conflict without a matching failed start. The fix uses the existing command ledger and schema. Further tests caught a secondary author losing permission during enqueue and a proposal with no eligible requester. Both now fail closed while retaining the original access decisions.
- **Rule 1, repeated workspace announcements.** The untouched lost-receipt trace once returned `command_unavailable` before reaching checkout arbitration. A controlled test reproduced an identical workspace report interrupting a pending grant. The coordinator approved `apps/api/src/modules/ocw-mcp/device-calls.ts`. Its relay now preserves the negotiated object on an identical report. Withdrawal or a change followed by restoration still invalidates the pending grant. The original trace continues to require the specific busy refusal, one launch and authorized queued authors.

## Limits and remaining work

The local hub must own the authoritative signed socket to offer a decision. A disconnected, unnegotiated or legacy link grants no copy. In-place ownership and actual worktree creation remain device operations. The tests used isolated tenants, signed test peers and disposable local repositories. There were no provider calls, live device enrollments or external CI runs.

Plan 09-16 owns the browser choice and its end-to-end test. Plan 09-37 and the exact combined `pnpm verify` remain open. The coordinator owns the joined daemon and workspace relay, the planning records and all commits. This non-Git snapshot contains no staged files or commits.

## Self-Check: PASSED

The 12 changed source and test paths exist, their combined digest matches this summary and the planned selections completed. No new dependency, skipped required case or unfinished implementation was introduced.
