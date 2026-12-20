---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "02"
subsystem: device
tags: [device-link, runtime, protocol, approval, provenance]
requires:
  - phase: "08-01"
    provides: Shared Apache-2.0 protocol exports and ordered Device Link controls
provides:
  - Effective adapter capabilities for device cards, runtime refreshes and isolated folder execution
  - Validated projections of all 30 PRD session event names
  - Session and prompt correlation for device outcomes of human approvals
affects: ["08-03", "08-04", "08-07", "08-15"]
tech-stack:
  added: []
  patterns: [named Zod contracts, session row locking, durable stream correlation]
key-files:
  created:
    - apps/api/src/modules/device/capabilities.int.test.ts
    - packages/protocol/src/events.test.ts
    - apps/api/src/modules/work-session/event-provenance.int.test.ts
  modified:
    - packages/contracts/src/device.ts
    - packages/protocol/src/index.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/runtime.ts
    - apps/local-runtime/src/local-folders/service.ts
    - apps/local-runtime/src/sanitize.test.ts
    - packages/contracts/src/session-events.ts
    - apps/api/src/modules/work-session/service.ts
key-decisions:
  - "Recompute effective capabilities from the installed adapter and current host restrictions on every report."
  - "Project canonical state, prompt, tool output and diff representations without emitting duplicate timeline events."
  - "Gate approval outcomes before advancing the replay cursor and use the existing session event as the receipt."
requirements-completed: []
coverage:
  - id: D1
    description: Installed adapter features and refreshed effective modes
    requirement: DEV-01
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/capabilities.int.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/daemon.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Normalized events, source authority and approval replay
    requirement: DEV-01
    verification:
      - kind: unit
        ref: packages/protocol/src/events.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/work-session/event-provenance.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 20058
  tasks: 3
  commits: 0
duration: 20min
completed: "2026-12-14"
status: complete
---

# Phase 8 Plan 02: Runtime capabilities and session event provenance

**A device reports the features its execution host can use. A positive approval outcome now requires a matching human decision, and a rejected event leaves the replay cursor available.**

## Source and scope

The local coordinator snapshot combined `7c18af89e33f1554273d541225fdecd373d4eaea`, 19 reviewed changes, the frozen 08-01 result and concurrent 08-03 transport work. The migration tip remained `20261216073900_chat_meetings_usage`. No dependency, migration, lockfile or approval schema in PostgreSQL changed.

SHA-256 of the 12 source and test files above was `0e8c7f6cdfdec71d8b1af753bd822f6c0c4b92024a77e53280894b73ae2a3fce`. The digest covers each sorted repository-relative name, NUL, file bytes and NUL. The unified diff measured 80,230 characters against the local pre-plan snapshot. The estimate divides that count by four and rounds up.

## Behavior

1. One strict four-field schema covers installed adapters, paired device views and capability refreshes. Steering requires an actual method and the matching legacy flag. The daemon caches detection and recomputes host restrictions, including the folder executor's limits. Account management, CLI gates and workspace callbacks stay local.
2. The protocol identifies a producer, direction, delivery and audience for each PRD §35 event. Prompt changes use the existing authoritative row. A confirmed `prompt.steered` identifies a join. Server actions stay outside device input. Typing and assistant deltas are ephemeral. Unknown native events keep only bounded, sanitized diagnostics. File changes carry a relative path and change kind on the existing reader-controlled session stream.
3. The API verifies device, tenant, session, approval and live root prompt when recorded. It accepts a pending refusal or timeout, or one exact report of an already committed human decision. Folder approvals keep their owner and once-only limits. A second outcome cannot rewrite a decision, create another timeline entry or consume a newer cursor. Existing session events provide the duplicate check while the session is locked.

## Local verification

All tests used a single worker, synthetic identities and local fixtures. API tests used disposable PostgreSQL and Redis through the shared admission lock. The focused tests overlap the final selections.

