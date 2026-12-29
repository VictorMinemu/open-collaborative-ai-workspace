---
phase: 33-proactive-onboarding
plan: "06"
subsystem: contracts
status: complete
tags: [profile, person-context, turn-budget, openclaw-mirror]
requires: ["33-01"]
provides:
  - "TURN_PERSON_CONTEXT_BYTES 12_288 in @ocw/contracts and the plugin mirror, pinned by a parity line"
  - "profilePropose doc: ten fixed sections, at most 6 KiB"
  - "Proof that a full 6 KiB profile rides whole in person_context (with lists) and in the owner's DM turn memory"
affects: [33-10]
tech-stack:
  added: []
  patterns: ["hand mirror pinned by parity assertions", "sizes derived from MEMORY_LIMITS / TURN_PERSON_CONTEXT_BYTES, never literals"]
key-files:
  created: []
  modified:
    - packages/contracts/src/bot-capabilities.ts
    - packages/contracts/src/bot-capabilities.test.ts
    - apps/openclaw-channel/src/agent-channel-protocol.ts
    - apps/openclaw-channel/src/plugin-contract.test.ts
    - apps/api/src/modules/agent/person-context.ts
    - apps/api/src/modules/agent/person-context.int.test.ts
    - apps/api/src/modules/bot-capabilities/memory.int.test.ts
decisions:
  - "person_context cap raised 8 KiB -> 12 KiB (Phase 33 D-03); shape, pop order and turnFileBytes unchanged"
metrics:
  duration: "~65 min (most of it waiting on integration containers under load)"
  completed: 2026-12-28
actuals:
  tokens: 6000
  tasks: 2
  commits: 2
---

# Phase 33 Plan 06: person_context and turn budget for the 6 KiB profile Summary

The interview's `person_context` cap is now 12,288 bytes in the contracts and the OpenClaw plugin mirror, with a parity line. A near-6 KiB profile now rides whole beside both units, all 20 projects and some connectors. At 8 KiB the same fixture kept only 9 projects. A `PROFILE.md` of exactly 6,144 bytes rides first and whole in the owner's DM turn, inside the unchanged 8 KiB `turnFileBytes`.

## Tasks

| # | Task | Commit |
|---|------|--------|
| 1 | `TURN_PERSON_CONTEXT_BYTES` 12 KiB in contracts and plugin, parity line, person-context proof | b4e04985b |
| 2 | Proofs: 6 KiB profile whole in turn memory; contract accepts 6,144 and refuses 6,145; size refusal at 12,289 | a1dff8b46 |

## TDD evidence

- **Task 1 RED:** the plugin parity failed with `expected 8192 to be 12288`. In person-context.int, the near-6 KiB profile case failed with `expected [ …(9) ] to have a length of 20 but got 9`, because at 8 KiB the projects were being cut.
- **Task 1 GREEN:** person-context.int and plugin-contract passed 178/178. Typechecks for `@ocw/contracts`, `@ocw/openclaw-channel` and `@ocw/api` are clean.
- **Task 2:** after Task 1, the existing contract case that asserted the 8,193-byte refusal no longer held. It now derives from `TURN_PERSON_CONTEXT_BYTES + 1` and adds 30 120-character connectors so the profile stays within its own 6 KiB cap. The new cases passed once Task 1 was in, as the plan expected. Contracts passed 142/142, and memory.int passed 19/19 against real PostgreSQL.

## Verification

- `pnpm exec vitest run apps/api/src/modules/agent/person-context.int.test.ts apps/openclaw-channel/src/plugin-contract.test.ts`: 178 passed.
- `pnpm exec vitest run packages/contracts/src/bot-capabilities.test.ts`: 142 passed. `apps/api/src/modules/bot-capabilities/memory.int.test.ts`: 19 passed.
- The `@ocw/contracts`, `@ocw/openclaw-channel` and `@ocw/api` typechecks are clean.
- Biome is clean on all touched files. The two `useTemplate` infos at plugin-contract.test.ts:7700 are pre-existing (mini app block).
- Acceptance greps:
  - `TURN_PERSON_CONTEXT_BYTES = 12_288` appears in both copies.
  - There is no `8 KiB` in person-context.ts.
  - There is no `seven fixed sections` in bot-capabilities.ts.
  - `profileBytes` appears in memory.int.
  - `TURN_PERSON_CONTEXT_BYTES` appears in bot-capabilities.test.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Test gap] The grown-profile case would have passed vacuously at 8 KiB**
- **Found during:** Task 1 RED
- **Issue:** the conditional pop-order assertions also hold when every list is empty. A full profile at 8 KiB therefore still passed, and the case proved nothing about the raise.
- **Fix:** added `units` length 2, `workZoneProjects` length 20 and `connectorsAvailable` non-empty. These hold at 12 KiB and fail at 8 KiB (9 projects). All existing pop-order assertions were kept.
- **Commit:** b4e04985b

**2. [Rule 1 - Bug] The existing 8 KiB serialized-size contract case broke once the bound moved**
- **Found during:** Task 2
- **Fix:** the case is now derived from `TURN_PERSON_CONTEXT_BYTES`, and the profile filler is checked against `MEMORY_LIMITS.profileBytes`.
- **Commit:** a1dff8b46

## Environment notes

- The integration runs failed several times before any case ran: a testcontainers health-check timeout, then `Connection terminated unexpectedly` in `cloneFromTemplate`, and a hook timeout with `OCW_TEST_PG_DEDICATED=1`. The cause was host load from parallel executors (about 118 containers, load average 39). After waiting, the same files passed unchanged. No code was changed for this.

## Threat Flags

None. The closed `TurnPersonContext` shape is unchanged. The no-email, single-id and no-Mia-data assertions still pass at 12 KiB.

## Known Stubs

None.

## Self-Check: PASSED

- Commits b4e04985b and a1dff8b46 are present in `git log`.
- All seven modified files exist, and their changes are committed. STATE.md and ROADMAP.md were not touched.
