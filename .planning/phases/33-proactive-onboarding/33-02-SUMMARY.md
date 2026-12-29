---
phase: 33-proactive-onboarding
plan: "02"
subsystem: agent-onboarding
status: complete
tags: [onboarding, skills, contracts, personal-agent]
requires: []
provides:
  - "onboarding skill v2 (tools → connect → consented read → hypotheses → day-to-day → voices → last questions → profile → useful after Save)"
  - "ONBOARDING_LIMITS maxQuestions 14, maxTurns 60"
affects:
  - "every interview turn (the skill text the API carries)"
  - "33-05 ADR (records the new numbers and the removed out-of-scope lines)"
tech-stack:
  added: []
  patterns:
    - "skill text pinned by step-scoped text assertions (bold step markers sliced in order)"
    - "every ocw_ token in the skill checked against drift-rules KNOWN_TOOLS"
key-files:
  created: []
  modified:
    - packages/contracts/src/onboarding.ts
    - packages/contracts/src/onboarding.test.ts
    - apps/api/src/modules/agent/onboarding.int.test.ts
    - apps/api/src/modules/skills/loader.test.ts
    - apps/api/src/modules/skills/system/onboarding/SKILL.md
decisions:
  - "The Import link moved from the removed 'Another assistant' question into How to ask: offered whenever the person mentions another assistant (importPath kept)."
  - "Tainted work is sequenced in the skill: reads in reading turns; automation, reminder and skill cards only in the next turn started by the person's plain reply; the follow-up list ends the result turn as a plain message, not ocw_ask."
  - "Loader test imports drift-rules KNOWN_TOOLS as PLATFORM_TOOLS to avoid clashing with the file's older local KNOWN_TOOLS set."
metrics:
  duration: "~25 min"
  completed: 2026-12-28
actuals:
  tokens: 9500
  tasks: 2
  commits: 3
---

# Phase 33 Plan 02: Interview v2 skill and 14/60 limits Summary

The internal `onboarding` skill now runs D-02's agreed flow (tools first, connect, consented scoped read, hypotheses,
voices per channel and audience, boundaries and proactivity, ten-section profile, then one real result and up to three
follow-ups), generic for any person and tool stack, and the interview allows 14 questions and 60 turns.

## What changed

- `ONBOARDING_LIMITS`: `maxQuestions: 14` (soft guidance, 8 to 12 minutes) and `maxTurns: 60`; the turn-limit
  integration case derives 59/60 from `ONBOARDING_LIMITS.maxTurns` (no literals). `apps/api/src/modules/agent/onboarding.ts`
  unchanged.
- `SKILL.md` version 2, sections in order: Goal; Start from what OCW knows (person_context paragraph and bullets
  verbatim); How to ask; The flow (8 bold steps); Never ask (unchanged); A real request comes first (unchanged);
  The profile (ten D-03 sections, under 6 KB); After Save; Out of scope (only the approval-rules and copy-profile bullets).
- No WhatsApp step (Phase 34 adds it); no style-imitation or check-in bans.
- Skill size: **10,360 bytes** (cap 16,384).
- `ocw_` tools named (all in `KNOWN_TOOLS`): `ocw_ask`, `ocw_automation_propose`, `ocw_connect`, `ocw_connector_call`,
  `ocw_connector_find`, `ocw_connector_list`, `ocw_profile_propose`, `ocw_reminder_create`, `ocw_skill_find`,
  `ocw_task_continue`, `ocw_task_finish`, `ocw_task_start`.

## TDD evidence

- Task 1 RED: contract test failed against 6/40 (1 failed, 7 passed); GREEN: both suites 17/17 passed (int test 96 s,
  real PostgreSQL and Redis).
- Task 2 RED: the three rewritten loader cases failed against version 1 (frontmatter `version: 2` missing, `**Expectations**`
  marker absent, "one real result" absent); GREEN: `loader.test.ts` + `drift.test.ts` 33/33; whole `apps/api/src/modules/skills`
  folder 42 files, 412 tests passed.

## Commits

| Task | Commit | Message |
|------|--------|---------|
| 1 | 1da942bfc | feat(contracts): the onboarding interview allows 14 questions and 60 turns |
| 2 | 9b065531a | feat(api): onboarding skill v2 runs the agreed proactive flow |

## Deviations from Plan

None - plan executed as written. Minor: step markers are written `**Expectations**.` (period outside the bold) so the
test's exact markers match; a few lines were reflowed so asserted phrases do not break across lines.

## Known Stubs

None.

## Threat Flags

None. No new tool, route or outbound path; T-33-02-01..05 mitigations are in the skill text and the 16 KiB test cap.

## Self-Check: PASSED

- FOUND: apps/api/src/modules/skills/system/onboarding/SKILL.md (`version: 2`, 10,360 bytes)
- FOUND: 1da942bfc, 9b065531a
- Acceptance greps: `version: 2` 1 line; whatsapp 0; removed wording 0; no `turns = 39|turns: 40|toBe(40)`.
