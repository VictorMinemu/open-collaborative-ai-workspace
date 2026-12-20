---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "03"
subsystem: device
tags: [device-link, websocket, resume, replay, postgres, compatibility]
requires:
  - phase: "08-01"
    provides: Shared protocol validators and rejection of queued hello after an unsupported version
provides:
  - Negotiated inventory confirmation before command replay on one authenticated socket
  - Protection against revoked handshakes and stale reconciliation at a database lock
  - Legacy welcome, offline grace, binary transport and ordered shutdown regressions
affects: ["08-04", "08-15", "08-17"]
actuals:
  tokens: 14021
  tasks: 2
  commits: 0
tech-stack:
  added: []
  patterns: [socket-bound handshake state, transactional current-socket checks]
key-files:
  created:
    - apps/api/src/modules/device/resume.int.test.ts
  modified:
    - packages/contracts/src/device-link.ts
    - apps/api/src/modules/device/link.ts
    - apps/api/src/modules/device/hub.ts
    - apps/local-runtime/src/device-link.ts
    - apps/local-runtime/src/device-link.test.ts
    - apps/local-runtime/src/skills/session-skills.test.ts
key-decisions:
  - "Keep version 1 and negotiate resume independently from ordered shutdown and runtime capabilities."
  - "An omitted resume inventory overrides the hello snapshot with unknown. An empty array reports no live sessions."
  - "Restore the daemon's initialization, heartbeat and offline replay only on a validated legacy welcome or the negotiated acknowledgement."
requirements: ["DEV-01"]
requirements-completed: []
coverage:
  - id: D1
    description: A current authenticated peer confirms its live inventory once before replay of pending and previously sent commands
    requirement: DEV-01
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/resume.int.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/device-link.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Revocation and replacement prevent late welcome, stale session restart and late binary dispatch
    requirement: DEV-01
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/resume.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/work-browser/link.int.test.ts
        status: pass
    human_judgment: false
  - id: D3
    description: Legacy and negotiated peers retain offline grace and ordered shutdown
    requirement: DEV-01
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/drain.int.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/device-link.test.ts
        status: pass
    human_judgment: false
duration: 16min
completed: "2026-12-14"
status: complete
---

# Phase 8 Plan 03: Negotiated Device Link resume

**A reconnect confirms its live sessions before the relay replays commands. Replacing a connection while its inventory waits for a database lock now leaves the new connection's sessions intact.**

## Source and scope

The local coordinator snapshot was based on `7c18af89e33f1554273d541225fdecd373d4eaea` plus reviewed changes and the frozen 08-01 result. Its parent was `4cd8c086e1424fed89e8b11987537f70316bade8`. The seven listed source and test files have combined SHA-256 `c35a79cc67db8152b85b485be5e13085b55fd534fd5bf5c3f2c8dc4300194b05` over sorted repository-relative names, each followed by NUL, file bytes and NUL. The unified diff had 56,082 characters, divided by four and rounded up for the estimate comparison.

Both tasks ran locally from 23:01 to 23:17 UTC on 2026-12-14 in a non-Git snapshot. The coordinator owns source import, shared planning records, the combined gate and commits. No deployment, external CI, dependency installation or schema migration was performed.

## Behavior and verification

1. `packages/contracts/src/device-link.ts` defines directional resume frames and the optional version 1 offer. The new inventory accepts up to 1,000 UUIDs. Both peers use a ten-second deadline. In `link.ts` the ordered hello handler returns after sending the negotiated welcome. In `hub.ts` the authenticated link consumes its pending hello once. The initial command pass waits for session reconciliation, the completion marker, configuration and browser hooks. The relay test locks a real session, checks a newly queued command is still pending and verifies both its id and the previously sent prompt id on replay.
2. `apps/local-runtime/src/device-link.ts` sends only hello at first. A negotiated welcome triggers a fresh inventory. Only a valid acknowledgement opens initialization, offline replay, heartbeat and binary delivery. An older API's valid welcome opens the legacy path directly. The relay still sends legacy configuration after welcome. The API ignores early binary data and requires the current socket on the independent browser path. The three-second drain remains separate. Tests cover a fresh marker on each retiring socket, malformed and mismatched replies, no replay, immediate handover and the previous version rejection guard.

### First failures and corrections

