---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "04"
subsystem: device
tags: [device-link, websocket, replay, cursors, postgres, compatibility]
requires:
  - phase: "08-02"
    provides: Guarded approval outcomes, steer admission and event provenance
  - phase: "08-03"
    provides: Negotiated resume on the current authenticated socket
provides:
  - Per-session commit cursors and ordered receipts for durable device events
  - Bounded in-memory replay with gap reporting and recovery from clock rollback
  - Shared in-flight command execution and replay of the actual sanitized outcome
affects: ["08-05", "08-15", "08-17", "09"]
actuals:
  tokens: 18797
  tasks: 3
  commits: 0
tech-stack:
  added: []
  patterns: [negotiated event receipts, row-locked settlement, connection-bound replies]
key-files:
  created:
    - apps/api/src/modules/device/command-replay.int.test.ts
  modified:
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/link.ts
    - apps/api/src/modules/device/resume.int.test.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-link.test.ts
    - apps/local-runtime/src/device-link.ts
    - packages/contracts/src/device-link.ts
    - packages/protocol/src/index.ts
key-decisions:
  - "Keep event receipts optional on a mutually negotiated resume, independent of ordered shutdown."
  - "Keep retained event IDs separate from the live inventory so a final receipt cannot restart a session."
  - "A redelivery on the current socket can claim a command's single pending reply. Only sanitized completed outcomes enter the bounded cache."
requirements: ["DEV-01"]
requirements-completed: []
coverage:
  - id: D1
    description: A committed event survives a lost receipt without duplicate timeline or usage effects
    requirement: DEV-01
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/resume.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/work-session/event-provenance.int.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: A later event advances after clock rollback and queue pressure requests another reconciliation
    requirement: DEV-01
    verification:
      - kind: unit
        ref: apps/local-runtime/src/device-link.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/daemon.test.ts
        status: pass
    human_judgment: false
  - id: D3
    description: Redelivery preserves a command's outcome and a replacement invalidates a stale acknowledgement
    requirement: DEV-01
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/command-replay.int.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/daemon.test.ts
        status: pass
    human_judgment: false
duration: 20min
completed: "2026-12-14"
status: complete
---

# Phase 8 Plan 04: Committed event recovery and command replay

**After a lost reply, a reconnect uses the Control Plane's committed sequence to recover outstanding events. A repeated command receives the result of its original execution, including a refusal.**

## Source and scope

The isolated candidate began with tree `7c18af89e33f1554273d541225fdecd373d4eaea` plus reviewed changes and plans 08-01 through 08-03. Its parent was `4cd8c086e1424fed89e8b11987537f70316bade8`. Predecessor source digests were `0e8c7f6cdfdec71d8b1af753bd822f6c0c4b92024a77e53280894b73ae2a3fce` for 08-02 and `c35a79cc67db8152b85b485be5e13085b55fd534fd5bf5c3f2c8dc4300194b05` for 08-03.

The listed eleven source and test files have combined SHA-256 `ed483b7a2e860ecd5104d713871333634dfdeb8c6860a91148d20076f0ebc3a6`. The digest uses sorted repository-relative names, each followed by NUL, file bytes and NUL. The unified diff contained 75,187 characters, divided by four and rounded up for the estimate comparison.

All three tasks ran locally from 23:24 to 23:44 UTC on 2026-12-14. This non-Git snapshot has no task commits. The coordinator owns shared planning records, source import, the combined gate, the API image and commits.

## Behavior and regression pointers

1. `packages/contracts/src/device-link.ts` defines the optional `eventReceipts: 1` offer and response. `packages/protocol/src/index.ts` exports the schemas, limits and version. Only a mutually negotiated resume carries outstanding session IDs and committed cursors. The two inventory lists each accept up to 1,000 UUIDs. The reply bounds their union and rejects duplicate cursors. Legacy hello and bare resume, client stream positions, usage acknowledgements and ordered drain retain separate semantics.
2. `WorkSessionService.onHello` collects committed sequences under the tenant and device's session locks. A retained final report does not assert that a runtime is alive. `WorkSessionService.onEvent` checks ownership, sequence, generation, folder, approval and steer admission before advancing. The ordered `link.ts` event branch calls `DeviceHub.onEvent`. A durable receipt goes back on the same current socket after commit. The paired tests in `resume.int.test.ts` block the session row, replace the socket and lose a reply after the real write. They verify a single completion and one usage record and exclude foreign reports, invalid outcomes, duplicate events and ephemeral deltas.
3. `DeviceLink.reconcile` sorts overlapping session reports within their original slots and applies the server's committed marks. `Daemon.forwardEvent` advances above the confirmed and retained sequences. The clock remains a fallback. `device-link.test.ts` covers interrupted sends, late callbacks, mismatched acknowledgements, a stopped and restarted link, pressure by frame count and pressure by byte count. `daemon.test.ts` covers rollback with a live reconnect. The default log holds at most 10,000 frames and 8 MiB, prioritizes maintenance audit reports and exposes a dropped count. Overflow warns without message content and requests another reconciliation.
4. `Daemon.executeOnce` joins repeated deliveries and retains up to 1,000 sanitized command outcomes. The key includes the organization, device and command. Session and kind must also match. File, folder recovery and project creation keep their specialized receipt paths. `DeviceHub.onAck` locks and conditionally settles only this device's pending or sent row. `command-replay.int.test.ts` forces a wait at the update after the row lock, replaces the socket, checks rollback, then observes one committed callback. The daemon tests cover held work, a lost connection, a sanitized failure and a retired reply.

