---
phase: 35-onboarding-stage-and-guided-tour
plan: "26"
subsystem: e2e
status: complete
tags: [e2e, onboarding, fixtures, skills, D-16, D-17]
requires:
  - phase: 35-16
    provides: "freshPersonalAgent / freshPersonalBot end the interview by default; endInterview / expireInterview"
  - phase: 35-18
    provides: "the stage's Exit goes to Team chat (/chat) and keeps the interview running"
  - phase: 35-21
    provides: "support/memory-growth.ts and support/personal-whatsapp.ts no longer import skipInterview"
provides:
  - "e2e/support/skills.ts without skipInterview (and its unit case gone)"
  - "skill-card, skill-editor, skill-delivery, skill-review reach normal agents through the shared creation helpers only"
  - "proactive-onboarding's hero case: Exit -> /chat, then the interview chat by its URL for First chat"
affects: [35-27]
actuals:
  tokens: 2400
  tasks: 2
  commits: 3
tech-stack:
  added: []
  patterns:
    - "Read the dm id from the hero's own create response (page.waitForResponse + CreatePersonalBotResponse) instead of the post-Exit URL"
key-files:
  created: []
  modified:
    - e2e/support/skills.ts
    - e2e/support/skills.test.ts
    - e2e/tests/proactive-onboarding.spec.ts
    - e2e/tests/skill-card.spec.ts
    - e2e/tests/skill-delivery.spec.ts
    - e2e/tests/skill-editor.spec.ts
    - e2e/tests/skill-review.spec.ts
key-decisions:
  - "All five specs' agents come from freshPersonalAgent / freshPersonalBot, so every skip was deleted; no endInterview call was needed"
  - "The hero's dm id comes from the browser's own POST /agents/personal answer, parsed by the contracts' CreatePersonalBotResponse, and the stage URL is checked against that agent id"
metrics:
  duration: "~75 min (most of it waiting for the shared e2e lock)"
  completed: "2026-12-29"
---

# Phase 35 Plan 26: Skills helpers and the hero spec off the owner's skip Summary

`skipInterview` is gone from `e2e/`: the four skill specs and the hero spec reach normal agents through the shared
creation helpers (D-16), and the hero case now follows Exit to Team chat (D-17) before opening the interview chat by
its URL.

## What changed

- **proactive-onboarding.spec.ts (Task 1, tracer).**
  - Hero case: the spec waits for the hero's own `POST /api/v1/agents/personal` answer and parses it with
    `CreatePersonalBotResponse` for `agent.id` and `dmId`. The stage URL must be `/agent/<that id>/welcome`.
  - After `stage-exit` it expects `${BASE_URL}/chat` and no removed toast. Then it opens `/agent/<id>/c/<dmId>` and
    checks "First chat" and the removed toast there.
  - "one tap sends one create" is unchanged.
  - The "with an agent" case lost its skip; `freshPersonalAgent` already ends the interview.
  - Header comment and test title now say Exit goes to Team chat.
- **Skill specs (Task 2).** skill-card, skill-editor (`freshWorld` → `freshPersonalAgent`), skill-delivery
  (`freshPersonalBot`) and skill-review (`freshPersonalAgent`) each lost the import and the one skip call. Comments
  that said "interview skipped (D-38)" now say the shared helper ends it (D-16). No assertion was touched.
- **skills.ts / skills.test.ts.** The `skipInterview` export and its unit case are deleted. The file's other three
  cases stay.

## Verification

- `grep -rn skipInterview e2e`: empty. `grep -c 'skipInterview\|action: "skip"' e2e/tests/proactive-onboarding.spec.ts`: 0.
- `pnpm exec vitest run --maxWorkers=3 e2e/support/skills.test.ts`: **4 passed**.
- `pnpm typecheck:e2e`: 0 errors. `biome check` on the 7 files: clean.
- E2E run 1 (5 specs, desktop + mobile): Playwright segfaulted at start (exit 139, no test ran). Retried once.
- E2E run 2 (5 specs, desktop + mobile, 55 tests): **45 passed, 2 failed, 8 did not run, 0 skipped**.

  | Spec | Desktop | Mobile |
  | --- | --- | --- |
  | setup | 1 passed | |
  | proactive-onboarding | 7 passed | 7 passed |
  | skill-card | 6 passed | 6 passed |
  | skill-editor | 6 passed | 6 passed |
  | skill-review | 3 passed | 3 passed |
  | skill-delivery | (a) failed, 4 did not run | (a) failed, 4 did not run |

  - skill-delivery (a) fails before this plan's line: `ensureSkill(sam, "brand")` publishes a company skill named
    `brand-voice` and gets `409 skill_name_taken` (see Deferred Issues). The suite is serial, so (b)–(f) did not run.
- Diagnostic run 3: a temporary, never-committed copy of skill-delivery with the brand skill renamed `canary-brand`,
  deleted right after. Result: **10 passed, 1 failed**.
  - Desktop (a)–(f) all passed, including (c, d) in Nova's chat, the agent that lost its skip.
  - Mobile (a)–(e) passed. Mobile (f), the Work Zone session's `session-skills-chip`, was not found within 15 s. It
    involves no personal agent or interview. The harness had already cleaned its output, so it was not diagnosed and
    not rerun.

## Deviations from Plan

- **Runs batched.** The coordinator asks for as few browser runs as possible, so Task 1's tracer run and Task 2's run
  were combined into one five-spec batch. The hero spec passed in both projects in that batch.

## Deferred Issues

- **API: publishing a company skill with a built-in catalog skill's name is refused.**
  - `apps/api/src/modules/skills/review.ts` `nameTaken` (line 722) does not filter on `catalog_key is null`.
  - Because of that, the built-in `brand-voice` (apps/api/src/modules/skills/catalog/skills/brand-voice, 07.45-10)
    blocks any company `brand-voice` publish.
  - This contradicts `skills_scoped_name_uq` (`where scope <> 'personal' and catalog_key is null`: "a company's own
    skill and the built-in one of the same name coexist") and ADR-0131 § 6.
  - It breaks skill-delivery (a) and with it the whole serial suite.
  - The fix belongs to the skills/catalog owner (add `and catalog_key is null`, plus an integration case). It is a
    publish gate in apps/api, outside this plan's files, so it was not changed here.
- **skill-delivery (f) on mobile:** `session-skills-chip` was missing on `/work-zone/<id>` at 390 in the diagnostic
  run. Not reproduced or diagnosed. It belongs to the Work Zone session view's owner.

## Not run

- `pnpm verify`, `pnpm guard`, CI, push or PR (coordinator rules).
- skill-delivery (b)–(f) in the real spec, blocked by the API issue above. They were covered only by the diagnostic
  copy.

## Proposed text for the coordinator

- **docs/STATUS.md, phase 35 row:** "35-26: no e2e fixture skips the interview through the owner route
  (`skipInterview` removed); the hero spec follows Exit to Team chat. Open: skill review's `nameTaken` refuses a
  company skill named like a built-in catalog skill (`brand-voice`), which breaks skill-delivery."

## Threat surface

No new surface. Test code only: no `endInterview` call was added, and no flag, route or permission changed.

## Self-Check: PASSED

- FOUND: e2e/support/skills.ts (no `skipInterview`), e2e/tests/proactive-onboarding.spec.ts
- FOUND commits: a10018b3a, c54f39d10
