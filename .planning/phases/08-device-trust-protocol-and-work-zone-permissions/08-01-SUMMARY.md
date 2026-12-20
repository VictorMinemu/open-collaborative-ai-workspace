---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "01"
subsystem: device
tags: [device-link, protocol, websocket, zod, compatibility]
requires:
  - phase: "07.39"
    provides: Integrated Device Link with ADR-0076 and its ordered shutdown tests
provides:
  - Apache-2.0 protocol workspace shared by the API and Local Runtime
  - Paired-device coverage for revocation, legacy frames and handshake rejection
  - Protection against a queued hello replacing a live link after version refusal
affects: ["08-02", "08-03", "08-04", "08-07", "08-15"]
actuals:
  tokens: 5584
  tasks: 3
  commits: 0
tech-stack:
  added: ["@ocw/protocol (workspace)"]
  patterns: [named re-exports of the original Zod objects]
key-files:
  created:
    - packages/protocol/package.json
    - packages/protocol/tsconfig.json
    - packages/protocol/LICENSE
    - packages/protocol/src/index.ts
    - packages/protocol/src/index.test.ts
    - apps/api/src/modules/device/protocol.int.test.ts
    - docs/adr/0077-device-protocol.md
  modified:
    - pnpm-lock.yaml
    - apps/api/package.json
    - apps/api/src/modules/device/link.ts
    - apps/local-runtime/package.json
    - apps/local-runtime/src/device-link.ts
key-decisions:
  - "Keep the wire definitions in contracts and expose the same validators through @ocw/protocol."
  - "Keep version 1, reserve negotiated resume, and preserve independent ordered shutdown."
  - "Keep session events and persisted prompts canonical without duplicate chat rows."
requirements-completed: []
coverage:
  - id: D1
    description: A developer revokes a live device and both credential paths fail thereafter
    requirement: DEV-03
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/protocol.int.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Both endpoints agree on frame directions, legacy shapes and the ordered close
    requirement: DEV-01
    verification:
      - kind: unit
        ref: packages/protocol/src/index.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/device-link.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/device/drain.int.test.ts
        status: pass
    human_judgment: false
  - id: D3
    description: Rejected handshakes cannot displace the active link
    requirement: DEV-01
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/protocol.int.test.ts
        status: pass
    human_judgment: false
duration: 10min
completed: "2026-12-14"
status: complete
---

# Phase 8 Plan 01: Device Link protocol and owner revocation

**Both endpoints now use the same Apache-2.0 wire validators. A developer can revoke a live device, and a rejected handshake cannot evict its healthy connection.**

## Source and scope

The coordinator released the integrated snapshot at `7c18af89e33f1554273d541225fdecd373d4eaea` plus 19 reviewed changes after integrating 07.29 through 07.39. The migration tip was `20261216073900_chat_meetings_usage`. ADR-0076, the API and daemon shutdown handlers and the real drain tests were present. No migration changed.

The 12 source files listed above have combined SHA-256 `2f39e2f47829dc43c78781ea801895f1ccbab976e0f6fc7cf17b34a30b8cc2cf` over sorted repository-relative names, each followed by NUL, file bytes and NUL. The diff estimate uses 22,335 characters divided by four, rounded up. This local snapshot has no Git metadata. The coordinator owns import, the combined verification, commits and central planning updates.

## Execution and verification

Tests ran locally with one worker, synthetic accounts and disposable PostgreSQL and Redis. Integration runs used the shared database admission control. Typechecks and the standalone bundle used the shared compiler lock.

| Task | First failure | Passing result |
| --- | --- | --- |
| 1. Owner revocation | Test collection failed on the missing protocol entry point in 1.15 s. | The protocol typecheck and paired-device tracer passed twice. Vitest took 15.12 s and 11.14 s. Welcome, heartbeat, online status, 4403 close and two subsequent HTTP 401 refusals were observed. |
| 2. Production bindings | A rejected socket evicted the active one through another queued hello. One of four cases failed in 11.16 s. | After the hello guard and import changes, six protocol and shutdown cases passed in 21.90 s. The 11 daemon transport cases passed in 4.40 s. |
| 3. Compatibility and packaging | The license field guard and one of 14 protocol tests detected the absent LICENSE file. Vitest took 0.86 s. | Adding the matching license fixed both checks. All six paired-device cases passed in 12.95 s, including a legacy session start, command acknowledgement, events, normal close, immediate reconnect, invalid directions and stale close after replacement. |

The final selections passed **203 tests across 15 files with zero skips**. The earlier focused checks above overlap these totals.

| Final command | Result |
| --- | --- |
| `pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/protocol.int.test.ts` | 89 tests across nine files in 94.22 s, 95 s elapsed with admission. The Work Zone filter also selected standard and testing fixtures. |
| `pnpm exec vitest run --project unit --maxWorkers 1 packages/protocol/src/index.test.ts packages/contracts/src/contracts.test.ts apps/local-runtime/src/device-link.test.ts packages/contracts/src/device-link-skills.test.ts apps/desktop/src/shared/project-path.test.ts` | 103 tests across five files in 5.05 s. |
| `pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/settings/devices-settings.test.tsx` | 11 tests in 1.27 s. |
| `pnpm --filter @ocw/protocol --filter @ocw/local-runtime --filter @ocw/api --workspace-concurrency=1 run typecheck` | All three workspaces passed in 42 s elapsed. |
| `pnpm exec biome check` and pinned Semgrep 1.178.0 with the repository rules on changed TypeScript and JSON | Nine files passed each check. Zero Semgrep findings or errors. |
| `node scripts/guard/run.mjs --only fields` and `--only licenses` | Both passed across the workspace, including 1,207 dependency versions with the existing policy exceptions. |
| `pnpm install --offline --ignore-scripts --frozen-lockfile` | All 15 workspaces passed. Removing only the new importer and two application links reproduces the original lockfile byte for byte. No external dependency or archive changed. |
| `pnpm --filter @ocw/protocol pack --offline --ignore-scripts` into private output | The archive contained only the manifest, the source entry point and the byte-identical contracts license. |
| `pnpm --filter @ocw/local-runtime build:bundle` into private output | Passed in 1 s. Verified the manifest hashes for the daemon, external lock and folder helper. The source label was explicitly set to the baseline parent `4cd8c086e1424fed89e8b11987537f70316bade8`. The tested file digest above identifies the actual changes. |

## Deviations from Plan

**Rule 1 — Rejected socket could still attach.** During task 2, a version refusal started the close handshake while another hello already waited in the ordered handler. The later hello reached attachment and closed the active link. The API now checks the socket is open in the hello branch before attaching. Other ordered handlers and the shutdown acknowledgement remain unchanged. The regression in `apps/api/src/modules/device/protocol.int.test.ts` checks the current peer still receives a matching acknowledgement.

## Remaining gates

DEV-01 stays open through 08-04 for capabilities, event provenance, resume, replay, redelivery and pruned image verification. The Phase 9 handoff remains closed. DEV-03 still requires the full viewer and administrator checks, active sessions and cross-instance revocation. No signed-key or credential migration is claimed. Local browser journeys, image builds and whole-tree verification remain with their assigned gates. Require `pnpm verify` on the exact combined tree before committing.

## Self-Check: PASSED

Verified the 12 source paths, snapshot digest, summary frontmatter, ADR links and package contents. Commit verification is deferred to the coordinator's combined candidate.
