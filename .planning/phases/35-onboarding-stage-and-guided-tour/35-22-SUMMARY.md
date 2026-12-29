---
phase: 35-onboarding-stage-and-guided-tour
plan: "22"
subsystem: e2e
status: paused
tags: [e2e, onboarding, fixtures, D-16, D-17]
requires:
  - "35-16: e2e/support/interview-seed.ts endInterview; the creation helpers end the interview by default"
provides:
  - "chat-ergonomics.ts without the exported skipInterview; botChat and 0733-quick-chat check endInterview"
  - "search, mini-apps, files-activity: endInterview check instead of the owner-route skip"
  - "local-folders, messaging-profiles, work-zone-proposals: endInterview right after the direct personal create (D-17)"
affects: [35-27]
tech-stack:
  added: []
  patterns:
    - "Where the owner-route skip had an assertion, it became `expect(await endInterview(id)).toBe(\"skipped\")`, so no check is lost: endInterview is idempotent on an already ended row and still proves the agent is outside the interview"
key-files:
  created: []
  modified:
    - e2e/support/chat-ergonomics.ts
    - e2e/tests/0733-quick-chat.spec.ts
    - e2e/support/search.ts
    - e2e/support/mini-apps.ts
    - e2e/support/files-activity.ts
    - e2e/support/local-folders.ts
    - e2e/support/messaging-profiles.ts
    - e2e/tests/work-zone-proposals.spec.ts
decisions:
  - "Every replaced skip keeps an assertion: endInterview's return must read `skipped` (same strength as the old `ok()` / `status === \"skipped\"` checks)"
  - "The three direct creators assert the same, so a create that stopped starting an interview (endInterview returns null) fails loudly instead of passing"
metrics:
  duration: "~75 min (paused by the coordinator mid-run)"
  completed: "2026-12-29"
actuals:
  tokens: 2500
  tasks: 2
  commits: 3
---

# Phase 35 Plan 22: Specs and fixtures without the owner skip Summary (PAUSED)

The eight files no longer skip the interview through the owner route. Agents from the shared creation helpers
(`freshNamedAgent`, `addAgent`, `freshPersonalBot`) keep their default end, and each old skip is now an
`endInterview` check that must read `skipped`. The three direct `POST /agents/personal` creators (local-folders,
messaging-profiles, work-zone-proposals) end the new agent's interview right after the create. **The browser
verification is incomplete.** The coordinator paused the thread for memory and disk pressure about 26 minutes into the
first batch. That covered desktop only, and the mobile half did not run.

## What changed

- `chat-ergonomics.ts`: the exported `skipInterview` is gone, as is its unused `APIRequestContext` import. `botChat`
  now checks `endInterview(nova.id)`.
- `0733-quick-chat.spec.ts`: Atlas (`addAgent`) is checked with `endInterview` instead of the skip export.
- `search.ts`, `mini-apps.ts`, `files-activity.ts`: the owner-route `POST /agents/:id/onboarding {skip}` became an
  `endInterview` check. Assertion messages are kept where they existed. The mini-apps `status === "skipped"` check
  stays as the helper's return value.
- `local-folders.ts`, `messaging-profiles.ts` (`personalBot`), `work-zone-proposals.spec.ts` (`freshSamBot`):
  `expect(await endInterview(id)).toBe("skipped")` right after the direct create. `beginOnboarding` runs
  unconditionally inside the personal create transaction (`apps/api/src/modules/agent/personal.ts:154`), so the row
  always exists at that point.
- Acceptance greps: `skipInterview|action: "skip"` prints 0 in all eight files. `endInterview` appears at least twice
  in each file (import + call).

## Verification

- `pnpm typecheck:e2e`: 0 errors.
- `npx biome check` on the 8 files: 0 errors. The 50 infos (`useTemplate`) were already there, in lines this plan did
  not touch.
- `pnpm exec vitest run --project unit e2e/support/local-folders.test.ts e2e/support/folder-evidence.test.ts`:
  3/3 passed.
