---
phase: 35-onboarding-stage-and-guided-tour
plan: "16"
subsystem: e2e
status: complete
tags: [e2e, onboarding, fixtures, D-16, D-17]
requires:
  - "07.26: app.agent_onboarding, runOnboardingSweep / app.expire_onboarding, the onboarding.sweep job"
  - "e2e/support/superuser.ts: asSuperuser (ocw_e2e / CI loopback guard)"
provides:
  - "e2e/support/interview-seed.ts: endInterview(agentId, status?) and expireInterview(api, agentId, opts?)"
  - "freshPersonalBot / freshPersonalAgent / freshNamedAgent / addAgent return a normal agent by default; { interview: \"running\" } keeps the interview"
affects: [35-17, 35-19, 35-20, 35-21, 35-22, 35-23, 35-24, 35-25, 35-26, 35-27]
tech-stack:
  added: []
  patterns:
    - "Test-only interview end through the guarded e2e superuser; the product's own idle sweep when the page must see the end"
key-files:
  created:
    - e2e/support/interview-seed.ts
    - e2e/support/interview-seed.test.ts
    - e2e/tests/interview-seed.spec.ts
  modified:
    - e2e/support/bot-tools.ts
    - e2e/support/agent-section.ts
    - e2e/support/onboarding.ts
    - e2e/tests/background-routines.spec.ts
decisions:
  - "endInterview writes no audit and publishes no event, so it is meant for setup before a page shows the agent; expireInterview is used whenever an open page must see the end"
  - "expireInterview keeps last_turn_at null when the interview never had a turn (coalesce(last_turn_at, started_at) still ages it), so no turn count changes"
  - "expireInterview polls with its own loop instead of Playwright's expect.poll, so the unit test runs it under vitest"
  - "All five commits are test(e2e): the plan changes only test code, so there is no feat commit for the GREEN steps"
metrics:
  duration: "~95 min"
  completed: "2026-12-28"
actuals:
  tokens: 9500
  tasks: 3
  commits: 5
---

# Phase 35 Plan 16: Shared e2e interview seed helper Summary

The owner can no longer skip the interview (D-16), so tests now get a normal agent another way:
`endInterview` seeds the onboarding row in the protected ephemeral database, and `expireInterview` runs the
product's own idle sweep. The creation helpers now return a normal agent unless a test asks for the interview.

## What was built

- **`endInterview(agentId, status = "skipped")`** runs one parameterised `update app.agent_onboarding set status = $2,
  updated_at = now()[, completed_at = now()] where agent_id = $1 and status = 'running'` through `asSuperuser`,
  then reads the status back. A `running` row becomes `skipped` or `done`. An ended row keeps its status. No row
  returns `null`. Any status other than `skipped` or `done` is refused before a query runs.
- **`expireInterview(api, agentId)`** moves `started_at` (and `last_turn_at`, when the interview had a turn) back
  `ONBOARDING_LIMITS.idleDays + 1` days. If there is no running row, it throws. It reads the `onboarding.sweep`
  queue table from `pgboss.queue` and refuses any name that does not match `^[a-z_][a-z0-9_]*$`. It inserts one job
  with an empty payload, the same way `enqueueTimeTick` does, then polls the owner's
  `GET /agents/<id>/onboarding` for up to 20 s until it reads `skipped`. The API's own `runOnboardingSweep` writes
  the audit, the notice and `onboarding.updated`; the helper writes none of them.
- **Creation helpers:**
  - `freshPersonalBot(user, userId, { interview?: "running" })` ends the interview right after the create unless
    the option is set.
  - `freshPersonalAgent` and `freshNamedAgent` pass the option through.
  - `addAgent` creates the agent directly and ends the interview the same way.
  - `freshInterviewAgent` asks for `{ interview: "running" }`.
- **background-routines:** Mara is created with `{ interview: "running" }`, and the strip's `interview-skip` click
  became `await expireInterview(sam, bot.id)`. The diff is 3 insertions and 2 deletions: the import, the create
  option and the end of the interview. No `expect` was removed. The strip still disappears, `/profile` still
  restarts the interview and Save still finishes it.
- **Tracer spec (`interview-seed.spec.ts`), two cases, desktop and mobile:**
  - An interview ended with `endInterview`: the owner's GET reads `skipped`, a second `endInterview(.., "done")`
    leaves it `skipped`, the next DM reply has `[memory:` but no `[onboarding:`, and there is no `interview-strip`.
  - An interview ended with `expireInterview`: the open DM loses its strip without a reload, and the owner has
    exactly one `onboarding.paused` notice linked to that DM, telling them to type `/profile`.
  - The sweep's audit (`onboarding.skipped`, reason `idle`) is not asserted again here. It is already pinned by
    `apps/api/src/modules/agent/onboarding.int.test.ts`, in "the onboarding.sweep (app.expire_onboarding) turns
    rows idle 14 days into skipped and sends one onboarding.paused notice".

