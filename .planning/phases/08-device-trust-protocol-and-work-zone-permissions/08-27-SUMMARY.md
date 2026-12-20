---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "27"
subsystem: api
tags: [work-zone, devices, browser, account-pool, mcp, postgres, redis]
requires:
  - phase: "08-19"
    provides: Paired API fixtures and per-request device decisions
  - phase: "08-20"
    provides: Current-link checks for messages in flight
provides:
  - Browser events and frames associated with the sending connection
  - Consistent account slot, usage and sign-in updates after a connection changes
  - Workspace tool results checked at the point of dispatch and reply
affects: ["08-22", "09-15", "10-01"]
tech-stack:
  added: []
  patterns: [short device transactions, conditional relay writes, two real API replicas]
key-files:
  created:
    - apps/api/src/modules/account-pool/testing-pool-handoff.ts
    - apps/api/src/modules/device/relay.ts
    - apps/api/src/modules/ocw-mcp/testing-device-handoff.ts
    - apps/api/src/modules/work-browser/live-handoff.int.test.ts
    - apps/api/src/testing-device-change.ts
  modified:
    - apps/api/src/modules/account-pool/device-frames.ts
    - apps/api/src/modules/account-pool/device-sign-ins.int.test.ts
    - apps/api/src/modules/account-pool/device-sign-ins.ts
    - apps/api/src/modules/account-pool/slots.int.test.ts
    - apps/api/src/modules/browser/live-view.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/index.ts
    - apps/api/src/modules/ocw-mcp/device-calls.ts
    - apps/api/src/modules/ocw-mcp/device-churn.int.test.ts
    - apps/api/src/modules/ocw-mcp/dispatch.ts
    - apps/api/src/modules/ocw-mcp/ocw-mcp-device.int.test.ts
    - apps/api/src/modules/work-browser/events.ts
    - apps/api/src/modules/work-browser/index.ts
    - apps/api/src/modules/work-browser/live-relay.int.test.ts
    - apps/api/src/modules/work-browser/live-relay.ts
    - apps/api/src/modules/work-browser/live.ts
    - apps/api/src/testing-device.ts
key-decisions:
  - "Treat missed notifications as a normal ordering case. Read the current connection again before each independent effect."
  - "Wait for slow operations outside the row lock. Make the send decision while the final check still holds."
requirements-completed: []
actuals:
  tokens: 28967
  tasks: 3
  commits: 0
duration: 78min
completed: "2026-12-15"
status: complete
---

# Phase 08 Plan 27: In-flight device operations

Browser frames, usage and workspace tool calls keep their original device identity when another API replica changes the connection. Each consumer checks the current device before publishing a result. A later connection can proceed independently.

## Results

The tests used the real application against PostgreSQL and Redis with one worker. The peers undergo a normal reconnect, rotation, replacement or revocation while a handler is waiting. The fixture delays a specific notification and lets the handler continue. It checks current operations and independent cleanup as well as discarded late effects.

| Scope | First failure | Passing run | Time | Skips |
| --- | --- | ---: | ---: | ---: |
| Browser relay, focus, profiles and leases | Four late frame cases published the old view | 48 in 6 files | 131.73 s | 0 |
| Pool synchronization, limits and sign-in | Eight slot and twenty sign-in cases accepted delayed changes | 61 in 4 files | 87.40 s | 0 |
| Workspace MCP, socket lifecycle and drain | Six of eight selected cases failed on the original implementation | 49 in 6 files | 116.33 s | 0 |
| Device, pairing, Work Zone, access and permission regression | Additional coverage | 74 in 5 files | 104.74 s | 0 |

API TypeScript, Biome and all twelve offline Semgrep rules passed on the selected implementation. The scan covered 22 files with zero findings. The second full browser run included the extended handoff coverage. The tests keep submitted actions, current reads and expiry separate.

## Deviations from Plan

1. **[Rule 2] Shared test helpers.** Two real API processes need a common way to coordinate a connection change. Added a narrow helper and adopted the same device fixture used in 08-21. The relay helper and its exports keep the connection check shared by the browser callbacks.
2. **[Rule 1] Deterministic cleanup.** The regular inventory pass could retire the old connection before the held callback continued. The fixture releases that independent pass after the callback finishes. Production scheduling is unchanged. The socket and drain suites ran alongside the focused MCP cases.

## TDD Gate Compliance

Every task has an initial failing case and a passing run. This is a local integration handoff. The repository requires verification of the exact combined tree before any commit. No task or metadata commits are claimed here.

## Remaining work

The HTTP transfer and folder checks belong to 08-21. Repeat the cross-plan checks after merging the concurrent desktop negotiation update. Leave DEV-02 and DEV-03 open through joint acceptance.

## Self-Check: PASSED

Verified the 22 source paths against the frozen 08-19 parent and the local check results. Source SHA-256 `f52e2e82cff97038a2f6813a8acc89c6d498397559df8f119b5c898fd4e43a7d`. No new external package, route or database migration.
