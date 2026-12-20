---
phase: 09-desktop-shell-and-adapter-hardening
plan: "09"
subsystem: work-zone
tags: [local-runtime, git, checkout, device-link, session-events]
requires:
  - phase: "09-01"
    provides: Single-writer admission through the daemon and API
  - phase: "09-04"
    provides: Verified native checkout guard and physical writer lease
  - phase: "09-05"
    provides: Immutable checkout observation and negotiated start contract
  - phase: "09-08"
    provides: Current runtime controls and launch checks
provides:
  - Full session identity branches at a pinned commit with verified physical ownership
  - Private checkout records retained across restart and detached HEAD
  - Current socket checkout negotiation and ordinary event replay
affects: ["09-12", "09-13", "09-14", "09-15", "09-16", "09-28", "09-37"]
tech-stack:
  added: []
  patterns: [short repository allocation lock, independent writer leases, atomic first publication, socket-specific admission]
key-files:
  created:
    - apps/local-runtime/src/checkout-binding.ts
    - apps/local-runtime/src/checkout-binding.test.ts
  modified:
    - apps/local-runtime/src/git.ts
    - apps/local-runtime/src/git.test.ts
    - apps/local-runtime/src/checkout.ts
    - apps/local-runtime/src/checkout.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/api/src/checkout-trace.int.test.ts
    - apps/local-runtime/src/device-link.ts
    - apps/local-runtime/src/device-link.test.ts
key-decisions:
  - "Capture one commit under the repository lock, verify the worktree and recheck it under its writer lease."
  - "Persist only the scoped digest, physical identities, linked ownership and original observation. Missing history remains unknown."
  - "The current delivery alone can report admission. The receipt log retains the ordinary event and original sequence."
requirements: ["RUNTIME-08", "RUNTIME-10"]
requirements-completed: []
coverage:
  - id: C1
    description: Sibling worktrees and aliases maintain independent physical writer ownership
    requirement: RUNTIME-10
    verification:
      - kind: unit
        ref: apps/local-runtime/src/git.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/checkout.test.ts
        status: pass
    human_judgment: false
  - id: C2
    description: Restart and later Git commits preserve the original observation
    requirement: RUNTIME-08
    verification:
      - kind: unit
        ref: apps/local-runtime/src/checkout-binding.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/daemon.test.ts
        status: pass
    human_judgment: false
  - id: C3
    description: Paired production endpoints exchange checkout metadata only on an eligible current start
    requirement: RUNTIME-08
    verification:
      - kind: unit
        ref: apps/local-runtime/src/device-link.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/checkout-trace.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 24335
  tasks: 3
  commits: 0
duration: 29min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 09: Isolated checkout allocation, recovery and admission

**A work session can reopen its verified checkout after a restart. Its first commit remains fixed when the adapter commits new work or detaches HEAD. The ordinary event stream never carries that observation or the internal start ID.**

## Source and scope

The private integration snapshot contained the reviewed 09-01, 09-04, 09-05 and 09-08 inputs. The coordinator merged the signed 08-15 client before daemon changes and its API before the paired traces. There was no repository metadata in this snapshot. Git operations ran exclusively inside temporary synthetic test repositories. The tests used a locally compiled existing native guard, synthetic credentials, loopback sockets, disposable PostgreSQL and Redis, and the application role through `withTenant`. No dependency was added. There was no live enrollment, provider call, external CI, deployment or change to a user checkout.

- Nine original source paths at their assigned handoffs had SHA-256 `ea3eaec654f22c48f296df545bafac37e9a0eb3bddb82adb8820b4f3f6d5b1d9`.
- The eleven final source paths have SHA-256 `cf4fb8d4b029d69f55c2e302268c01b494d1be1c6127c4d44d179460db37e9dc`. The digest covers each sorted relative name, NUL, bytes and NUL, excluding this summary. The unified diff measured 97,340 characters or 24,335 units.
- Started 02:10:54 UTC and completed 02:39:35 UTC on 2026-12-15.

## Accomplishments

1. The allocator serializes repository metadata changes independently of execution. It creates a fresh branch with the full session ID and an immutable commit. It checks worktree registration, common and administrative Git directories, physical root, branch and commit. A linked checkout can reopen only with its protected ownership record. Planted paths, stale registrations, changed refs and redirected metadata fail closed. A dirty parent and sibling writers remain intact.
2. Before adapter startup the daemon publishes a bounded record without overwriting a concurrent first writer. It binds the deployment, authenticated organization and device, project, session, tree and original observation. POSIX files and directories use owner-only permissions. The daemon checks the record again under the writer lease and before adapter effects. Unknown legacy history stays unknown. A missing isolated checkout never silently redirects execution to the parent. Tests cover SHA-1, SHA-256, plain folders, unborn branches, detached HEAD, failed launches, replacement races and restart without a runtime ID.
3. The daemon offers checkout only after the exact native target answers a probe on a throwaway directory. A matching welcome and any required resume acknowledgement enable the extension. The original current command delivery supplies the observation once. Adapter-supplied fields are discarded. Ordinary starts retain their sequence on replay, across upgrades and downgrades. Different owners cannot receive the retained log. The real paired API accepted commit A after the delayed fixture advanced to B and exposed only the ordinary start. The signed fixture independently covered the proof handshake and late delivery.

