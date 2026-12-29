---
phase: 33-proactive-onboarding
plan: "01"
subsystem: contracts
status: complete
tags: [profile, memory, openclaw-mirror, tracer, security]
requires: []
provides:
  - "PROFILE_SECTIONS with ten sections in D-03 order (people, howYouWrite, whenToReachYou added)"
  - "MEMORY_LIMITS.profileBytes 6_144 and the 6 KB profile_too_large sentence"
  - "ProfileSectionText refuses a level-two heading line (contracts and plugin mirror)"
  - "Tracer: plugin-shaped proposal -> API route -> card -> saved PROFILE.md"
affects: [33-02, 33-06, 33-09, 33-12]
tech-stack:
  added: []
  patterns: ["hand mirror pinned by parity assertions", "refuse, never rewrite, model-written section text"]
key-files:
  created: []
  modified:
    - packages/contracts/src/memory.ts
    - packages/contracts/src/memory.test.ts
    - packages/contracts/src/memory-growth.test.ts
    - apps/openclaw-channel/src/agent-channel-protocol.ts
    - apps/openclaw-channel/src/plugin-contract.test.ts
    - apps/api/src/modules/agent-channel/profile-propose.int.test.ts
decisions:
  - "Profile sections refuse any line matching /^\\s*##\\s/ after CRLF/CR -> LF, so a proposed section can never re-parse as another section (coordinator security fix)"
metrics:
  duration: "~35 min"
  completed: 2026-12-28
actuals:
  tokens: 8000
  tasks: 3
  commits: 3
---

# Phase 33 Plan 01: Ten-section 6 KiB profile contract, mirror and tracer Summary

The profile contract now has ten sections in the D-03 order and a 6,144-byte cap, mirrored in the OpenClaw plugin with a parity line. A 6,144-byte proposal travels from the plugin-shaped body through the API route to a saved PROFILE.md with the D-03 headings, and 6,145 bytes is refused with the 6 KB sentence. A section holding a `## ` heading line is now refused in both copies.

## Tasks

| # | Task | Commit |
|---|------|--------|
| 1 | Tracer: ten-section 6 KiB profile, contract + mirror + API proof | 9bd42a3f9 |
| 2 | Limits test pinned to 6144; sweep of old bounds | 1a2dbf37b |
| 3 | Security fix (coordinator request): refuse heading lines in sections | c79eb2a11 |

## TDD evidence

- **Task 1 RED:** `memory.test.ts` had 4 failures (D-03 order and 6 KiB cap, old-profile parse plus new render order, 6144 size refusal with the three new keys, 6 KB sentence and save bound). The `profile-propose.int.test.ts` tracer failed with `expected 4096 to be 6144`. **GREEN:** 240/240 for contracts and plugin, 8/8 for the API integration test.
- **Task 2:** `memory-growth.test.ts` "leaves nested files and profiles alone" failed against the stale 4096 after Task 1. It was updated to 6144 and passes.
- **Security fix RED:** the new round-trip/injection test in `memory.test.ts` failed, and the plugin parity variant failed (`expected true to be false`). **GREEN:** 241/241. The API tracer is still 8/8.

## Verification

- `pnpm exec vitest run` on memory.test, memory-growth.test, plugin-contract.test and profile-tool.test: 258 passed. profile-propose.int.test: 8 passed against real PostgreSQL, Redis and pg-boss.
- `pnpm --filter @ocw/contracts typecheck` and `@ocw/openclaw-channel typecheck` are clean. `@ocw/api` and `@ocw/web` typechecks are also clean, so no exhaustive map breaks with the new keys.
- Biome is clean on all touched files. Two pre-existing `useTemplate` infos remain at plugin-contract.test.ts:7693/7695 (mini app block, not this plan's).
- Acceptance greps: `profileBytes: 6_144` appears once in each copy. `over 6 KB` is in both. `ten sections` is in the tool description. The parity test has `MEMORY_LIMITS.profileBytes`. Under `apps/api/src`, this plan changed only `profile-propose.int.test.ts`. The other two changed API files (`skills/loader.test.ts`, `onboarding/SKILL.md`) belong to another executor.
- Sweep grep (`4 KiB|4_096|seven sections|seven fixed`): no profile-related hits remain. The remaining hits are unrelated: 64 KiB skill file bounds and "seven `ocw_browser_*` tools". The new doc comment's "seven older keys" is intentional.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] `ProfileSaveRequest` size assertions in memory.test used the 4,096 literal**
- **Found during:** Task 1
- **Fix:** moved to 6,144 / 6,145 / 3,073 two-byte chars. Also asserted the exact 6 KB sentence.
- **Commit:** 9bd42a3f9

### Added at the coordinator's request

**2. Security: heading injection inside a profile section**
- **Issue:** a section value with a line like `## What I always ask first` passed Zod. It rendered into PROFILE.md and re-parsed as another section, so the card could show text the person did not approve.
- **Fix:** `ProfileSectionText` refuses any line matching `/^\s*##\s/u` after `\r\n`/`\r` become `\n`, in `@ocw/contracts` and the plugin mirror. A superset of the "## " request: tab after `##` also refused, since the parser treats `##\t` as a heading. `###` and a mid-line `##` are still allowed. Tests prove that render→parse round-trips all ten sections with an empty `other`, and that injected headings (LF, CRLF, CR, indented, tab) are refused in both copies.
- **Blast radius:** only agent proposals (`AgentChannelProfilePropose`). The API's edited save does not validate with `ProfileSections`, so it imports only the type. The person's own edits are unchanged.
- **Commit:** c79eb2a11

## Notes for other plans

- **Plan 12:** these files still state 4 KiB / seven sections and will fail or misstate after this contract change:
  - `apps/api/src/modules/memory/files.ts`: message "over 4 KB".
  - `apps/api/src/modules/memory/files.test.ts:126`.
  - `apps/api/src/modules/memory/outside-content.int.test.ts:346`.
  - `apps/api/src/modules/memory/profile.int.test.ts:358,394`: `{bytes: 4097}` and "exactly 4,096 bytes saves" now sit under the 6 KiB bound.
  - `apps/api/src/modules/agent-channel/profile-propose.ts:31` comment.
  - `apps/openclaw-channel/src/api-client.ts:1447` comment.
  - `apps/openclaw-channel/src/profile-tool.test.ts:128` title. It still passes.

  I did not run or edit any of these because they are not this plan's files.

## Known Stubs

None.

## Self-Check: PASSED

- Commits 9bd42a3f9, 1a2dbf37b and c79eb2a11 are present in `git log`.
- All six modified files exist, and their changes are committed.
