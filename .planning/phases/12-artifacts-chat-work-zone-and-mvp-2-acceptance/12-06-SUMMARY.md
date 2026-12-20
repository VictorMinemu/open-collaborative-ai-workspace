---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "06"
status: complete
subsystem: api
tags: [work-zone, audience, grants, handoff, chat]
requires:
  - phase: "12-03"
    provides: "Current source decisions, eligible AI participants and reviewed text"
provides:
  - "A reversible destination preview using live access decisions"
  - "A canonical review fingerprint over the requester, source, host, readers, rights and first input"
affects: [12-12, 12-21, 12-23, 12-24]
tech-stack:
  added: []
  patterns: [Rolled-back audience projection, intersected permissions, explicit host consent]
key-files:
  created:
    - apps/api/src/modules/work-session/launch-audience.int.test.ts
    - apps/api/src/modules/work-session/launch-audience.ts
    - docs/adr/0098-reviewed-work-zone-handoff.md
    - packages/contracts/src/work-launch.test.ts
  modified:
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/admission.ts
    - apps/api/src/modules/work-session/facts.ts
    - apps/api/src/modules/work-session/visibility.ts
    - apps/api/src/testing-work-launch.ts
    - packages/contracts/src/chat.ts
    - packages/contracts/src/work-launch.ts
key-decisions:
  - "Include the creator and mandatory host owner and reject unlisted effective readers."
  - "Keep the requested task distinct from edited AI context and recheck the source before returning a review."
requirements: [ART-04, ART-05]
requirements-completed: []
duration: 63min
completed: 2026-12-16
actuals:
  tokens: 10490
  tasks: 2
  commits: 0
---

# Phase 12 Plan 06 · Review the effective destination audience before launch

**A launch review checks the live project, device and readers before returning any AI context. A changed grant, edited source or replaced host invalidates the earlier review.**

## Behavior and trust boundaries

- A signed-in person requests a specific project, host, runtime and settings. The service checks create, device use, prompt, project and catalog decisions. It reports outstanding host consent without consuming it. A channel or thread contributes only its reference.
- The requested audience must include the requester and device owner. A temporary audience runs through the existing resolver inside a rolled-back savepoint. Missing, inaccessible, duplicate and extra readers fail the check. Administrator exceptions are evaluated separately. Review creates no durable session, queued work, card or model call.
- For AI handoff, every reader must still have source access. The review reports omitted eligible people. A viewer remains view-only. Collaborators can view, comment, prompt, steer or manage the queue only within their independently allowed destination permissions. The initiating owner's duties remain subject to their own authority.
- Edited context is checked as bounded plain text and quoted as untrusted data. The first-input limit covers the task, separators and quote markers. A canonical fingerprint binds the actor, operation, source revision, text, attribution, effective readers, administrator set, rights, settings, host connection, generation and consent. The service rechecks the origin and connection before returning.
- Five additional paths support the six planned ones. The hub checks connection identity, admission exposes a read-only host decision, visibility and facts share the existing projection and the chat contract exports the review types. Proposed ADR-0098 describes confirmation and expiry for later work.

## Test-first evidence and corrections

1. Both original destination cases failed in 22.24s. The first implementation passed 2/2 in 13.75s. The text contract then failed 2/3 in 0.589s. Reader and revision cases failed 2/4 in 17.61s. Separating quoted context and intersecting permissions restored 3/3 in 0.442s and 4/4 in 18.19s.
2. Replacing the connection between host announcement and lookup failed 1/6 in 17.65s. Checking the connection and generation restored 6/6 in 15.00s. Withdrawal during projection failed 1/8 in 17.04s and 22.89s. The first revised group passed 38/39 in 36.71s. The fixture now accounts for the one source notice caused by revocation separately from launch effects. The final check still requires refusal after withdrawal.

| Final focused selection | Passed | Vitest seconds |
| --- | ---: | ---: |
| Launch audience, visibility and database audience | 39/39 | 42.19 |
| Launch audience, participants and AI origin | 22/22 | 50.87 |
| Launch contract | 3/3 | 0.305 |