## Local verification

All required selections ran with one worker. The database groups ran serially through the coordinator's PostgreSQL slot. Vitest durations exclude slot wait time.

| Check | Before the change | Passing result |
| --- | --- | --- |
| Allocation tracer | 14 failed, 224 passed in 55.33 s. The original allocator reused unowned targets and short branches. | 251/251 in 64.07 s and the mandatory repeat 251/251 in 61.28 s |
| Additional allocation checks | Redirected metadata failed 1/24 in 8.59 s. A changed commit and a retired owner failed 2/20 in 8.55 s. | Metadata passed 24/24 in 7.50 s. Both launch guards passed in the tracer. |
| Binding and daemon | 15 failed, 207 passed in 48.75 s. The binding module and pre-launch record were missing. | 222/222 in 56.95 s |
| Bound peer and admission | 1 failed, 9 passed in 19.80 s. The peer could not load the binding module. | 10/10 in 22.90 s |
| Current welcome, resume and replay | 8 failed, 235 passed in 63.52 s. Checkout offers, stale owner checks and replay redaction were missing. | 243/243 in 66.43 s |
| Production daemon and API | 1 failed, 18 passed in 32.37 s. Admission remained null after the delayed start. | 19/19 in 26.60 s |
| Record replacement and legacy upgrade | 1 failed, 44 passed in 16.85 s. A replaced record was accepted during lease acquisition. | 45/45 in 16.99 s |
| Final unit group | All changed producers, the Codex adapter and inventory consumers | 551/551 across eight files in 84.32 s |
| Final integration group | All checkout traces, tenant authorization, pairing, compatibility, ordered drain, resume and command replay | 131/131 across fourteen files in 122.28 s |

The final unfiltered selections passed all 682 tests with zero skips. A diagnostic name filter during task 3 ran eleven tests in 4.14 s and excluded 232. All 232 ran in the complete selections.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/git.test.ts apps/local-runtime/src/checkout.test.ts apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/checkout-binding.test.ts apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/checkout-trace.int.test.ts apps/api/src/modules/work-session/checkout-admission.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/checkout-trace.int.test.ts apps/api/src/modules/device/checkout-negotiation.int.test.ts apps/api/src/modules/work-session/checkout-admission.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/checkout-binding.test.ts apps/local-runtime/src/device-link.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/checkout.test.ts apps/local-runtime/src/checkout-binding.test.ts apps/local-runtime/src/device-link.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/checkout-trace.int.test.ts apps/api/src/modules/device/checkout-negotiation.int.test.ts apps/api/src/modules/work-session/checkout-admission.int.test.ts device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts modules/device/resume.int.test.ts modules/device/command-replay.int.test.ts
pnpm --filter @ocw/api --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck
```

The final API and Local Runtime typechecks passed in 39 s including slot time. `pnpm exec biome check` passed on all eleven source paths. Offline Semgrep 1.178.0 with `.semgrep/rules.yml` scanned the eleven paths with zero findings and zero errors.

## Deviations from Plan

- Task 2 exposed the already measured physical identities on the local lease. Task 3 exercised that lease helper during capability detection. Both changes remained inside the declared checkout module.
- The replacement regression showed a gap between reading the record and acquiring the writer lease. The daemon now validates the same protected record after that wait and before adapter effects. Late callbacks lose the observation even if the replacement takes over an ordinary command reply.
- The coordinator owns shared planning state, review, and the full exact-tree local `pnpm verify` gate. No task or metadata commits were made.

## Remaining gates

RUNTIME-08 and RUNTIME-10 remain open. Plan 09-12 covers continued writer fencing and descendant recovery. Plans 09-13 and 09-14 own the user-facing Git projections. Plans 09-15 and 09-16 own the contention choice, authorization and recovery flow. Installed desktop wake, packaged cross-platform guard verification and final phase qualification remain open. This run exercised the local host only. Windows profile ACL inheritance was not qualified.

## Self-Check: PASSED

The summary parsed and a second implementation reproduced the digest from its eleven declared source paths. The changed lines introduced no stubs, skipped tests, or live credentials.