- **Batch A, interrupted on purpose** (coordinator pause): 36 specs on an isolated stack with explicit ports
  6689-6693. Ports 4290/3290 were taken by another worktree's `ocwpsw7` run. Desktop only: **40 passed, 25 failed,
  1 skipped, 1 interrupted; 93 did not run** (all of mobile and the rest of delg).
  - Passed, desktop:
    - Plan specs: 0733-ask-about-this 2/2, 0733-bot-steer 2/2, 0733-quick-chat 1/1, work-zone-proposals 9/9.
    - Other importers: bot-activity-tools 2/2, connector-accounts 1/1, connector-audience 1/1, connector-sheet 1/1,
      file-history 2/2, files-media-json 3/3, files-table 1/1, internal-search 5/5, memory-growth-meter 1/1,
      sandbox-snapshots 2/2, search-settings 4/4, web-research 2/2, work-scratch 1/1.
  - **No failure is at a line this plan changed.** Every new `endInterview` check that ran passed. Each failure comes
    later in the test:
    - 0733-bot-model:214, the model chip does not contain `Opus`.
    - 0733-bot-queue:33, `bot-queue-line` is not found.
    - 0733-bot-queue:102, the `openAs` landing does not redirect `/chat` to #general within 15 s.
    - agent-project-card, 4.0 min timeout.
    - deep-research, `expectTouchTargets` below 1024 in `search.ts` `searchScreen`: controls under 44 × 44.
    - files-cards:68, the connector row is not visible.
    - mini-app-data, -inspection, -releases, -revocation, -sharing (14 tests): every one gets
      `POST /api/v1/mini-apps` 503 `mini_app_setup` after `createAgent` passed, because the stack has no mini-app
      profile (the 07.37 profile matrix).
    - delg-export:251, timeout on "Preparing your copy".
    - delg-learning:72, expected `approval_used`.
    - delg-mandate, interrupted by the stop.
  - The API log showed pg-boss `timeout exceeded when trying to connect` bursts throughout the run, so the machine
    was under load.

## Left to do (on resume)

1. Rerun batch A on desktop and mobile once `df -h /` shows > 20 GB free, under the e2e lock. Rerun the failures on
   their own to separate load flakes from real regressions. To show the failures do not come from this plan, also run
   the old helper (`git show 358d0260c~2:<file>`) in a temporary copy of the spec, never committed.
2. Run the mini-app specs on their 07.37 profile (`mini-app-evidence.ts run`). The plain stack answers 503
   `mini_app_setup`. Run delg-public on the 68xx project (`OCW_PUBLIC_FILE_ORIGIN=http://files-public.localhost:6890`).
3. chmu-quote, plus chmu-agent and chmu-agent-entries (they reach `botChat` and `workspace` through chmu-agent-*),
   on the 69xx ports: `OCW_E2E_WEB_PORT=6989 OCW_E2E_API_PORT=6990 OCW_E2E_FAKE_PORT=6991 OCW_E2E_STORAGE_PORT=6992`.
4. messaging-inbox, messaging-public and personal-whatsapp on an `ocw-msg-<block>` messaging stack
   (`OCW_E2E_MESSAGING=1`, docs/MESSAGING.md "Synthetic rehearsal", as 34-21 did). Plain runs throw or skip them.
5. local-folders.spec needs the 07.36 vfkit service fixture and a packaged desktop. It is probably not runnable here.
   Its unit tests pass. Record it as deferred unless the coordinator provides the fixture.

## Deviations from Plan

- **[Rule 3 - Blocking] Port block 66xx.** Slot-1 ports 4290/3290 were held by another worktree's dedicated run
  (`ocwpsw7`). The batch used explicit ports 6689-6693 with the default env instead of waiting.
- **Batching.** Per the coordinator's lock rule, both tasks' specs were batched into one run after both commits.
  The tracer's own specs were not run alone first.
- **Verification incomplete** (coordinator pause). See "Left to do".

## Not run

- `pnpm verify` and `pnpm guard` (coordinator rules).
- Mobile project, chmu 69xx, messaging, mini-app profile, delg-public 68xx and local-folders service fixture.
- No CI, push or PR.

## Proposed text for the coordinator

None. Only e2e fixtures changed.

## Threat surface

No new surface. All writes go through plan 16's `endInterview` and `asSuperuser`, which refuses every database except
`ocw_e2e` and the CI loopback `ocw`.

## Self-Check: PASSED

- FOUND commits: 190947e03 (Task 1), 358d0260c (Task 2)
- All 8 modified files are present and committed. No uncommitted changes in this plan's files.
