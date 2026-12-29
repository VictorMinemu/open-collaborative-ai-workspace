---
phase: 35-onboarding-stage-and-guided-tour
plan: "27"
subsystem: api-onboarding
status: complete
tags: [onboarding, D-16, D-18, D-19, D-20, audit, tracer, tdd]
requires:
  - "35-17: endInterviewForTest(su, agentId, status?)"
  - "35-16/35-20: freshPersonalBot / freshPersonalAgent / freshNamedAgent end the interview through endInterview"
  - "35-19: the web gate's D-20 signal (a live root PROFILE.md in the owner's personal scope with the agent)"
provides:
  - "ONBOARDING_INTERVIEW_REQUIRED (\"interview_required\") in @ocw/contracts"
  - "onboardingAction answers { state } | { refused }; the route throws conflict(..., interview_required) after the commit"
  - "audit onboarding.skip_refused { agentId, status }, result denied"
  - "the onboarding skill's neutral long-answers line, pinned by a loader guard"
affects:
  - "35-15 (combined-tree proof): no owner skip is left in e2e/ or apps/desktop/e2e (only Mia's non-owner 404 in onboarding.spec.ts)"
  - "ADR-0144 (plan 12): the server rule uses the same first-interview signal as the web gate"
tech-stack:
  added: []
  patterns: ["a refusal returned from withTenant and thrown after it, so its denied audit commits (units.ts precedent)"]
key-files:
  created: []
  modified:
    - packages/contracts/src/onboarding.ts
    - packages/contracts/src/onboarding.test.ts
    - apps/api/src/modules/agent/onboarding.ts
    - apps/api/src/modules/agent/onboarding-routes.ts
    - apps/api/src/modules/agent/onboarding-routes.int.test.ts
    - apps/api/src/modules/skills/system/onboarding/SKILL.md
    - apps/api/src/modules/skills/loader.test.ts
    - e2e/tests/agent-chats-recover.spec.ts
    - e2e/tests/sidebar-state.spec.ts
    - e2e/tests/watches.spec.ts
    - e2e/tests/agent-settings.spec.ts
    - apps/desktop/e2e/chmu-agent.ts
decisions:
  - "The refusal applies only before any confirmed PROFILE.md exists (coordinator, D-20): the server reads the live root PROFILE.md (any casing, not deleted) of the owner's personal scope with the agent, the same file the web gate reads. A re-run after a confirmed profile can still be ended by the owner (reason skipped, as before)."
  - "Refused in every first-interview state: running, done without a profile, skipped by the system or the decline, and no row. The row is never touched and no event is published; the agent itself is never blocked."
  - "The owner-skip member `skipped` stays in OnboardingSkipReason: it is now the re-run's skip only."
  - "agent-settings.spec.ts:39 is the admin's OWN personal agent (freshPersonalBot(ADMIN, admin's id)), so the owner rule applies (409 with no profile); the helper already ends the interview, so the call is deleted. An admin on someone else's agent or a team bot keeps the 404."
metrics:
  duration: "~5 h wall clock on a loaded machine (lock waits included)"
  completed: 2026-12-29
actuals:
  tokens: 9500
  tasks: 3
  commits: 5
---

# Phase 35 Plan 27: the server refuses the owner's skip of the first interview Summary

The owner's `POST /agents/:id/onboarding { action: "skip" }` now answers 409 `interview_required` while no confirmed
`PROFILE.md` exists. The row stays as it was, no `onboarding.updated` is published and one committed
`onboarding.skip_refused` audit is written (actor the owner, `denied`, `{ agentId, status }`). A `/perfil` re-run after a
confirmed profile can still be ended. Non-owners keep the one 404. The onboarding skill now welcomes long, spoken-style
answers without saying how they are produced.

## What was built

- **Contract.** `ONBOARDING_INTERVIEW_REQUIRED = "interview_required"`. `skip` stays in the action enum, so an older client
  gets the closed 409 instead of a 400. The doc comment explains `start`, `decline` and the kept `skip`.
- **Module (`onboarding.ts`).** `onboardingAction` returns `{ state } | { refused }`. Its `skip` case takes the interview
  lock and reads the row as before. When there is no confirmed profile (`hasConfirmedProfile`), it records
  `onboarding.skip_refused` (`auditSkipRefused`) and returns the refusal. Otherwise the old re-run behaviour applies. The
  turn-limit stop, the idle sweep, `start`, `decline`, `/perfil` and the locale handling from 8ba056ac7 are unchanged.
- **Route.** The `withTenant` result is kept in a local. `conflict("The interview cannot be skipped; it ends when the
  profile is saved", ONBOARDING_INTERVIEW_REQUIRED)` is thrown only after the transaction commits. `ownPersonalAgent`
  still answers the 404 before any action is read.
- **Skill.** One bullet in `## How to ask`: "Long, spoken-style answers are welcome. Take what matters from a long, loose
  answer, recap it in one line and do not ask for a shorter one." `version: 2`, the per-question skip line and the
  16,384-byte caps are unchanged (SKILL.md is 11,835 bytes).
- **E2E owner skips.** These calls would now get 409, so they were removed:
  - `agent-chats-recover.spec.ts:35`, `sidebar-state.spec.ts:364`, `watches.spec.ts:44` and `agent-settings.spec.ts:39`
    were deleted. Their agents come from `samWithFreshAgent`, `freshPersonalAgent`, `freshNamedAgent` or
    `freshPersonalBot`, which already end the interview.
  - `apps/desktop/e2e/chmu-agent.ts:65`, found by the second grep, now calls `endInterview(agent.id)`.
  - `onboarding.spec.ts:785` (Mia, a non-owner, 404) is unchanged.

## Integration proof (onboarding-routes.int.test.ts)

