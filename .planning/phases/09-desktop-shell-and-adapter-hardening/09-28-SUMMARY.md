---
phase: 09-desktop-shell-and-adapter-hardening
plan: "28"
type: execute
status: complete
subsystem: desktop
tags: [device-link, suspend, resume, local-control, checkout]
requires:
  - phase: "09-01"
    provides: Process-wide checkout reservations shared by adapters
  - phase: "09-09"
    provides: Checkout ownership and replay checks
  - phase: "09-18"
    provides: Authenticated local management and per-instance proofs
  - phase: "09-20"
    provides: Protected desktop client and private launch handoff
  - phase: "09-22"
    provides: Private folder recovery and launch-specific capabilities
  - phase: "09-26"
    provides: Installed workspace viewer
  - phase: "09-27"
    provides: Ordered park and signed inventory reconciliation
provides:
  - Current-instance suspend and resume without daemon shutdown
  - Fresh signed admission after a power event, clock gap or network replacement
  - Synthetic checks for one active writer, pending approval and authorized continuation
affects: ["09-29", "09-37", "DESK-05", "DESK-02", "RUNTIME-10"]
tech-stack:
  added: []
  patterns: [authenticated management proof, bounded park, one retirement generation, fresh signed resume]
key-files:
  created:
    - apps/desktop/src/main/power.ts
    - apps/desktop/src/main/power.test.ts
    - apps/desktop/e2e/power.e2e.ts
  modified:
    - packages/contracts/src/local-control.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-link.ts
    - apps/local-runtime/src/device-link.test.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/desktop/src/main/index.ts
    - apps/api/src/checkout-trace.int.test.ts
    - apps/desktop/scripts/packaged-workspace.mjs
    - packages/contracts/src/local-control.test.ts
key-decisions:
  - Keep the daemon and adapter reservations alive while retiring the old socket's admission.
  - Send power notifications only to the verified current desktop instance and never enqueue them.
  - Project offline status only for that instance and discard replies from an earlier power state.
  - Keep development notification injection separate from physical sleep and hardened package tests.
requirements: ["DESK-05", "DESK-02", "RUNTIME-10"]
requirements-completed: []
coverage:
  - id: D1
    description: The active daemon retains the checkout through one fresh signed handshake.
    requirement: DESK-05
    verification:
      - kind: unit
        ref: apps/local-runtime/src/device-link.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/device/power.int.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: A restarted supervisor recovers the same owner without replaying stale commands.
    requirement: DESK-02
    verification:
      - kind: unit
        ref: apps/desktop/src/main/power.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/checkout-trace.int.test.ts
        status: pass
    human_judgment: false
  - id: D3
    description: Reconciliation preserves the original base and one authorized writer.
    requirement: RUNTIME-10
    verification:
      - kind: integration
        ref: apps/api/src/checkout-trace.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 20374
  tasks: 2
  commits: 0
duration: "32 min"
completed: "2026-12-15"
---

# Phase 09 Plan 28. Wake the current desktop runtime

**The verified desktop daemon parks a signed connection while its running turn, pending approval and checkout stay live. A fresh signed handshake rechecks the inventory and authorization before work continues.**

The coordinator provided the isolated `graph-0926` snapshot at SHA-256 `4ad6d42349fab3eff6c5c3a2087e8b1e04bfdfe2f88f397eceb4fb07c57640fb`. Both tasks and their scoped automated checks are complete. The local ordinary arm64 development package passed both injected checks. Physical and signed release qualification remain open.

## Task 1. Retain the active execution owner

The shared management schema requires the supervised instance UUID and a positive issue time. Both commands use the existing one-use authenticated transport. The daemon additionally checks the desktop role, installation lease, active instance, five-second freshness window, cancellation and ordering. A later resume takes precedence over an older suspend. No notification enters the offline log.

Suspend immediately retires command admission, reconnect attempts, authority, renewal and heartbeat. A fully negotiated socket can send its one offered `park` marker in order after earlier events. A matching reply, transport loss, explicit wake or the three-second deadline releases the wait. This is separate from the graceful shutdown drain. Adapters, pending approvals, physical reservations, durable receipts and inventory remain with the daemon.

Resume replaces the transport even if it appeared open. Duplicate notifications coalesce. A fresh signed exchange, proof, inventory and committed cursors precede replay and command admission. A missing wake has a one-heartbeat fallback while the daemon can execute. A gap longer than two heartbeat intervals or a backward clock change fences work on the prior socket even before a delayed timer can run. A genuine current revocation remains terminal.

A regression released a pending app update hold during suspend. The original code reached the adapter once while the link was offline. The daemon now rechecks the active delivery when the hold opens and before turn admission. An unexecuted command has no successful or failed result to cache. The server must redeliver it on an authorized link.

### Tracer evidence

Five source paths at SHA-256 `07bc96bf82e20ba24ac20fc2ffa792c120233684a861b2c5a4351d4d150acb4b` were unchanged across both tracer runs.

