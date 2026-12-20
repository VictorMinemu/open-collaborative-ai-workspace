---
phase: 09-desktop-shell-and-adapter-hardening
plan: "01"
subsystem: local-runtime
tags: [checkout, device-link, git, resume, approvals, postgres]
requires:
  - phase: "08-04"
    provides: Authenticated resume, committed event cursors and single command execution
provides:
  - A process-wide checkout reservation shared by runtime adapters
  - An in-memory revision captured before the first runtime effect
  - A paired API, PostgreSQL and daemon regression for reconnect and revocation
affects: ["09-04", "09-09", "09-10"]
actuals:
  tokens: 13584
  tasks: 2
  commits: 0
tech-stack:
  added: []
  patterns: [physical directory identity, generation-bound release, transfer cleanup]
key-files:
  created:
    - apps/local-runtime/src/checkout.ts
    - apps/local-runtime/src/checkout.test.ts
    - apps/api/src/checkout-trace.int.test.ts
  modified:
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/device-link.test.ts
    - apps/local-runtime/src/skills/session-skills.test.ts
key-decisions:
  - "Hold the physical tree through reconnect. Keep Git worktree identity separate from shared repository metadata."
  - "Record commit, unborn or ordinary directory state on the local binding. Keep those details off the wire."
  - "Release only the matching generation after adapter cleanup and outstanding writes have unwound."
requirements: ["RUNTIME-05", "RUNTIME-08", "RUNTIME-10", "DESK-05"]
requirements-completed: []
coverage:
  - id: A1
    description: One authorized writer reaches a disposable Git checkout in the capped mode
    requirement: RUNTIME-10
    verification:
      - kind: unit
        ref: apps/local-runtime/src/checkout.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/checkout-trace.int.test.ts
        status: pass
    human_judgment: false
  - id: A2
    description: A live writer survives a lost receipt while the queue rechecks author access
    requirement: DESK-05
    verification:
      - kind: integration
        ref: apps/api/src/checkout-trace.int.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/device-link.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/daemon.test.ts
        status: pass
    human_judgment: false
duration: 21min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 01: One checkout writer across reconnect

**The daemon holds one checkout through a lost event receipt. The replayed prompt and eligible follow-up each produce one answer and one usage record. Removing a grant prevents the queued author from starting another turn.**

## Source and scope

The isolated candidate started from coordinator SHA-256 `3773953789b265ab5ca09ad2a6051c88882d5f300700079de6edcbb60eefb4e2` with the reviewed 07.29–07.39 baseline and 08-01 through 08-04. The coordinator confirmed 319 passing cases in 31 PostgreSQL suites, a tested daemon bundle, both protocol endpoints and a real API image at that handoff.

The listed files have SHA-256 `b43d798c01f49c4875e1d5e42613ccc00dc62e9237a9585a1070a3a6214626d7` using sorted repository-relative names, each followed by NUL, file bytes and NUL. The unified diff contained 54,334 characters. The estimate comparison divides that by four and rounds up. Work ran from 23:54 UTC on December 14 to 00:15 UTC on December 15, 2026. There were no task commits in the non-Git snapshot. The coordinator owns the central records and combined acceptance.

## Behavior and regression pointers

1. `checkout.ts` resolves the canonical directory, reads physical volume and directory identities, detects overlapping ordinary roots and checks the selected Git root. The check and insertion in the process-wide map are synchronous. Git inspection uses fixed read-only arguments, disabled optional locks and bounded output. A binding records the commit, an unborn repository or a non-Git directory. Errors use the fixed `checkout_busy` and `checkout_unavailable` labels.
2. `Daemon.launchSession` claims the selected tree before skills or adapter startup. The daemon checks registration, private-folder exclusions, current ownership and the local permission gate again after asynchronous work. The private folder executor keeps its own authority and recovery path. Callback identity and `retireSession` fence release through adapter retirement. `CheckoutBinding.withWrite` retains the reservation through transfer cleanup. A stopped session cannot publish a late transfer.
3. `checkout.test.ts` covers a paused launch, nested and alias registrations, independent Git worktrees, ordinary directory overlap, partial launch cleanup, revision retention, a moved tree, stale registration and a retired callback. `daemon.test.ts` replays a transfer on a new socket, stops the session with its GET pending and verifies one request, no late file and an eventual successful successor. `device-link.test.ts` distinguishes unreported and empty inventories and rejects commands from retired and unready sockets.
4. `checkout-trace.int.test.ts` pairs through the supported API, starts the public daemon with a recording fake adapter and uses a disposable committed Git project. The first test checks the original revision, the `plan` cap, a single launch marker, one answer, one usage record and foreign-tenant exclusion. The second cuts the socket just after the real prompt-start transaction commits. The replacement confirms the current session, receives that cursor and retries the same command ID. A stale terminal frame cannot release the checkout. The run records one process ID, one launch, three command deliveries, two distinct executions, two acknowledgements, two transcript messages and two usage records. Revocation leaves the queued third prompt failed without a permission mode or a dispatch.

## Verification

The tests used disposable profiles and synthetic inputs, one worker, local PostgreSQL and Redis, the application database role and `withTenant`. Name-filtered development runs deselected unrelated cases. The final groups below ran without filters or disabled tests. Counts overlap across runs, including the ordered shutdown suite.

### Reproduced failures