| Task | First observed failure | Passing check |
| --- | --- | --- |
| 1 | The paired relay omitted the resume offer in 11.68 s. The daemon sent its old hello in 998 ms. | The real relay tracer passed in 11.44 s after the server change and in 9.51 s and 13.01 s with both endpoints in place. The daemon case passed in 754 ms. |
| 2 | Two old loopback fixtures never sent a welcome. The command and skills tests timed out in 14.75 s. | Both complete fixture suites passed 24 tests in 6.55 s after supplying a legacy welcome. |
| 2 | Two of five real relay tests failed in 16.29 s. A previously upgraded socket received a welcome after revocation, and a stale inventory restarted a session after replacement. | The first corrected run passed all 18 resume, drain and browser tests in 40.95 s. The expanded final resume and drain selection passed all 12 cases. |

### Final selections

All tests used synthetic data, one worker and shared machine locks. API suites used disposable PostgreSQL and Redis. The final selections cover **229 distinct cases in 18 files with zero skips**. The last integration selection repeated eleven cases and added one legacy lock race. Focused runs above overlap these totals. Early name filters deselected unrelated cases, which ran in the complete suites below.

| Command | Result |
| --- | --- |
| `pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/skills/session-skills.test.ts packages/protocol/src/index.test.ts packages/contracts/src/contracts.test.ts packages/contracts/src/device-link-skills.test.ts apps/desktop/src/shared/project-path.test.ts apps/local-runtime/src/ocw-mcp/relay.test.ts` | 123 tests in seven files, 18.11 s inside Vitest and 20 s elapsed |
| `pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/protocol.int.test.ts modules/device/drain.int.test.ts modules/device/resume.int.test.ts modules/work-browser/link.int.test.ts` | 105 tests in eleven files, 113.21 s inside Vitest and 114 s elapsed |
| `pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/resume.int.test.ts apps/api/src/modules/device/drain.int.test.ts` | 12 tests in two files with the expanded pending-command and legacy replacement assertions, 33.29 s inside Vitest and 129 s elapsed including admission |
| `pnpm --filter @ocw/protocol --filter @ocw/local-runtime --filter @ocw/api --workspace-concurrency=1 run typecheck` | All three passed in 39 s elapsed. The final API-only repeat after adding test cases passed in 35 s. |
| `pnpm exec biome check` and local Semgrep 1.178.0 with `.semgrep/rules.yml` | Seven files passed both checks. Zero findings and zero errors. |

## Deviations from Plan

- **Rule 1 — Delayed welcome after revocation.** The upgrade can precede revocation and the hello can follow it. `resume.int.test.ts` exercises delayed hello with and without the extension. `DeviceHub.attach` rechecks the authenticated owner and active device under a shared row lock before a negotiated welcome. `DeviceHub.initialize` checks the same facts under the existing update lock for both paths. The original upgrade resolver still decides `device.link`.
- **Rule 1 — Stale inventory after replacement.** The real lock test observed `provisioning` where the new peer still held an idle session. `DeviceHub.initialize` passes the current-socket predicate to `WorkSessionService.onHello`. The 08-02 writer added the transaction guard in `apps/api/src/modules/work-session/service.ts` after each session lock and before commit. Both legacy and negotiated replacements now retain `idle` and send no restart. The binary test delivers a buffered frame during replacement while the retiring socket is still open.
- **Rule 2 — Coordinated callback changes.** The 08-02 writer owns the named exports in `packages/protocol/src/index.ts` and the production hooks in `apps/local-runtime/src/daemon.ts`. Fresh inventory comes from the sessions map. Boot marker cleanup waits for the new ready callback. The same writer owns the daemon fixture. Under the one-writer rule, this plan added the 08-02 optional capability refresh to `CapabilitiesFrame` and `DeviceHub.onCapabilities` for that plan's paired-device tests.
- **Rule 3 — Legacy test fixture.** The coordinator assigned the additional `apps/local-runtime/src/skills/session-skills.test.ts` test-only fix after a real timeout. Its loopback API now answers hello once with an ordinary legacy welcome.

## Remaining gates

DEV-01 remains open through 08-04 for committed cursors, event receipts, command outcomes and distribution checks. This plan covers current-connection ordering within one relay. Cross-instance fencing and signed device authority remain in the later plans. The coordinator must run `pnpm verify` on the exact combined tree before any commit.

## Self-Check: PASSED

Verified the seven source and test paths, the summary frontmatter, the sorted file digest, the linked callbacks and all recorded test results. The coordinator retains the commit and shared planning checks for the integrated candidate.
