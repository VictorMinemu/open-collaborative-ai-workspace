---
phase: 34-personal-whatsapp-for-alter
plan: "19"
subsystem: agent
status: complete
tags: [whatsapp, onboarding, skills, personal-agent]
requires:
  - phase: 34-07
    provides: personalAccess (active member, org switch, messaging.personal)
  - phase: 34-12
    provides: ocw_whatsapp_read (chats, scope names) and ocw_whatsapp_draft (offer_link, propose_chats)
  - phase: 34-13
    provides: personal_whatsapp follow-ups proposed through ocw_automation_propose
  - phase: 33-11
    provides: the onboarding skill v2 (steps 1-8, After Save window)
provides:
  - "apps/api/src/modules/skills/system/onboarding/whatsapp-step.md: step 8 WhatsApp, one list item in the SKILL.md style"
  - "SystemSkills.internal() returns `files` (every file of the folder, sorted, frozen) beside name, version and text"
  - "onboarding.ts interviewSkill: splices step 8 before '8. **Last questions**' (renumbered 9) only when personalAccess passes, in the turn's transaction; the after-save window reads the same text"
affects: [34-20, 34-21]
tech-stack:
  added: []
  patterns:
    - "A conditional skill step lives as a sibling file of the internal skill and is spliced by the API, so the switch-off text is SKILL.md byte for byte"
key-files:
  created:
    - apps/api/src/modules/skills/system/onboarding/whatsapp-step.md
    - apps/api/src/modules/agent/onboarding-whatsapp.int.test.ts
  modified:
    - apps/api/src/modules/skills/loader.ts
    - apps/api/src/modules/skills/loader.test.ts
    - apps/api/src/modules/agent/onboarding.ts
decisions:
  - "SKILL.md is not touched at all (frontmatter version stays 2): the orchestrator required the switch-off text to be byte-identical to today's SKILL.md, and the phase 33 test pins version 2. The turn's skill version (the sha256 over every file of the folder) already changes with the new file."
  - "The after-save window reads the same composed text as the interview turns (one helper), so the skill text does not change between the interview and the turns after Save."
  - "If SKILL.md ever loses the exact '\\n8. **Last questions**' line (or has it twice), the step is not spliced anywhere else: the plain SKILL.md is served."
  - "The grain-denied case uses a messaging.personal deny on the owner's unit (the grain the Bots switch carries, 34-02). A full Bots deny also removes bot.read, so the owner could not message the agent at all."
metrics:
  duration: "about 35 minutes"
  completed: 2026-12-28
actuals:
  tokens: 5000
  tasks: 2
  commits: 3
---

# Phase 34 Plan 19: Onboarding step 8, WhatsApp only when the switch allows it Summary

The interview now offers WhatsApp as step 8, between the voices step and the last questions, but only when the organization switch is on and the resolver allows `messaging.personal` for the owner. In every other case the interview turn carries the shipped SKILL.md byte for byte, and it does not mention WhatsApp.

## What was built

- **`whatsapp-step.md`** (1.6 KB, one numbered item in the SKILL.md style). The step:
  - offers to connect WhatsApp and lists the scope choices: the chats they pick (recommended, with the option to have the agent propose work chats), all chats, or none for now;
  - states the D-06 risk in one sentence: an unofficial connection through WhatsApp Web, WhatsApp may restrict the number, and reading only is lower risk than sending;
  - on yes, calls `ocw_whatsapp_draft` with `offer_link` and never asks for the phone number in chat. If the answer is "already linked", it skips the linking;
  - for work chats, calls `ocw_whatsapp_read` with `chats` and scope `names`, then `ocw_whatsapp_draft` with `propose_chats`;
  - learns one WhatsApp voice from the owner's own sent messages, the same way as step 7, and never quotes a message;
  - ends the turn with a plain message that offers one or two follow-ups. In the next turn, before reading anything else, it proposes them with `ocw_automation_propose` and `source: "personal_whatsapp"` (every 10 minutes by default);
  - on no, points to the WhatsApp page;
  - states that raw messages never go into memory.