| Check | Outcome | Time |
| --- | --- | --- |
| Prior unit selection | 310 passed in three files | 91.14 s |
| Prior device power integration | 7 passed | 13.56 s |
| Device Link regression | 6 failed, 35 outside the name filter | 0.786 s |
| Link and control regressions | 8 failed, 276 outside the name filter | 2.03 s |
| Initial focused implementation | 8 passed, 276 outside the name filter | 3.80 s |
| Additional release-during-suspend regression | 1 failed and 9 passed, 276 outside the name filter | 2.83 s |
| Corrected focused checks | 10 passed, 276 outside the name filter | 2.74 s |
| Runtime, control and signed link | 320 passed in three files | 93.41 s |
| Device power integration | 7 passed | 12.70 s |
| Mandatory tracer repeat | 320 passed in three files | 91.58 s |
| Repeated device power integration | 7 passed | 12.40 s |

## Task 2. Recover the same project and viewer

The main process binds the two Electron power events to the current supervisor. A wake can rediscover a missing daemon through normal startup. The shell never forwards a stale power command to a later installation. While an owner is paired, the authenticated control call uses that exact instance. A new signal cancels the previous wait. Detach, shutdown and ownership changes retire pending callbacks. Locked storage, external ownership, explicit stop and an active lifecycle operation keep their existing guards. The shell rejects status replies requested before a power transition and restores online only through fresh supervision. The existing current-viewer check controls renderer updates.

The PostgreSQL and Redis case uses a synthetic adapter, a temporary Git checkout, a real daemon in the integration worker, authenticated local management and the signed API socket. One session runs while another waits for approval. A competing checkout remains blocked. Two suspend notices produce one park. A new supervisor adopts the same process and two wake notices produce one fresh resume. The original session, event prefix, increasing sequence numbers, committed cursors, checkout base and adapter launches remain intact. A removed member's queued prompt cannot run. The two accepted prompts on the active checkout and the one in the approval session each have one start, completion, acknowledged command and usage unit. The same session is unreadable through a foreign tenant.

The development-only packaged case verifies the ordinary executable and disposable profile before each launch. It pairs against an isolated loopback API, registers one synthetic folder, injects duplicate notifications, checks the shell and device views, closes the shell and signs in again. It checks the same PID, start time, instance and public project id, denies native status before login and counts actual park and resume calls. Failures record bounded numeric steps. No packaged adapter override, live account or physical sleep is used by this case.

### Desktop and integration evidence

| Check | Outcome | Time |
| --- | --- | --- |
| Prior supervisor selection | 38 passed | 0.711 s |
| Prior checkout and queue selection | 9 passed in two files | 39.45 s |
| First desktop selection | New module missing, 38 existing tests passed | 0.920 s |
| Assertions against an inactive listener | 4 failed and 39 passed, no park or wake delivered | 1.98 s |
| Supervised checkout regression | 1 failed waiting for `host_offline`, 4 outside the name filter | 24.29 s |
| Initial desktop implementation | 43 passed | 1.22 s |
| Focused checkout | 1 passed, 4 outside the name filter | 18.62 s |
| Duplicate wake without a paired owner | Expected 3 recoveries, observed 6. Then all 5 passed | 0.805 s and 0.799 s |
| Full desktop and checkout selections | 43 unit and 10 integration passed | 1.12 s and 41.97 s |
| Pre-suspend status reply | 1 failed, 5 passed. The earlier reply incorrectly restored online | 0.806 s |
| Final desktop and supervisor selection | 44 passed in two files | 1.16 s |
| Final checkout and queue selection | 10 passed in two files | 45.35 s |

### Additional verification

| Check | Outcome | Time |
| --- | --- | --- |
| Runtime, Codex and inventory parity | 493 passed in four files | 70.99 s |
| Authentication, pairing, Work Zone, authorization, access, drain and compatibility | 98 passed in nine files | 84.07 s |
| Desktop, CLI, diagnostics and contract enumeration | 859 passed and 1 failed on the earlier command list | 71.34 s |
| Same selection with both new commands | 866 passed in 44 files | 73.99 s |
| Frozen desktop, CLI, diagnostics and control contracts | 867 passed in 44 files | 71.28 s |
| Contracts, Local Runtime, desktop and API type checks | All four passed | 39 s |
| Biome and pinned offline Semgrep 1.178.0 | 12 files passed with zero findings or scan errors | Local |
| Offline package selector | Initially refused the new spec. All eight entry and refusal checks and JavaScript syntax passed after the update | Local |
| Coordinator's isolated arm64 development package | 2 of 2 passed in ordinary mode, including injected power and daemon adoption | 46.925 s for power |

The complete automated selections reported zero skips. Earlier name filters are counted separately above and all those files then ran without filters. The counts overlap across selections. Integration used the shared database slot, type checks used the compiler slot and Vitest used one worker. All fixture credentials were synthetic.