No final focused case was skipped. The compiler receipt records successful contracts and API checks in 43s and 57s. Its graph stamp identifies the preparation base. The three focused Vitest logs report counts and timing without a final graph stamp. Only the adjacent runs below bind complete graph identities to numeric reports.

## Adjacent checks and later integration

The first adjacent run passed 17/18 in 58.962s. Chat origin passed all four cases and host grants passed 13/14. The second graph changed only `apps/api/src/modules/work-session/host-grants.int.test.ts`, including its confirmed-resume fixture. All 18 cases passed in 29.960s. Both graphs have the same eleven plan files. The separate fixture is excluded from the plan diff.

A later integrated selection passed 65/65 in 73.260s with zero skips. This included 26 start, 14 host grant, 24 chat admission and one artifact commit case. The host grant fixture matched the corrected version. On that later input, the inventory guard also passed 28/28 in 1.697s with the owner check in `facts.ts`. Five of this plan's eleven paths had evolved by that point.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/launch-audience.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts packages/db/src/work-session-audience.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-launch.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/launch-audience.int.test.ts apps/api/src/modules/work-session/participants.int.test.ts apps/api/src/modules/ai-chat/work-origin.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/chat/work-origin.int.test.ts apps/api/src/modules/work-session/host-grants.int.test.ts
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
# Later integrated selections
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/host-grants.int.test.ts apps/api/src/modules/work-session/chat-admission.int.test.ts apps/api/src/modules/work-session/artifact-commit.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/work-session/inventory-parity.test.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 11 paths above are compared with the 12-03 source projection. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 41,960 characters. The estimate rounds up after dividing by four and excludes this summary. The coordinator aggregate uses the same rule for the 18 paired log and exit records. Duration is the rounded span of the recorded checks from 19:16:57 to 20:19:29 UTC on 2026-12-16, including waits. This measure uses the first and last receipt timestamps.

- Existing inputs SHA-256 `2552978e9492f89e0c91c3b36c5a4b783b012a0686881520184387e9f3d5b93f`
- Source SHA-256 `ec8c854388d83a21d27aad6c37bd29a800ffff6b8e623c2ae677ffd3170fc3c5`
- Per-file manifest SHA-256 `34f0a6931340715647bed3d6de0b17a19e618da7a5fd4691a2ecf91e549f7ffe`
- Baseline graph SHA-256 `5616cbc9694c6691c795af0fbc0913a6f3f7e7e60a0fb5151c0e95760e146c94`
- Combined source graph SHA-256 `d123c39fcc06445814e7692256f01bc109ccba8eac9bd5550eca97a98da5d0a3`
- Coordinator logs and exit records SHA-256 `89eb2df703c8e59cf74e3c7baa5d6ec20aafaeac5c7ef77234c4aad3742abb93`
- Original adjacent source graph SHA-256 `db250a9063121e97972f7880acc6301a88d1634071d4fce0271d2da0e0edc6a4`
- Original adjacent test report SHA-256 `e19903c2a6f2fc22b2f906f3635162d15c1d87c5b1561b188ac1ec3b37320d13`
- Amended adjacent test report SHA-256 `3eb04ad39c5439828bf0be1324cee20cd99ff04c8cc5cca5d3170599eb6ba406`
- Amended host grant fixture SHA-256 `88d72ce9edfededb427a1e1ec0be2bb793ffd47e148454bcb29349ea7b474efc`
- Later integrated source graph SHA-256 `16f5d09ef841a7b1c485751cbfac615d75f7d052ffaece57bfb2db1041f64f5b`
- Later combined integration report SHA-256 `5fa66f8802cac4b8ccfdb33052f9af38ffe6bf9f4923665da3f3487967aa92a7`
- Later inventory parity report SHA-256 `4c944c35724a76ffc0de1254eed8d143eaba6dc95a9cb7480f7ffa87603a5682`

## Remaining checks

Durable review storage, explicit confirmation, expiry, single use and dispatch-time reauthorization need separate checks. The adjacent selection does not rerun the full focused audience suites on the integrated input. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 11 source hashes and the aggregate against the combined source graph. Matched both adjacent graph versions, verified 18 coordinator outcomes and compared the independently recorded integration and parity reports to their updated test files.
