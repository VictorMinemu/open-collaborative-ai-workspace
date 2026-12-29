---
phase: 34-personal-whatsapp-for-alter
plan: "02"
subsystem: infra
tags: [sandboxd, docker-networks, permissions, module-access, approvals, env, migration, backfill]

requires:
  - phase: 07.34 / ADR-0136
    provides: messaging broker, createBotNetwork with sandboxd /28 subnets
provides:
  - messaging worker networks created through createBotNetwork (past Docker's default pools)
  - member grain messaging.personal (bots surface, every role, Bots module pattern)
  - data-only backfill so earlier Bots-off sets also deny messaging.personal
  - whatsapp.send in ACTION_APPROVAL_KINDS and KNOWN_APPROVAL_KINDS
  - OCW_MESSAGING_PERSONAL_MAX_LIVE (1-1000, default 50)
affects: [34-07, 34-10, 34-16, 34-18, upgrade.int.test]

actuals:
  tokens: 5600
  tasks: 2
  commits: 7

tech-stack:
  added: []
  patterns:
    - "A new Bots grain ships with a data-only backfill of complete earlier Bots-off sets (07.7-02, 07.38 precedent)"

key-files:
  created:
    - packages/db/drizzle/20270102091000_personal_whatsapp_bots_off_backfill/migration.sql
    - packages/db/drizzle/20270102091000_personal_whatsapp_bots_off_backfill/snapshot.json
    - packages/db/src/personal-whatsapp-bots-backfill.int.test.ts
  modified:
    - apps/sandboxd/src/messaging.ts
    - apps/sandboxd/src/messaging.test.ts
    - packages/contracts/src/permissions.ts
    - packages/contracts/src/permissions.test.ts
    - packages/contracts/src/module-access.ts
    - packages/contracts/src/module-access.test.ts
    - packages/contracts/src/approvals.ts
    - packages/contracts/src/approvals.test.ts
    - packages/contracts/src/tool-approvals.test.ts
    - apps/api/src/config/env.ts
    - apps/api/src/config/env.test.ts
    - apps/api/src/modules/organization/permissions/resolve.test.ts

files_modified:
  - apps/sandboxd/src/messaging.ts
  - apps/sandboxd/src/messaging.test.ts
  - packages/contracts/src/permissions.ts
  - packages/contracts/src/permissions.test.ts
  - packages/contracts/src/module-access.ts
  - packages/contracts/src/module-access.test.ts
  - packages/contracts/src/approvals.ts
  - packages/contracts/src/approvals.test.ts
  - packages/contracts/src/tool-approvals.test.ts
  - apps/api/src/config/env.ts
  - apps/api/src/config/env.test.ts
  - apps/api/src/modules/organization/permissions/resolve.test.ts
  - packages/db/drizzle/20270102091000_personal_whatsapp_bots_off_backfill/migration.sql
  - packages/db/drizzle/20270102091000_personal_whatsapp_bots_off_backfill/snapshot.json
  - packages/db/src/personal-whatsapp-bots-backfill.int.test.ts

key-decisions:
  - "messaging.personal is appended at the end of the Permission enum, not placed next to the messaging grains: the vocabulary is append-only and the position tests pin every earlier index"
  - "Earlier Bots-off sets get the new deny row via a data-only backfill (coordinator security fix): without it the grain would be allowed for units and people who had already turned Bots off"
  - "The backfill writes the 07.38 system audit record (via module_access_backfill). messaging.personal is not a protected rule, so turning Bots on removes the row like a switch row and the API needs no change"

patterns-established:
  - "Messaging broker networks go through createBotNetwork, with the same spec as the raw create"

requirements-completed: [PWA-01, PWA-05, PWA-07]

coverage:
  - id: D1
    description: "Messaging worker networks are created through createBotNetwork and still start when Docker's pools are exhausted, with isolation unchanged"
    requirement: PWA-01
    verification:
      - kind: unit
        ref: "apps/sandboxd/src/messaging.test.ts#creates the worker network on a sandboxd /28 subnet once Docker's pools run out, isolated as before"
        status: pass
      - kind: unit
        ref: "apps/sandboxd/src/messaging.test.ts#still refuses a pre-existing network or container name instead of adopting it"
        status: pass
    human_judgment: false
  - id: D2
    description: "messaging.personal grain: bots surface, held by every role, under the Bots module patterns, not admin-only and not an agent grain"
    requirement: PWA-01
    verification:
      - kind: unit
        ref: "packages/contracts/src/permissions.test.ts#Phase 34 `messaging.personal` is a member bots grain the Bots module can take away (D-01)"
        status: pass
      - kind: unit
        ref: "packages/contracts/src/module-access.test.ts#a Bots deny rule at a unit or for a person denies messaging.personal and leaves the org messaging grains alone"
        status: pass
      - kind: integration
        ref: "apps/api/src/modules/organization/module-access.int.test.ts (27 tests)"
        status: pass
    human_judgment: false
  - id: D3
    description: "Earlier complete Bots-off sets deny messaging.personal after the upgrade, while custom sets are left unchanged and the backfill is idempotent and audited"
    requirement: PWA-01
    verification:
      - kind: integration
        ref: "packages/db/src/personal-whatsapp-bots-backfill.int.test.ts#denies messaging.personal for every complete earlier Bots-off set and leaves custom sets untouched"
        status: pass
    human_judgment: false
  - id: D4
    description: "whatsapp.send is a known and an action approval kind, and the full action inbox filter still parses"
    requirement: PWA-05
    verification:
      - kind: unit
        ref: "packages/contracts/src/approvals.test.ts#KNOWN_APPROVAL_KINDS appends Work Zone connector calls and session changes after delegated changes"
        status: pass
      - kind: unit
        ref: "packages/contracts/src/tool-approvals.test.ts#the tool_call view is an approval view bounded at 12 preview fields"
        status: pass
    human_judgment: false
  - id: D5
    description: "OCW_MESSAGING_PERSONAL_MAX_LIVE defaults to 50, accepts 1-1000 and refuses 0, 1001 and non-integers"
    requirement: PWA-07
    verification:
      - kind: unit
        ref: "apps/api/src/config/env.test.ts#caps the personal WhatsApp workers running at once (Phase 34, default 50, 1-1000)"
        status: pass
    human_judgment: false

duration: 12min
completed: 2026-12-28
status: complete
---

# Phase 34 Plan 02: W1 foundations for personal WhatsApp Summary

**The messaging broker now creates worker networks through `createBotNetwork` (ADR-0136). This plan also adds the `messaging.personal` Bots grain, a data-only backfill so Bots-off sets from before phase 34 deny that grain, the `whatsapp.send` approval kind and the `OCW_MESSAGING_PERSONAL_MAX_LIVE` cap (default 50).**

## Performance

- **Duration:** about 12 min (wall clock)
- **Started:** 2026-12-28T21:07:35Z
- **Completed:** 2026-12-28T21:19:38Z
- **Tasks:** 2, plus the coordinator's security fix
- **Files modified:** 15 (3 created)

## Accomplishments
- `apps/sandboxd/src/messaging.ts` calls `createBotNetwork(...)` with the same spec: Internal, the isolated IPv4 gateway, no IPv6 and the messaging labels. No raw `"/networks/create"` call is left.
- `messaging.personal` is on the `bots` surface and held by every role. The Bots module's patterns include it. It is not admin-only, not in LEAD_PERMISSIONS and not in AGENT_PERMISSIONS.
- The backfill migration `20270102091000_personal_whatsapp_bots_off_backfill` adds the 14th deny row to every complete 13-row Bots-off set. Each added row gets a system audit record with `via: module_access_backfill`. Custom sets are left as they are, and a second run adds nothing.
- `whatsapp.send` is appended to `ACTION_APPROVAL_KINDS` and `KNOWN_APPROVAL_KINDS`.
- `OCW_MESSAGING_PERSONAL_MAX_LIVE` sits beside the other `OCW_MESSAGING_*` variables.

## Task Commits

1. **Task 1: Messaging worker networks through createBotNetwork**: `cd0e01da6` (test, RED), `f17fb262c` (feat, GREEN)
2. **Task 2: messaging.personal, whatsapp.send, running cap**: `495bbb3f6` (test, RED), `9bb380793` (feat, GREEN)
3. **Coordinator security fix: Bots-off backfill**: `102fbea94` (test, RED), `25c174291` (fix, GREEN)

## Decisions Made
- **The grain goes at the end of the enum.** The plan said "next to the messaging grains", but the enum is append-only and `permissions.test.ts` pins every earlier index. Only the `at(-1)` assertion for `connector.share` moved, to `[114]`.
- **Turning Bots on needs no API change.** The backfill copies the 07.38 audit shape. `messaging.personal` is not a `protectedRule`, so the switch already deletes the row when Bots is turned on. Existing deny rows with an author keep their original provenance.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 3 - Blocking] Updated the per-role table in `resolve.test.ts`**
- **Found during:** Task 2
- **Issue:** `EXPECTED: Record<OrgRole, Record<Permission, boolean>>` must list every permission, so adding the grain broke the `@ocw/api` typecheck.
- **Fix:** Added `"messaging.personal": true` for each of the 4 roles.
- **Files modified:** `apps/api/src/modules/organization/permissions/resolve.test.ts`
- **Committed in:** `9bb380793`