## Verification

All tests used synthetic fixtures, one worker and the shared machine locks. API tests used disposable PostgreSQL and Redis. The counts below overlap across focused and full selections. Early name filters deselected unrelated cases. No tests were disabled.

### Red and green checks

| Task | First observed failure | Passing check |
| --- | --- | --- |
| 1 | The relay lacked the receipt offer in three cases out of 24 in 33.39 s. The client omitted its offer in 1.62 s. An interim assertion cast the microsecond sequence to a 32-bit integer. | After correcting the test cast, the two-file resume and provenance tracer passed all 24 cases in 33.51 s and again in 40.99 s before expansion. The client lost-receipt case passed in 926 ms. |
| 2 | All five focused tests failed in 1.62 s. A restarted sequence fell below the committed cursor. Overlap, both pressure bounds and the interrupted send lacked recovery. | All five passed in 1.83 s. The complete transport and daemon suites passed 210 cases in 56.12 s. |
| 3 | Three daemon assertions failed in 1.67 s. The API accepted a stale reply at a blocked update in one of two cases in 11.46 s. | The daemon cases passed in 1.38 s and the API cases in 10.84 s. Daemon and desktop path checks passed 199 tests in 41.89 s. Command replay, Work Zone and ordered drain passed 26 tests in 29.22 s. |

### Combined selections

| Check | Result |
| --- | --- |
| `pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/contracts.test.ts packages/protocol/src/index.test.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/skills/session-skills.test.ts apps/local-runtime/src/local-folders/folder-{command,dispatch,stage-replay,recovery,stop,relay}.test.ts apps/local-runtime/src/ocw-mcp/relay.test.ts apps/local-runtime/src/session-files.test.ts apps/local-runtime/src/daemon.test.ts apps/desktop/src/shared/project-path.test.ts packages/contracts/src/device-link-skills.test.ts` | 368 passed in 15 files with zero skips. Vitest took 72.25 s and elapsed time was 81 s. |
| `pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/protocol.int.test.ts modules/device/drain.int.test.ts modules/device/resume.int.test.ts modules/work-browser/link.int.test.ts modules/device/command-replay.int.test.ts modules/device/capabilities.int.test.ts modules/work-session/event-provenance.int.test.ts` | 125 passed and one startup-baseline assertion failed in 14 files with zero skips. Vitest took 131.33 s and elapsed time was 132 s. See the fixture correction below. |
| `pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/mcp-replay.int.test.ts modules/work-session/folder-reconnect.int.test.ts modules/work-session/folder-session.int.test.ts modules/local-folders/folder-command.int.test.ts modules/work-session/steer.int.test.ts modules/work-session/browser-approvals.int.test.ts modules/work-session/skills-refresh.int.test.ts modules/work-session/bot-files.int.test.ts modules/device/maintenance.int.test.ts modules/device/device-projects.int.test.ts` | 97 passed in ten files with zero skips. Vitest took 106.01 s and elapsed time was 107 s. |
| `pnpm --filter @ocw/contracts --filter @ocw/protocol --filter @ocw/local-runtime --filter @ocw/api --workspace-concurrency=1 run typecheck` | All four passed in 41 s. The API repeat after adding the startup barrier passed in 34 s. |
| Biome and offline Semgrep 1.178.0 with `.semgrep/rules.yml` | All eleven files passed. Semgrep reported zero findings and zero errors. |
| `pnpm --filter @ocw/desktop build:daemon` | Passed with pnpm 12.8.1, frozen lockfile, offline store, scripts disabled for dependencies and zero downloads. The existing build used its legacy deploy switch. |

The local desktop manifest had a null source commit. The generated daemon contained the negotiated receipt names. Its 5,314,363 bytes matched SHA-256 `5164654ecf52f432c03336f97fef98a3173e52bbed08b99d76e996e54d1f00e0`. The external shrinkwrap matched `e4e19956eb6a2991d77b761fb6a26da9661542ab4303069d9e3cb601348e0907`.

## Deviations from Plan

- **Rule 2 — Ordered event dispatch.** With coordinator approval, `apps/api/src/modules/device/link.ts` passes the actual socket to `DeviceHub.onEvent`. This keeps event receipts on the same ordered chain as the event transaction and leaves the browser fast path intact.
- **Rule 1 — Startup fixture timing.** The combined run hit `event-provenance.int.test.ts` at the baseline comparison for file changes. The start command can set idle while the following two startup events are still pending. The baseline had a zero cursor and two rows, then five rows after drain. The invalid reports were rejected. The local `resume.int.test.ts` helper now awaits its existing ordered drain after startup. The coordinator owns the corresponding baseline drains in the predecessor suite and the combined 24-file rerun. The production validation and rejection assertions remain in force.

## Limits and handoff

The event window and completed-command cache are process-local. Process death loses uncommitted in-memory entries. Overflow reports a gap and permits reconciliation, which cannot reconstruct discarded content. There is no new persistent store, migration or endpoint.

The coordinator retains the DEV-01 handoff pending the integrated compatibility rerun, frozen API image proof and combined acceptance. The desktop graph passed here. No external CI, live provider, Docker build, E2E or deployment ran in this plan execution. Require `pnpm verify` on the exact combined tree before any commit or verification sign-off.

## Self-Check: PASSED

All eleven listed files exist. The source digest and both desktop artifact hashes were recomputed successfully. The summary frontmatter parsed and the changed sources contain no new stubs or disabled tests. This self-check covers the local plan artifacts. The combined acceptance checks above remain with the coordinator.
