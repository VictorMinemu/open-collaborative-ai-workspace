---
phase: 10-worksession-core
plan: "04"
subsystem: work-zone
tags: [api, contracts, postgres, redis, host-consent]
requires:
  - phase: 10-01
    provides: Signed device fixtures and ordered turn receipts
  - phase: 10-02
    provides: Private launch intent, bounded pending requests and host grant storage
  - phase: 10-03
    provides: Owner decisions and single-use requester activation
provides:
  - Authenticated project and team host grants with revision checks
  - Retryable human proposals and bounded bot refusals on missing consent
  - Session-bound launch and delivery checks during reattachment
affects: [10-05, 10-06, 10-08, 10-11]
tech-stack:
  added: []
  patterns:
    - Lock the current owner, generation, project, scope and membership before launch
    - Recheck queued authors individually and keep uncertain issued commands open for real receipts
key-files:
  created:
    - apps/api/src/modules/work-session/host-grants.int.test.ts
  modified:
    - apps/api/src/modules/approval/service.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/admission.ts
    - apps/api/src/modules/work-session/bot-sessions.ts
    - apps/api/src/modules/work-session/bot-start.int.test.ts
    - apps/api/src/modules/work-session/controller.ts
    - apps/api/src/modules/work-session/proposals.int.test.ts
    - apps/api/src/modules/work-session/proposals.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/scratch.int.test.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/api/src/testing-workzone.ts
    - packages/contracts/src/work-session.ts
    - packages/db/sql/post-migrate.sql
key-decisions:
  - Keep project and team grants separate from sharing and per-bot consent.
  - Retry an unchanged human approval after consent. Return the existing closed refusal to the agent.
  - A restarted session needs a current receipt and evidence from the current connection.
requirements: [WZ-14, WZ-01, WZ-13]
requirements-completed: []
coverage:
  - id: D1
    description: Only the authenticated host owner can issue and remove a scope.
    requirement: WZ-14
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/host-grants.int.test.ts#a project grant works once membership matches and stops on revoke"
        status: pass
  - id: D2
    description: A concurrent retry spends the original approval once.
    requirement: WZ-01
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/proposals.int.test.ts#missing host consent leaves the identical proposal pending and consumable"
        status: pass
  - id: D3
    description: A sponsored turn needs both per-bot consent and a host decision.
    requirement: WZ-14
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/bot-start.int.test.ts#an unapproved bot receives exactly not_allowed with no fallback, provisioning or queued start"
        status: pass
  - id: D4
    description: History stays readable on reconnect. An approved restart keeps the original session ID.
    requirement: WZ-13
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/host-grants.int.test.ts#old remote history is readable while a fresh launch waits"
        status: pass
  - id: D5
    description: Retain the original private service session across a verified project conversion.
    requirement: WZ-14
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/scratch.int.test.ts#keeps the original private service authority after conversion without granting a second session"
        status: pass
actuals:
  tokens: 27693
  tasks: 3
  commits: 0
duration: 59min
completed: "2026-12-15"
status: complete
---

# Phase 10 Plan 04 — Work Zone host grants and reattachment

**A host owner can grant a project or assigned team a bounded runtime mode. Revocation blocks the next write and preserves the session history.**

## Delivery

The local GSD executor used a private, non-Git copy of the 10-03 integration. It started at `2026-12-15T21:10:18Z` and finished at `2026-12-15T22:09:12Z`. The input graph SHA-256 was `64c4c488237608153356b220374100870da434ba785652cdf975e82f9f26efef`. The 16 source paths above, sorted and hashed as path, NUL, file bytes and NUL, produced `12c405b6da25152b293c22d05aa84186c045e4ca7bc25dcbf2663af692f8c0cd`. The 13 paths named in the plan produced `9439280afbce57f294d1a49d27e167874ae7cc05c517f20bba175fa904f30a9f`. The three additional paths produced `81deb65a3ff5486fe29b0ccfed1597347015381f6c66626a3a9061fef4f4ae6b`. The summary is outside those hashes. The coordinator owns the exact combined verification and all Git operations.

1. The owner can list, issue, revise and revoke grants through `/devices/:id/work-host-grants`. A replacement retires the previous ID. The server checks the current key generation, expected revision, host access and live assignment. It stops affected active sessions and expires pending approvals. The positive fixture now calls these routes with explicit project, runtime and maximum mode. Direct negative setups retain broad sharing alone.
2. The same launch service handles proposals and sponsored starts. The approval service propagates the specific 409 after discarding the apply savepoint. The enclosing transaction rolls back tentative consumption, votes and effects. A changed hash remains invalid. A sponsored start missing scope returns only the existing `not_allowed` answer and does not try a lower mode.
3. The service checks current users before queue dispatch and rechecks the original grant or accepted receipt before releasing a privileged command. A missing historical decision parks new work. When an author loses access, their queued item fails and the next eligible person can proceed. A session that predates admission can request a decision on its existing ID. The request contains no attempted instruction. Approval cannot reuse an older connection's absent-runtime report. An already-issued command can still receive its authenticated result. Denial, interruption and stop remain available.

