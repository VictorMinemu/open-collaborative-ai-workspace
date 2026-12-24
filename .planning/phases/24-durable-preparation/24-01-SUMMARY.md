---
phase: 24-durable-preparation
plan: 01
status: complete
subsystem: background
tags: [postgresql, pg-boss, coordination, personal-agents]
requires:
  - phase: 23
    provides: Conversational consent and on-demand private review
provides:
  - Explicit, durable, private preparation for incoming requests
  - Recipient-side deadline checks with replay-safe quota
affects: [25-conversational-routing, 27-department-runs, 29-pilot-acceptance]
tech-stack:
  added: []
  patterns: [Transactional source delivery, recipient RLS, serialized grant consumption]
key-files:
  created:
    - packages/contracts/src/preparation.ts
    - packages/db/src/schema/preparation.ts
    - apps/api/src/modules/background/preparation.ts
    - apps/api/src/modules/background/preparation.int.test.ts
  modified:
    - apps/api/src/modules/background/coordination.ts
    - apps/api/src/modules/background/source-events.ts
    - apps/web/components/agent/today/assistance.tsx
    - apps/web/components/agent/today/signals.ts
    - apps/web/components/agent/today/signals.test.ts
key-decisions:
  - "Use deterministic deadline evidence for unattended work. Model-based review remains an explicit user action."
  - "Serialize stop and delivery on a recipient-owned grant. Keep retired consent ids to refuse delayed enable retries."
duration: 11min
completed: 2026-12-24
---

# Phase 24 Plan 01: Private work with the app closed

Once the recipient confirms, a control-plane worker prepares at most three new requests over 30 minutes. Each recipient sees a private deadline assessment and an unsent draft when they return.

## Delivery and authority

- Creation and queue insertion share one transaction. The existing background source queue carries tenant, recipient and case IDs. The same notification helper accepts approved process requests. Notices and duplicate creation attempts enqueue no preparation.
- The worker reopens a recipient transaction, locks the current grant and checks personal agent ownership, automation rights, membership, channel permissions, the exact pending request revision and the database clock. An expired grant or stale version cannot consume quota. A previously prepared item leaving the inbox does not refund quota.
- Only positive evidence of another accepted or at-risk deadline within one hour is reported, using up to 20 recent commitments and their agreed deadline changes. Other suggestions cover missing and elapsed deadlines or a clarification of scope. No automatic send, acceptance, model invocation, tool, memory access or Pulse budget change occurs.
- The home view reloads private suggestions on recipient stream invalidation, on return and by fallback polling. The ordinary on-demand chat review stays available. The separate source watch remains page-scoped.

## Verification and limits

- Red check before implementation returned HTTP 404 for the missing preparation endpoint.
- Coordination and preparation integration suites passed 6/6 using disposable PostgreSQL and Redis with one worker. Tests covered no browser, parallel workers with fresh permission services, redelivery, duplicate opt-in, stale revision, other recipients and organizations, notices, withdrawn authority, overlapping commitments, expiry, stop and re-enable. Recovery was exercised by reconstructing worker dependencies against persisted state, without restarting the host.
- Signals and dialogue suites passed 17/17. Biome checked nine files without changes. An earlier parallel integration setup lost its ephemeral database connection before either suite began. Both suites then passed serially.
- Stop clears the current suggestions and prevents further work. The database retains consent identities for replay protection. An expired grant cannot start new work. A subsequent confirmation replaces the previous suggestions. Permission loss at delivery suspends the grant. Transient failures use the existing source queue retries. A missed window leaves the original request open for manual review.
- The parent workflow owns the shared migration, fixture, exports, route and queue registration, repository-wide verification and commits.

## Threat Flags

| Surface | Control |
| --- | --- |
| GET and POST /preparation | Authenticated tenant, owner-only RLS, permission checks, no-store responses and audited changes |
| Asynchronous delivery | ID-only payload, checked recipient and agent, current permission checks and transaction locks |

## Deviations from Plan

No additional provider or infrastructure was required. The coordinator owns combined verification and commit sequencing in the shared checkout.

## Self-Check: PASSED

All nine implementation and test files exist. Both API and web TypeScript checks exited successfully. The scoped diff has no whitespace errors or unresolved placeholders. No independent commits were created by this executor.