| Task | Initial failing checks | Subsequent passing checks |
| --- | --- | --- |
| 1. Paired capability tracer | One daemon failure in 1.66 s and two paired API failures in 13.06 s. | 183 daemon tests in 43.11 s and two API tests in 11.21 s. The required repeat passed 183 in 42.61 s and two in 9.97 s. |
| 2. Discovery and native fallback | Seven failures in 2.58 s. Two tests also timed out waiting for the newly required welcome in 7.54 s. | The corrected welcome, reconnect and restart selection passed three in 2.48 s. One rollback fixture initially raced readiness in the larger run. Waiting for the new socket's capabilities fixed it. All 296 tests across five files passed in 44.42 s. |
| 3. Event vocabulary and authority | Four protocol failures and 65 passing contract checks in 1.21 s. All 11 API cases failed in 13.27 s, 129 s elapsed with admission. | Protocol, contracts and sanitizer passed 101 in 1.64 s. The real API passed 11 in 14.07 s, 21 s elapsed with admission. |

The real API cases cover the four producer shapes, a human once, session or deny decision, missing and mismatched decisions, pending denial and expiry, duplicate reports, stale prompts, two devices, two tenants and a legitimate event at the cursor of a rejected positive. They separately check refusal of a private share, reader access, invalid frames and an unconfirmed steer. The adapter suites exercise actual local implementations with synthetic inputs.

| Final scoped checks | Result |
| --- | --- |
| `pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/sanitize.test.ts apps/local-runtime/src/claude/mapper.test.ts apps/local-runtime/src/codex/mapper.test.ts apps/local-runtime/src/local-folders/folder-compatibility.test.ts packages/protocol/src/index.test.ts packages/protocol/src/events.test.ts packages/contracts/src/contracts.test.ts packages/contracts/src/device-link-skills.test.ts apps/desktop/src/shared/project-path.test.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/claude/claude-runtime.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/browser/manager.test.ts apps/local-runtime/src/fake/fake-runtime.test.ts` | 837 passed across 15 files in 79.93 s, zero skips. |
| `pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/capabilities.int.test.ts` | Two paired-device cases passed on both tracer runs. |
| `pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/event-provenance.int.test.ts` | 11 passed, zero skips. |
| `pnpm --filter @ocw/contracts --filter @ocw/protocol --filter @ocw/local-runtime --filter @ocw/api --workspace-concurrency=1 run typecheck` | Four workspaces passed in 50 s elapsed under the compiler lock. |
| `pnpm exec biome check` on all 12 files and offline Semgrep 1.178.0 with the repository rules | Both passed. Four pre-existing informational template suggestions in the folder service. No Semgrep findings or scan errors. |

The independent scoped selections total 850 tests across 17 files. Name filters in the initial failing and narrow confirmation runs deselected unrelated tests. No test was disabled.

## Deviations from Plan

- **Rule 1 — Replacement during reconciliation.** The concurrent 08-03 real lock test found a stale transaction could restart a session. `WorkSessionService.onHello` now checks the socket predicate after every row lock and before returning to commit. The 08-03 runner confirmed 18 passing resume, drain and browser transport cases after the change.
- **Rule 2 — Shared transport callbacks.** The 08-03 writer owns the frame, hub and link implementations. This plan exports their resume definitions, provides current daemon inventory, clears the boot marker after readiness and makes the synthetic legacy server send one welcome per connection. The folder executor, adapter implementations and authorization routes remain unchanged.

## Remaining gates

The coordinator owns the combined identity and protocol sampling selection from 08-VALIDATION, ordered drain, remaining integration and browser checks, and `pnpm verify` against the exact combined tree before any commit. This non-Git snapshot has no commit or central planning updates. DEV-01 remains open through 08-04 for cursor receipts, command outcomes and distribution checks. Server event schemas define the contract for future product journeys. They do not create new sharing, artifact or follow actions.

## Self-Check: PASSED

Verified the 12 declared paths, source digest, test results, summary metadata and absence of new stubs or skipped tests. No changes outside those paths and this summary were made in the snapshot for 08-02.