Private service conversion retains the exact original session only. The host must remain a signed, enabled service with the same device owner and key generation. The original acknowledged creation and successful conversion must agree on the principal, project and runtime. The prior mode ceiling still applies. A second session on that project returns to ordinary host consent. Missing, duplicate or changed service evidence cannot authorize reuse. The binding stays on the server during first delivery and replay.

For 10-05, the 24-hour expiry is `WorkAdmissionReview.expiresAt`. Reusable grants have no clock expiry. The owner refreshes them using `keyGeneration` and `revision`. All existing module, audience, device-sharing, mode, profile, sender and private-folder constraints still apply.

## Evidence

The checks used synthetic users and signed peers on local disposable PostgreSQL and Redis. Each Vitest run used one worker. Times below are reported by the runner and exclude time waiting for shared slots.

| Check | Result | Seconds |
| --- | --- | ---: |
| Existing Rex mode ceiling and Alex non-owner controls with Work Zone | 51 passed | 39.44 |
| Grant routes before implementation, then first pass | 5 failed on absent routes, then 5 passed | 11.81 and 18.87 |
| Four-file grant tracer, then unchanged repeat | 66 passed twice | 47.58 and 45.26 |
| First daemon control | 247 passed | 73.48 |
| Proposal and sponsor filter before and after the split | 2 failed, 1 passed, then 3 passed. 51 outside each filter | 18.43 and 26.02 |
| Daemon and bot contract controls | 290 passed | 77.38 |
| Full proposal, sponsor, folder, scratch, Work Zone and new legacy controls | 93 passed. 3 new checks failed before reattachment enforcement | 75.95 |
| Isolated elevation check | 1 failed. 7 outside the filter | 13.84 |
| Grant, relay race and account switch | 34 passed | 38.33 |
| Upgrade, schema guard and tenant isolation | 103 passed | 46.78 |
| Additional held settings, late receipt and tenant controls | 11 passed | 17.08 |
| Refusal code and queued author filter | 2 failed. 10 outside the filter | 13.67 |
| Full grant file with replacement inventory assertions | 12 passed. 2 new checks exposed stale restart authority | 17.21 |
| Full grant file after binding absence to the active connection | 14 passed | 17.89 |
| First unit and adapter group | 852 passed across 8 files | 113.71 |
| First 22-file integration check | 400 passed, 2 failed on same-session conversion | 319.19 |
| Intermediate unit repeat | 851 passed, 1 failed on supervised startup | 119.11 |
| Conversion control before the fix | 6 passed, 3 failed. The original author lost authorization on conversion | 34.55 |
| Conversion control after the fix | 9 passed | 18.73 |
| Conversion with duplicate and missing records, host grants and admission race | 33 passed across 3 files | 45.89 |
| Final integration group | 403 passed across 22 files | 321.41 |
| Final unit group | 852 passed across 8 files | 114.91 |

The first scope checks failed because the strict grant schema was missing. All 14 structural cases passed after the change. The first proposal check showed that the existing HTTP conflict hid an untyped failure inside the approval transaction. The sponsor originally received HTTP 409. The legacy checks first recorded a second launch and a queued instruction after revocation. Before the fix, the separate mode check showed that a session could exceed its host ceiling. An isolated withdrawal test held the final settings write, then confirmed the command stayed unsent and the safety stop arrived.

On the final snapshot, the API, contracts and database typechecks passed in 55 seconds including the shared compiler wait. Biome checked all 15 TypeScript paths in 151 ms with warnings treated as errors. Its 14 informational template suggestions concerned unchanged lines of the existing conversion tests. The coordinator checked the corrected service before the conversion change with two separately prepared positive fixtures. All 65 cases passed, including sponsor deactivation and the next human turn. No tests in the final two groups were skipped.

### Reproduction

Use the repository root with the pinned tools, local test resource wrappers and one worker. The final integration group covers every planned task file and the S, A, Q and affected database controls. The final unit group covers U, Q and the bot contract. The final groups exclude no named assertion.

