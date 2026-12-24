---
phase: 25-conversational-routing
plan: 01
subsystem: coordination
tags: [agent, routing, postgres, privacy]
requires:
  - phase: personal-coordination
    provides: Versioned bilateral cases and private conversation previews
provides:
  - Explicit lead selection from the current unit directory
  - Private cross-device draft revisions and transactional consumption
  - Conditional consent handling and stale suggestion rejection
affects: [agent, background, pilot-acceptance]
tech-stack:
  added: []
  patterns: [owner-only RLS, conditional updates, transactional role check]
key-files:
  created:
    - packages/contracts/src/routing.ts
    - packages/db/src/schema/routing.ts
    - apps/api/src/modules/background/routing.ts
    - apps/api/src/modules/background/routing.int.test.ts
    - apps/web/components/agent/today/routing.ts
    - apps/web/components/agent/today/routing-draft.ts
    - apps/web/components/agent/today/routing.test.ts
  modified:
    - packages/contracts/src/coordination.ts
    - apps/api/src/modules/background/coordination.ts
    - apps/web/components/agent/today/dialogue.ts
    - apps/web/components/agent/today/language.ts
    - apps/web/components/agent/today/model.ts
    - apps/web/components/agent/today/people.ts
    - apps/web/components/agent/today/suggestions.ts
    - apps/web/components/agent/today/suggestions.test.ts
    - apps/web/components/agent/today/today.tsx
key-decisions:
  - "Use direct unit leads and require a deliberate choice for a substitute."
  - "Keep one explicitly saved draft per active owner and organization for 24 hours of use."
  - "Consume a saved revision in the same transaction as the case insert."
requirements-completed: []
coverage:
  - id: D1
    description: Resolve a role, choose among namesakes, correct the proposal or cancel
    verification:
      - kind: unit
        ref: apps/web/components/agent/today/routing.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Reject changed roles, expired revisions, races and foreign recipients
    verification:
      - kind: integration
        ref: apps/api/src/modules/background/routing.int.test.ts
        status: pass
    human_judgment: false
  - id: D3
    description: Reject stale suggestions and clarify conditions before any decision
    verification:
      - kind: unit
        ref: apps/web/components/agent/today/suggestions.test.ts
        status: pass
    human_judgment: false
duration: 12min
completed: 2026-12-24
status: complete
---

# Phase 25 Plan 01: Conversational decisions and routing

A member can ask a department lead for help, choose among namesakes, revise the request and save it for review on a different device. A notice still carries no work commitment.

## Accomplishments

- The personal composer and embedded agent use the same role resolver. A single active direct lead gets a preview. Multiple units or leads require a selection. A substitute is explicitly labeled as a member.
- The private draft stores the selected recipient, role reference, message, proposed deadline and intent. The user can replace or delete it with confirmation. A resumed draft always opens for review. The final write rechecks the unit, scoped permission, role, active participants, deadline and draft revision.
- A conditional response asks for an alternative. The model can suggest a draft. Stale turns, negations and explicit conditions cannot authorize a decision.

## Verification

- Initial integration and conversation tests reproduced the missing draft endpoint and role handling. Added regressions for same-name departments, natural role phrasing, untrusted suggestions and deleting a reviewed draft.
- `pnpm exec vitest run apps/api/src/modules/background/routing.int.test.ts` passed 3 tests with disposable PostgreSQL.
- `pnpm exec vitest run apps/web/components/agent/today/{routing,dialogue,suggestions,model}.test.ts` passed 39 tests.
- Biome checked all 14 owned source and test files. Web, API, contracts and database type checks passed. The shared release verification belongs to the integrating executor.

## Release limits and recovery

- English and Spanish commands cover direct unit leadership and named colleagues. Substitutes have no implied approval authority. Selection lists show up to ten entries. An explicit unit handle disambiguates same-name units.
- The private slot is opt-in. Saving keeps the latest reviewed handoff, excluding procedure-bound previews. Local edits need a new save to survive navigation. Expired content becomes unavailable at 24 hours. The row remains until overwritten or removed with its owner, and this phase includes no background purge.
- If the directory or draft changes before sending, the case rolls back. Review the current draft or ask again using the current unit. A committed request can be replayed with its original request ID. Check the inbox after an uncertain result before issuing a new request.
- Verification used disposable services and simulated independent client contexts. No production migration or external delivery was performed.

## Threat Flags

| Flag | File | Description |
| --- | --- | --- |
| threat_flag: endpoint | apps/api/src/modules/background/routing.ts | Authenticated GET and POST of /coordination/draft enforce owner isolation, explicit permissions, strict payloads, secret checks, no-store responses and content-free audit metadata. |
| threat_flag: schema | packages/db/src/schema/routing.ts | Draft rows require an active owner in the transaction tenant. The shared migration and isolation fixture are maintained by the integrating executor. |

## Deviations from Plan

The integrating executor owns shared registration, migrations, release verification, commits and GSD state updates for this checkout.

## Self-Check: PASSED

All 14 owned files and this summary were present. Focused tests and type checks passed. Biome and `git diff --check` reported no remaining issues in this scope.