- The first three unit cases failed in 2.21 s. The first barrier observed two calls to `runtime.start`, the alias was admitted and a failed launch skipped cleanup. The paired fixture initially selected an unreported project field. With a uniquely named registered project, the paired API case reproduced two launches at the one-launch assertion in 10.58 s. Five focused unit cases passed in 2.25 s and the paired case passed in 15.07 s. Before expansion the repeated tracer passed six unit cases in 1.82 s and one paired case in 13.36 s, including a physical launch marker and a separate worktree.
- The initial wider daemon run showed eight failures among 213 tests in 59.15 s. A real transfer interrupted by reconnect first needed the negotiated readiness barrier. It then admitted a successor while the first GET was pending in 2.00 s. The two targeted transfer and inventory cases passed in 1.97 s. Three self-update fixtures with the control socket disabled still failed in the next full run. After registering their separate projects directly, all 215 daemon and transport cases passed in 62.05 s.
- Three of ten checkout regressions failed in 2.74 s. A substituted directory, registration removal during selection and a lost Git marker all allowed admission. All ten passed in 1.91 s after adding the identity, overlap and admission checks. The paired reconnect and grant-revocation cases passed together in 11.75 s.
- The expanded unit selection reported 449 passes and one failure in 71.76 s. The skills cache fixture waited for an application event from a second session on the same tree. With separate working directories all twelve skill cases passed in 3.24 s.

### Complete selections

Run each file selection with `pnpm exec vitest run --project <project> --maxWorkers 1` from the repository root. The final two columns show Vitest duration and elapsed time including the shared machine lock.

| Project and file arguments | Result | Vitest | Elapsed |
| --- | --- | --- | --- |
| unit `apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts apps/local-runtime/src/checkout.test.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/session-files.test.ts apps/local-runtime/src/skills/session-skills.test.ts` | 450 passed in 8 files | 67.14 s | 95 s |
| unit `apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts` | 563 passed in 37 files | 56.20 s | 116 s |
| integration `apps/api/src/checkout-trace.int.test.ts apps/api/src/modules/device/resume.int.test.ts apps/api/src/modules/device/drain.int.test.ts apps/api/src/modules/device/command-replay.int.test.ts apps/api/src/modules/work-session/event-provenance.int.test.ts` | 33 passed in 5 files | 53.94 s | 54 s |
| integration `modules/work-session/turn-mode.int.test.ts modules/work-session/bot-dispatch.int.test.ts modules/agent-channel/work-session-taint.int.test.ts modules/work-session/start.int.test.ts modules/work-session/steer.int.test.ts modules/work-session/folder-reconnect.int.test.ts modules/work-session/usage-receipts.int.test.ts` | 97 passed in 7 files | 84.85 s | 131 s |
| integration `device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts` | 89 passed in 9 files | 83.14 s | 93 s |

The earlier five-file recovery check also passed all 33 cases in 59.60 s. The full selections include 08-04 event provenance, transport and command replay, desktop path handling, Work Zone, resume and ordered shutdown. The API typecheck initially reported concurrent device-proof fixture changes. The runtime and API both passed on the earlier repeat in 84 s including the lock. The final `pnpm --filter @ocw/local-runtime --filter @ocw/api --workspace-concurrency=1 run typecheck` passed for the runtime. The API step reported nine TS2339 diagnostics solely in the concurrent 08-07 test, `modules/device/device-views.int.test.ts` lines 124–148, while its active-session projection was being implemented. The two-package run took 127 s including the lock. The 08-07 owner confirmed the in-progress change. The coordinator will rerun the combined compiler checks on frozen sources. `pnpm exec biome check` passed all seven paths. Offline Semgrep 1.178.0 with `.semgrep/rules.yml` scanned all seven paths with zero findings and zero errors.

## Deviations from Plan

- **Rule 1 — Late transfer after stop.** The reconnect regression required a production fix in the existing runtime files from task one. The daemon keeps the old writer reserved through cleanup and returns the existing `not_running` refusal before publishing a retired transfer.
- **Rule 1 — Independent checkout fixtures.** Maintenance, browser and self-update fixtures now use different temporary projects for simultaneous writers. With coordinator approval, the additional file `apps/local-runtime/src/skills/session-skills.test.ts` uses three independent temporary Git checkouts under one daemon. The shared bundle cache, download count and pruning assertions are unchanged.
- **Rule 2 — Recheck registration and physical root.** Admission fails closed on redirection or removal. Overlapping ordinary and Git roots still conflict if the marker disappears.

## Threat Flags

| Flag | File | Mitigation |
| --- | --- | --- |
| Local filesystem inspection | `apps/local-runtime/src/checkout.ts` | Canonicalize registered directories, check ancestry and identity, reject ambiguous Git state, suppress Git diagnostics and release only the exact reservation. |

## Remaining gates

This candidate demonstrates in-process ownership, a stable process ID across a simulated link loss and an in-memory starting revision. Native locks across processes and targets belong to 09-04. Durable revision recovery and linked-tree allocation remain with 09-09. Physical sleep, packaged comparisons, the signed fixture after 08-15 and 08-19 and the combined review remain open. The existing device pairing path is unchanged. No new dependencies, Docker build, E2E run, external CI, publication, real provider or live signing was used here.

Require `pnpm verify` on the exact combined tree before any commit or acceptance sign-off.

## Self-Check: PASSED

The summary frontmatter parsed. All seven source and test files exist, and a second digest implementation confirmed their recorded SHA-256. The changed lines contain no new stubs or disabled tests. This check covers the local artifacts. The combined API compiler rerun remains with the coordinator.