**2. [Coordinator security fix, Rule 2] Backfilled the deny into earlier Bots-off sets**
- **Found during:** security review of Task 2, sent by the coordinator
- **Issue:** The module stores one deny row per pattern. Units or people who turned Bots off before phase 34 hold 13 rows, so `messaging.personal` would stay allowed for them, and Settings would show their Bots state as `custom`.
- **Fix:** A data-only migration that follows 20261103045700 (07.7-02) and the 07.38 delegation backfill, plus an upgrade integration test. The test migrates the real predecessor, seeds complete, partial, tool-scoped and already completed sets across two organizations, then runs the backfill twice.
- **Files:** the migration folder (`migration.sql` and a `snapshot.json` that copies the predecessor's ddl) and `packages/db/src/personal-whatsapp-bots-backfill.int.test.ts`
- **Committed in:** `102fbea94`, `25c174291`

**Total deviations:** 2 (1 blocking, 1 security fix from the coordinator). Neither adds scope.

## Issues Encountered
- At first the integration setup failed on plan 34-01's migration, which was still being written (`messaging_personal_owner_uq already exists`). That has since been fixed: `module-access.int.test.ts` passes (27/27) and the backfill test passes.
- The `@ocw/contracts` typecheck reports errors only in `bot-capabilities.test.ts`: the WHATSAPP_* exports were missing while a parallel plan's RED test was in progress. My files type-check cleanly. The `@ocw/api` and `@ocw/sandboxd` typechecks are clean.

## Follow-ups for the coordinator (files I do not own)
- **`apps/api/src/upgrade.int.test.ts`:** `HEAD_ONLY` must list `20270102090000_personal_whatsapp` and `20270102091000_personal_whatsapp_bots_off_backfill`, or the upgrade test fails. No phase 34 plan owns that file.
- **Snapshot chain:** `20270102091000…/snapshot.json` copies the ddl of 34-01's snapshot as it was at commit time (`prevIds: ["30d24a83-…"]`). 34-01 already regenerated its snapshot once. If it regenerates again, refresh mine: same ddl, `prevIds = [34-01's id]`.
- **The cap's wiring:** `OCW_MESSAGING_PERSONAL_MAX_LIVE` is not yet passed in `compose.yaml` or documented in `docs/MESSAGING.md`. Plan 10 consumes it.

## Verification
- Unit: sandboxd messaging, networks, recovery and egress; contracts permissions, module-access, approvals, tool-approvals and work-zone-control; api env, resolve and delg-grains; web approvals and lib. 133 files, 1,885 tests, all passing.
- Integration: `module-access.int.test.ts` (27 passing) and `personal-whatsapp-bots-backfill.int.test.ts` (1 passing).
- Typecheck: `@ocw/sandboxd` and `@ocw/api` are clean. `@ocw/contracts` is clean outside the parallel plan's `bot-capabilities.test.ts`.
- `pnpm verify` was not run. Per the shared-tree rules, only focused checks ran.

## User Setup Required
None.

## Next Phase Readiness
- Plans 07, 10 and 16 can use `messaging.personal`, `whatsapp.send` and `OCW_MESSAGING_PERSONAL_MAX_LIVE`.

## Self-Check: PASSED
- Every created file exists. All six task commits are in `git log`: `cd0e01da6`, `f17fb262c`, `495bbb3f6`, `9bb380793`, `102fbea94` and `25c174291`.

---
*Phase: 34-personal-whatsapp-for-alter*
*Completed: 2026-12-28*
