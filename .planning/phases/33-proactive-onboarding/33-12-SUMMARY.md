---
phase: 33-proactive-onboarding
plan: "12"
subsystem: memory
status: complete
tags: [profile, memory, openclaw-plugin, limits]
requires: ["33-01"]
provides:
  - "Plugin ocw_profile_propose refusal sentence built from MEMORY_LIMITS.profileBytes (6 KB)"
  - "Memory profile_too_large messages built from MEMORY_LIMITS.profileBytes / 1024"
  - "Memory tests at the 6,144-byte bound for user, approved and agent actors"
affects: []
tech-stack:
  added: []
  patterns: ["user-facing size sentences derived from the contract limit, never a literal"]
key-files:
  created: []
  modified:
    - apps/openclaw-channel/src/profile-tool.ts
    - apps/openclaw-channel/src/profile-tool.test.ts
    - apps/openclaw-channel/src/api-client.ts
    - apps/api/src/modules/agent-channel/profile-propose.ts
    - apps/api/src/modules/memory/files.ts
    - apps/api/src/modules/memory/profile.ts
    - apps/api/src/modules/memory/files.test.ts
    - apps/api/src/modules/memory/profile.int.test.ts
    - apps/api/src/modules/memory/outside-content.int.test.ts
decisions:
  - "The plugin's bad_sections sentence reads the mirror's MEMORY_LIMITS.profileBytes, like the API messages"
metrics:
  duration: "~40 min"
  completed: 2026-12-28
actuals:
  tokens: 9000
  tasks: 2
  commits: 3
---

# Phase 33 Plan 12: Ten-section 6 KiB profile on the plugin tool and memory refusals Summary

Every profile size sentence a person or the agent sees now comes from `MEMORY_LIMITS.profileBytes` and says 6 KB: the plugin's `bad_sections` refusal, the memory write's `profile_too_large` and the profile card save's refusal. The memory tests prove the 6,144/6,145 bound for user, approved and agent actors, and the plugin test pins the ten keys in D-03 order.

## Tasks

| # | Task | Commit |
|---|------|--------|
| 1 | Plugin tool, API client and propose route say ten sections and 6 KiB | e81399a7b |
| 2 | Memory refusals read the limit; memory tests move to 6,144 bytes | c4a02d2ff |

## TDD evidence

- **Task 1 RED:** `profile-tool.test.ts` failed with `expected '...each 1 to 1500 characters, 4 KB in all...' to contain '6 KB in all'`. The explicit order check (10 keys, `people` third, `whenToReachYou` last) passed straight away because 33-01 was already in. **GREEN:** 11/11.
- **Task 2 RED (unit):** `files.test.ts` failed with `user: expected 'The profile is over 4 KB' to be 'The profile is over 6 KB'`. **GREEN:** 14/14.
- **Task 2 RED (integration):** I could not observe it. Two attempts with the old message lines temporarily restored both died in setup (`Connection terminated unexpectedly`, 0 assertions run) while 108+ test containers from parallel executors were up. The trap-guarded restore put back the exact sources that later passed. The new assertions compare against the literal "6 KB" sentences, so they cannot pass against the old "4 KB" text.

## Verification

- `profile-tool.test.ts` + `plugin-contract.test.ts`: 185 passed.
- `profile.int.test.ts` + `outside-content.int.test.ts` + `profile-propose.int.test.ts`: **38/38 passed** against real PostgreSQL and Redis once the containers settled. The first runs failed only in fixture setup, for infrastructure reasons.
- Secret cases still green, unchanged: `files.test` "root PROFILE.md ... over 6 KiB or with a secret is refused for user, approved and agent actors alike"; `outside-content.int` "Ana's PROFILE.md over 6 KiB → 422 profile_too_large; a secret anywhere in the text → secret_detected"; `profile.int` "an edit holding a secret → 422 secret_detected". `profile_card_only` and the outside-content checks were not touched.
- `pnpm --filter @ocw/openclaw-channel typecheck` and `pnpm --filter @ocw/api typecheck` are clean. Biome is clean on all touched files, apart from one pre-existing info.
- Acceptance greps: `MEMORY_LIMITS.profileBytes / 1024` is in files.ts:119 and profile.ts:160. No `4 KB|4 KiB|4_096|4_097|4,096` hit remains in the nine files. The one remaining "seven" (profile.int.test.ts:94, "seven of the ten sections") is accurate, because that fixture sends seven keys.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] The plugin's model-facing `bad_sections` sentence still said "4 KB in all"**
- **Found during:** Task 1. The plan only listed comments, so this was not in it.
- **Fix:** built the sentence from the mirror's `MEMORY_LIMITS.profileBytes / 1024`, with a test assertion.
- **Commit:** e81399a7b

**2. [Rule 1 - Bug] The outside-content rename case used a 5,000-byte file as "oversized"**
- **Found during:** Task 2. 5,000 bytes now fits under 6,144, so the rename would have been allowed.
- **Fix:** it now uses `MEMORY_LIMITS.profileBytes + 1`. The service-actor case also asserts the full `{ bytes: 6145, limit: 6144 }` details.
- **Commit:** c4a02d2ff

## Known Stubs

None.

## Self-Check: PASSED

- Commits e81399a7b and c4a02d2ff are in `git log`.
- All nine modified files exist and are committed.