The first four-file run and its repeat used the same input. The recorded file-by-file tracer manifest has SHA-256 `1782d50ba1147b5a22b928cdca57af7ed7e667d910ee1283dcd56f16e17a5b42`.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/host-grants.int.test.ts apps/api/src/modules/work-session/admission-race.int.test.ts apps/api/src/modules/work-session/start.int.test.ts apps/api/src/workzone.int.test.ts
```

The focused conversion check and final groups used these commands.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/scratch.int.test.ts apps/api/src/modules/work-session/host-grants.int.test.ts apps/api/src/modules/work-session/admission-race.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/bot-start.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/modules/work-session/host-grants.int.test.ts apps/api/src/modules/work-session/folder-reconnect.int.test.ts apps/api/src/modules/work-session/account-switch.int.test.ts apps/api/src/modules/work-session/admission-race.int.test.ts apps/api/src/modules/work-session/start.int.test.ts apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/folder-admission.int.test.ts apps/api/src/modules/work-session/scratch.int.test.ts apps/api/src/modules/work-session/access.int.test.ts apps/api/src/modules/work-session/backstop.int.test.ts apps/api/src/modules/work-session/viewer-fields.int.test.ts apps/api/src/realtime-reauth.int.test.ts apps/api/src/modules/work-session/steer.int.test.ts apps/api/src/modules/work-session/turn-mode.int.test.ts apps/api/src/modules/work-session/bot-dispatch.int.test.ts apps/api/src/modules/work-session/browser-approvals.int.test.ts apps/api/src/upgrade.int.test.ts apps/api/src/schema-guard.int.test.ts packages/db/src/rls-isolation.int.test.ts apps/api/src/modules/work-session/admission.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/claude/claude-runtime.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/device-link.test.ts packages/contracts/src/bot-work-zone.test.ts
pnpm --workspace-concurrency 1 --filter @ocw/contracts --filter @ocw/db --filter @ocw/api run typecheck
pnpm exec biome check --error-on-warnings apps/api/src/modules/work-session/admission.ts apps/api/src/testing-workzone.ts packages/contracts/src/work-session.ts apps/api/src/modules/work-session/host-grants.int.test.ts apps/api/src/modules/work-session/routes.ts apps/api/src/modules/work-session/proposals.ts apps/api/src/modules/approval/service.ts apps/api/src/modules/work-session/start.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/modules/work-session/service.ts apps/api/src/modules/work-session/controller.ts apps/api/src/modules/work-session/bot-sessions.ts apps/api/src/modules/work-session/bot-start.int.test.ts apps/api/src/modules/device/hub.ts apps/api/src/modules/work-session/scratch.int.test.ts
```

## Deviations from Plan

- **Rule 2.** With coordinator approval, `packages/db/sql/post-migrate.sql` adds narrow tenant projections for receipt and revocation checks, and a bounded request for historical reattachment. The privileged helper is private to the database owner. The application role still has no general update or delete on admission history. No new migration, dependency or external service was added.
- **Rule 2.** With coordinator approval, `apps/api/src/modules/device/hub.ts` refuses a known-ineligible command before opening private preparation resources. Execution still requires the final transaction on the authenticated link. The stop and denial controls remain independent.
- **Rule 1.** A stale queue check initially left later authors waiting. The arbiter now distinguishes a legacy review from a refused author. Real late receipts settle once after access loss.
- **Rule 1.** Approval of an older missing-runtime observation could cause a duplicate start. The database binds the observation to the current authenticated connection. An updated inventory replaces that observation without changing the reviewed scope or extending the deadline.
- **Rule 1.** An adjacent coordinator run on the provisional source passed 64 of 65 checks. Sponsor deactivation returned `access_revoked`. The final service checks the bot profile first, preserving `bot_not_allowed`, then checks host consent for every remaining bot or human author.

- **Rule 1.** Converting a temporary folder changed the project kind to an ordinary folder. The new check treated the original service session as missing a receipt and withheld the expected start for both adapters. With coordinator approval, `apps/api/src/modules/work-session/scratch.int.test.ts` now covers the narrow original-session exception in ADR-0066. An older conversion without that evidence requires a fresh owner decision.
- **Verification note.** The intermediate unit run returned 20 at the first supervised identity check in `daemon.test.ts` after an earlier pass. Runtime sources were unchanged. The full group passed on the final source. The reason for the intermittent child exit remains unconfirmed. No test or timeout changed.

## Threat Flags

| Flag | File | Coverage |
| --- | --- | --- |
| Database authorization | `packages/db/sql/post-migrate.sql` | Public execute revoked, tenant and audience filters, original session identity, current owner generation and separate command authority. |
| Privileged command delivery | `apps/api/src/modules/device/hub.ts` | No private preparation after denial. Hold the existing socket guard through transmission and retain issued receipts. |
| Private service continuity | `apps/api/src/modules/work-session/start.ts` | Only the original service command stores the decision. Transport sends only the folder ID. Ordinary starts still require the independent consent check. |

## Limits and follow-up

The original one-use decision remains human-only. A sponsored session without a receipt can reconcile an already-issued command and stays parked before new effects. A separate sponsored launch needs an explicit reusable grant, a current profile and independent per-bot consent. Older human sessions with a valid receipt keep their existing session ID and one-use activation. A changed signed inventory cannot carry an earlier missing-runtime observation into an approved restart.

The feature checks are local. WZ-01, WZ-13 and WZ-14 remain open for their remaining plans. Browser, desktop, physical hardware, release qualification and the complete joined `pnpm verify` remain separate. There were no external requests, installations, changes to shared planning records or commits. The coordinator owns those records and the verification gate.

## Self-Check: PASSED

All 16 files exist. The SHA-256 of the sorted file manifest is `f8e52c130a2de400186872295103069825fd6b27bdf5a8a8215d158fed5d7d2b`. Each entry matched the tested bytes. The scope has no new stubs or disabled tests. The English summary, its independent digest and the private local reports are separate from the source hash.