## Verification

- `pnpm exec vitest run e2e/support/interview-seed.test.ts`: **11 passed** (endInterview 5, expireInterview 4,
  freshPersonalBot 2). Each task's cases were seen failing before the code that makes them pass.
- `pnpm typecheck:e2e`: 0 errors. One earlier run showed an error in `onboarding-stage.spec.ts`, another plan's file
  that was being edited at the time. The rerun was clean.
- `biome check` on the 7 files: clean.
- Task 1 tracer: `bash scripts/e2e-isolated.sh e2e/tests/interview-seed.spec.ts --project=desktop --project=mobile`
  gave **3 passed** (setup + 1 desktop + 1 mobile).
- Task 2 + 3: one combined run of the plan's 10 specs on desktop and mobile gave **112 passed, 3 failed, 2 skipped,
  4 did not run** (22.6 min). Per spec, desktop / mobile:
  - interview-seed 2/2, background-routines 1/1, onboarding 9/9, proactive-onboarding 7/7, guided-tour 2/2,
    scheduled 12/12, approval-consent 3/3.
  - agent-section 10 / 9 passed + 1 skipped. The skip is the existing desktop-only `test.skip` at line 157 (the
    1440 tracer).
  - files 10 + 1 failed / 10 passed + 1 skipped. The skip is the existing desktop-only keyboard-tree case at line
    714.
  - bot-connector-account: the first test failed on both projects (5 min timeout), so its two serial follow-ups did
    not run (the 4 "did not run").
- The first two failures happen again on a rerun, and neither comes from this plan (see Deferred Issues).

## Deviations from Plan

None in behaviour. Two small additions:
- **Option on `expireInterview`.** It takes an optional `opts { timeoutMs, intervalMs }`; the default is 20 s. The
  unit test uses it to run the poll without waiting.
- **Commit order.** Task 1's unit test and Task 2's red cases were written into one file before either was committed.
  Each task was committed with its own content: the file was swapped to the task's state, committed with a pathspec
  and then restored. Nothing was stashed.

## Deferred Issues

Neither failure comes from this plan. Both were reproduced on a rerun.
- **`files.spec.ts:977` "loading and error screens", desktop only:** the `files-tree-row[data-root="memory"]
  [data-kind="status"]` skeleton is not found (line 1005); mobile passes. To rule out the new default, I ran a
  temporary copy of the spec with `freshNamedAgent(.., { interview: "running" })`, which is the old behaviour. It
  fails the same way, and the copy was deleted. The cause is outside this plan, probably the web shell changing in
  parallel plans. It is for the owner of files.spec / the Files screen.
- **`bot-connector-account.spec.ts:341` "Sam's G3 sheet", desktop and mobile:** the test times out after 5 min. It
  creates Nova with `freshInterviewAgent`. That still keeps the interview running, through the same code path as
  before (`freshPersonalBot` without the end), and then skips through the owner route. No helper this plan changed
  behaves differently on that path. Its own owner should look into it. Its owner-route skip also has to move to
  `endInterview` (plan 17 / 20-26) before plan 27 lands.
- **For the plans that switch the remaining fixtures (17, 20-26):** these callers still skip through the owner
  route right after a create: agent-section, agent-dock, agent-row-menu, agent-chat-header, file-actions,
  bot-capabilities, connector-proposals, connector-find, assistant-import, proactive-onboarding, guided-tour and
  `skills.ts` `skipInterview` (skill-card, skill-editor, skill-delivery, skill-review), plus `chat-ergonomics.ts`
  `skipInterview` (0733-quick-chat). After this plan most of those skips do nothing: the default already ended the
  interview, and the route still answers 200. They can simply be deleted. bot-connector-account and the 07.26 specs
  that use `freshInterviewAgent` need `endInterview` (or `expireInterview` when a page watches).

## Not run

- `pnpm verify` and `pnpm guard` (coordinator rule: focused checks only).
- No CI, push or PR.

## Proposed text for the coordinator

None. This plan changes only e2e fixtures and needs no update to STATE, ROADMAP, AGENTS.md or STATUS.

## Threat surface

No new surface. The helper is in `e2e/support`, writes only through `asSuperuser`, which refuses every database but
`ocw_e2e` and the CI loopback `ocw`, and uses parameterised SQL plus the checked queue table name. No flag, route or
API change was made, and no file of this plan uses the owner-route skip.

## Self-Check: PASSED

- FOUND: e2e/support/interview-seed.ts, e2e/support/interview-seed.test.ts, e2e/tests/interview-seed.spec.ts
- FOUND commits: 45bc089bd, 9c7153ddf, 7aed1c09d, 855726a16, 909fdfbe9
