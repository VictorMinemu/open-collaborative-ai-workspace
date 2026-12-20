---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "30"
subsystem: local-runtime
tags: [service, supervisor, custody]
requires:
  - phase: 08-29
    provides: Installation lease and approved running release
provides:
  - Verified supervisor entry for Linux service management
  - Operations bound to the command, peer, account and live grant
  - An approved daemon that stays outside account self-update
affects: ["08-31", "08-32", "09-43"]
key-files:
  created:
    - apps/local-runtime/src/service/linux-service-host.ts
    - apps/local-runtime/src/service/linux-service-host.test.ts
    - apps/local-runtime/src/service/linux-service-policy.ts
    - apps/local-runtime/src/service/linux-service-policy.test.ts
    - apps/local-runtime/src/service/linux-service-ipc.ts
    - apps/local-runtime/src/service/linux-service-ipc.test.ts
  modified:
    - apps/local-runtime/src/cli.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/daemon.test.ts
requirements: [DEV-02, DEV-03]
requirements-completed: []
actuals:
  tasks: 3
  commits: 0
completed: "2026-12-18"
status: complete
---

# Phase 08 Plan 30 · Supervised management and daemon startup

The CLI starts the issued management process only after the supervisor checks the installed release, management policy and service identity. The process receives private authority on its inherited connection. The host rechecks the operation and authorization while that connection is open. The daemon verifies its running entry and lease before work begins and bypasses all account update actions for this profile.

## Local evidence

The initial checks exposed a missing policy and supervisor, incomplete startup wiring and continued access after revocation. The corrected selection exercised enrollment, read-only status, both rotation roles, recovery, revocation, interrupted calls, stale responses, idle ownership and daemon startup. The coding-child case used the compiled checkout helper and a real child with the same user ID. It received no management connection, signing interface or supervisor control material.

The combined selection passed 552 tests in 11 files with one worker. The local runtime typecheck and scoped Biome checks passed. The tests exercise actual process communication with injected system policy. The host-specific Darwin encoding variable was accepted only in the expected shape. No system service was installed or restarted.

## Outstanding evidence

The [service integration](08-31-PLAN.md) and [independent Linux exercise](08-32-PLAN.md) remain separate. This run provides no evidence of a native Linux policy, boot-time provisioning or two-account enforcement. The ordinary installation gains no protected authority.