- Running first interview: 409 and the row is unchanged. There is no `onboarding.skipped` audit, one refusal with status
  `running`, and the next turn still carries the interview.
- Declined offer (D-18): the decline still works (200, reason `declined`). A later skip answers 409, `onboarding.skipped`
  stays at 1 and there is one refusal with status `skipped`.
- Row-less agent from before phase 33: 409, no row is created and the offer still stands. Then "Not now" (decline)
  works: 200 `skipped`, reason `declined`.
- Done without a profile: 409, one refusal with status `done`.
- Re-run after a confirmed profile (D-20): the skip answers 200 `skipped` with reason `skipped`, publishes one event and
  writes no refusal.
- Start after the interview ended (`endInterviewForTest`) restarts it: `runs + 1` and a new start job.
- Mia, Sam (admin) and Leo: the skip is still the 404 and writes no refused audit. The earlier 404 loops are unchanged.
- **Refusing the skip never blocks the agent.** Three agents were tested: system-ended (skipped, no profile), done with a
  profile, and row-less. For each, the owner's skip answers as the rule says and the row stays unchanged. The DM turn
  carries no interview; the done agent carries only the after-save note. A new agent chat can be created, renamed
  (`titleSource: user`), archived, listed under `?archived=true` and restored. These are the point-15 chat titles and
  archive.

## TDD and commits

- `17aa74c2e` test(api): failing cases (RED: the contract test failed, and 6 of the 15 integration tests failed on
  200-vs-409).
- `9717ed890` feat(api): the refusal, its constant, its audit and the route (GREEN).
- `63af81dc6` test(api): failing loader case for D-19 (RED: 1 failed).
- `2d25c9b06` feat(api): the skill line (GREEN).
- `c17e39938` test(e2e): the owner skip calls switched.

## Verification

- `packages/contracts/src/onboarding.test.ts`: 11/11 passed.
- Integration batch through the lock (`--maxWorkers=3`): 5 files, 45/45 passed.
  - `onboarding-routes.int.test.ts`: 15.
  - `onboarding.int.test.ts`: 10. These cover the turn limit, the idle sweep and the `/perfil` restart.
  - `onboarding-whatsapp.int.test.ts`: 4.
  - Point-15 regressions: `turn-lost.int.test.ts` 5 (lost-turn Try again) and `agent-chat-titles.int.test.ts` 11.
- `skills/loader.test.ts`: 38/38 passed, including the new D-19 case and both size caps. All seven skills unit files:
  128/128 passed.
- Typecheck is clean for `@ocw/contracts`, `@ocw/api`, `@ocw/desktop` and `typecheck:e2e`. Biome is clean on every
  touched file. The only finding is a pre-existing `useTemplate` info at `chmu-agent.ts:41`, which I left alone.
- E2E through the lock (`scripts/e2e-isolated.sh agent-chats-recover sidebar-state watches agent-settings`): 23/23
  passed, desktop and mobile, with no skips. `agent-settings` ran with the cell token.
- Acceptance greps:
  - `onboarding.skip_refused` appears in onboarding.ts.
  - `ONBOARDING_INTERVIEW_REQUIRED` appears in the route.
  - `interview_required` appears 4 times in the int file and `endInterviewForTest` 6 times.
  - `spoken-style answers are welcome` and `Every question can be skipped` each appear once in SKILL.md.

## Not run

- `pnpm verify` and `pnpm guard` (coordinator rule: guard runs once at the end of the phase). No CI or push.
- The packaged desktop smoke (`apps/desktop` `test:smoke`, which calls `chmu-agent.ts`). It needs a packaged Electron
  build on `e2e-isolated.sh --cmd`. The change type-checks, and `endInterview` reads the `MIGRATE_SUPERUSER_URL` that
  script exports.

## Deviations from Plan

1. **[Coordinator, D-20] Only the first interview refuses.** The plan said "whatever the interview's state". The
   coordinator limited the refusal to the time before any confirmed `PROFILE.md`. As a result:
   - `reason: "skipped"` stays for the re-run's skip, so the plan's grep "prints nothing" does not hold, by design.
   - `OnboardingSkipReason` keeps `skipped`.
   - A re-run case and a done-with-profile case prove the other side.
2. **[Coordinator] Agents never blocked.** A new describe block proves that system-ended, done and row-less agents keep
   their turns and chats (create, rename, archive, restore). The point-15 integration files ran as regressions.
3. **[Coordinator] E2E owner skips.** Four specs plus the desktop smoke helper were changed. They are outside the
   plan's file list but on the coordinator's list or found by its re-grep.
4. **[Process] One RED commit for tasks 1 and 2.** Both tasks write the same integration file. I wrote their cases
   together and ran the stack once RED and once GREEN, to save testcontainer runs on the loaded machine. Every refusal
   case failed RED on 200-vs-409.
5. **[Rule 2] Loader guard over whatsapp-step.md too.** The step is spliced into the same skill text, so the
   no-input-method guard covers both files.

## Known Stubs

None.

## Threat Flags

None. The refusal adds no surface. The audit carries ids and the closed status only.

## Proposed text for the coordinator

- **AGENTS.md, Agent section row:** append "the owner's skip of the first interview (no confirmed `PROFILE.md`) is
  refused with 409 `interview_required` and audited `onboarding.skip_refused`; a re-run can still be ended (ADR-0144)".
- **docs/STATUS.md, phase 35:** "35-27 done: the server refuses the owner's first-interview skip (409
  `interview_required`, audited, D-16/D-20); the agent, its decline offer and its chats stay usable; the skill welcomes
  long, spoken-style answers (D-19)."

## Self-Check: PASSED

- FOUND: all 12 modified files.
- FOUND: commits 17aa74c2e, 9717ed890, 63af81dc6, 2d25c9b06, c17e39938.