### Reproduction commands

These are the repository-relative selections. The coordinator's local wrappers serialize the integration and compiler runs.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/control-socket.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/power.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/power.test.ts apps/desktop/src/main/supervisor.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/checkout-trace.int.test.ts apps/api/src/modules/work-session/power-resume.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts packages/contracts/src/local-control.test.ts
pnpm --workspace-concurrency 1 --filter @ocw/contracts --filter @ocw/local-runtime --filter @ocw/desktop --filter @ocw/api run typecheck
pnpm exec biome check packages/contracts/src/local-control.ts apps/local-runtime/src/daemon.ts apps/local-runtime/src/device-link.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/daemon.test.ts apps/desktop/src/main/index.ts apps/desktop/src/main/power.ts apps/desktop/src/main/power.test.ts apps/desktop/e2e/power.e2e.ts apps/api/src/checkout-trace.int.test.ts apps/desktop/scripts/packaged-workspace.mjs packages/contracts/src/local-control.test.ts
node --check apps/desktop/scripts/packaged-workspace.mjs
```

## Source identity

| Inputs | SHA-256 |
| --- | --- |
| Nine existing paths before edits | `e7f72bce9241e1c0912fc40a22be3f39df38cd46c373263237b41ba7f850a2cf` |
| Ten plan paths | `ef118ccbc2de95480da5b4b2fef5e03c6c42ba94d9f82511e68a61b31b2c9dde` |
| Two approved additional paths | `057c42ed19a95215dd885af8647a7e3a8c50e9c6ea3ab59b893faaafae5cb85c` |
| All twelve sources | `0c0810c96cb171c96b50731dd181ea727a00afa84d04291b16cc9b2dcaafb783` |
| Sorted checksum manifest | `3205d35e872f93d678bf3d052a7edb7e84b680aec4478440f391c1423d62ed8a` |

Source digests use each sorted repository-relative name, a NUL byte, raw contents and a NUL byte. The summary is excluded. The estimate rounds 81,494 unified-diff characters divided by four up to the next whole token.

## Deviations and corrections

- **Rule 1.** Delivery deferred behind an update hold could outlive its signed link. The admission, prompt and configuration checks now verify that delivery after waiting. A released stale command must be redelivered by the authorized connection.
- **Rule 1.** Duplicate notifications triggered redundant discovery while no owner was paired. An earlier status request could also report online after a park. The shell coalesces discovery and accepts status only for the observed power state.
- **Rule 2.** The coordinator approved the `packages/contracts/src/local-control.test.ts` addition. It keeps the exact command enumeration, runs the existing management proof cases for both operations and rejects malformed, embedded-id and queued requests.
- **Rule 2.** The coordinator also approved `apps/desktop/scripts/packaged-workspace.mjs` to select the ordinary development-only case with the protected reporter. The launcher refuses the alternate proof entry and release environments. The development probe uses the existing PID record's start time and instance ID. The authenticated owner checks the installation, which is absent from the public record.
- **Rule 3.** The manually bound peer in the shared checkout trace no longer enrolls an unrelated second daemon. Every daemon scenario still creates the original signed fixture and the production pairing limit is unchanged.
- The first compiler runs identified incorrect credential and update-hold test types, then an unavailable PID metadata field in the packaged test. All four final type checks passed.

## Installed development check

The coordinator ran `pnpm --filter @ocw/desktop exec node scripts/packaged-workspace.mjs --ordinary power.e2e.ts daemon-adoption.e2e.ts` on the local arm64 pre-hardening development build under the machine lock. The ordinary package exited successfully with both checks passing. The injected Electron power test passed in 46,925 ms. The daemon adoption test also passed. The coordinator verified the same twelve source checksums before and after the run. The package used a disposable profile, mock keychain and synthetic loopback services.

## Remaining gates

The injected event verifies the local development build only. Physical sleep, changed networks on hardware, signed release behavior, hardened packages and other native targets still require separate qualification. Linux requires an explicitly disposable account and isolated keyring. Windows native qualification is still open. Keep the development attachment unavailable to hardened releases.

DESK-05, DESK-02 and RUNTIME-10 remain open for their joined gates. On each physical target, short and extended sleep still require a running turn, pending approval, queued follow-up and observation of `host_offline` from another authorized client. Record the observed delay, original PID, unchanged base, single completion per prompt, absence of orphans or false failures and recovery across network changes. If the OS omits its notification, measure heartbeat and grace recovery separately. No host power operation, installed service change, actual account, external CI, deployment, publication or real provider call occurred in this execution.

No project Git writes, global planning changes or commits were made in this isolated mirror. The coordinator owns the integrated result, planning records and full `pnpm verify` on the exact combined tree before any commit.

## Self-Check: PASSED

All twelve source paths and the summary were checked locally. The source manifest matched the tested files. All complete automated selections passed. The scan found no new production stubs, skipped tests or dependency additions.