- **Loader**: `internal()` also returns `files`. `read()` still refuses every file of an internal skill.
- **`onboarding.ts`**: `interviewSkill(tx, p)` calls `personalAccess` in the turn's transaction. When access passes, it inserts the step before `\n8. **Last questions**` and renumbers that line to 9. When it fails, it returns SKILL.md unchanged. It keeps the skill's own version and is used by both `onboardingBlocksFor` and `afterSaveBlock`. Their `perms` and `core` parameters are widened to the full `PermissionService` and `Core`, which `mentions.ts` already passes.
- The composed text is 13.3 KB. That is under the 16 KiB onboarding cap (now tested) and the 32 KiB turn cap.

## TDD record (RED observed before GREEN)

| Task | RED | GREEN |
|---|---|---|
| 1 | 3 loader cases failed: `internal().files` missing, the shipped file list, the step file missing | 37/37 loader tests pass (scan finds nothing in the step, all phrases present, cap held) |
| 2 | 2 of 4 int cases failed (step not spliced with the switch on, already linked); the two off cases already passed | 4/4 new int cases plus 10/10 `onboarding.int` pass |

## Verification

- `pnpm exec vitest run apps/api/src/modules/skills/loader.test.ts`: 37 passed (every phase 33 skill test included).
- `pnpm exec vitest run apps/api/src/modules/agent/onboarding-whatsapp.int.test.ts apps/api/src/modules/agent/onboarding.int.test.ts`: 14 passed.
- `pnpm exec vitest run apps/api/src/modules/agent-channel/onboarding-turns.int.test.ts`: passed (with the loader test, 43 total).
- `pnpm --filter @ocw/api typecheck`: clean. Biome clean on the touched files.
- `git diff` of SKILL.md against the start of the plan: empty. `grep -n "whatsapp-step.md" apps/api/src/modules/agent/onboarding.ts` shows the splice.
- `pnpm verify` not run (focused checks only, as the shared-tree rules require).

## Deviations from Plan

### Deviations

**1. [Orchestrator directive] SKILL.md frontmatter version not bumped to 3**
- **Found during:** Task 1
- **Issue:** The plan asked for `version: 3`. The orchestrator required the switch-off interview text to be byte-identical to today's SKILL.md and every phase 33 skill test to stay green. The phase 33 test pins `version: 2`.
- **Fix:** SKILL.md is unchanged. The plan's acceptance diff is empty. The turn's sha256 version changes anyway, because it covers the new file.
- **Commit:** f4deeedf9

**2. [Rule 3 - Blocking] Formatted a pre-existing over-long line in loader.test.ts**
- **Found during:** Task 1 (Biome check of the touched file)
- **Issue:** A phase 33 WR-09 line in `loader.test.ts` was not Biome-formatted.
- **Fix:** `biome format` on the file (style-only commit).
- **Commit:** 14ea672f3

**3. [Rule 2 - Consistency] The after-save window reads the same composed skill text**
- **Found during:** Task 2
- **Fix:** `afterSaveBlock` uses `interviewSkill` too (same personalAccess check). It is covered by the existing WR-01 `onboarding.int` case, which still passes.
- **Commit:** 288f324d7

## Known Stubs

None.

## Threat mitigations

- T-34-19-01: the step forbids quoting and says raw messages never go into memory; the profile is still a card the owner confirms.
- T-34-19-02: splice only after `personalAccess` (switch and grain); the switch-off and grain-denied texts are pinned equal to SKILL.md.
- T-34-19-03: follow-ups are proposed in a new turn before reading again, as `automation.create` proposals.
- T-34-19-04: the step tells the agent never to ask for the phone number; linking happens only on the card.

## Commits

- f4deeedf9: feat(api): the onboarding skill gains the WhatsApp step file and internal() returns its folder's files (34-19)
- 14ea672f3: style(api): format the onboarding Import-step test line (34-19)
- 288f324d7: feat(api): the interview splices WhatsApp step 8 only when the owner may use personal WhatsApp (34-19)

## Self-Check: PASSED

- FOUND: apps/api/src/modules/skills/system/onboarding/whatsapp-step.md
- FOUND: apps/api/src/modules/agent/onboarding-whatsapp.int.test.ts
- FOUND: f4deeedf9, 14ea672f3, 288f324d7
