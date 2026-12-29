---
phase: 35-onboarding-stage-and-guided-tour
plan: "23"
subsystem: e2e
status: complete
tags: [e2e, onboarding, fixtures, D-16, D-17, agent-section]
requires:
  - "35-16: endInterview / expireInterview and creation helpers that return a normal agent"
  - "35-18: Exit goes to Team chat (/chat), no skip on the stage"
  - "35-19: the interview gate keeps the stage and the interview conversation open"
provides:
  - "agent-section, personal-bots, agent-chat-header, agent-dock and agent-row-menu specs with no owner-route skip"
  - "bots-real-cell proof reading the DM id from the create response and ending the interview with endInterview"
affects: [35-27]
tech-stack:
  added: []
  patterns:
    - "After Exit, a spec opens the interview conversation by its own URL (conversationId from the owner's onboarding read)"
key-files:
  created: []
  modified:
    - e2e/tests/agent-section.spec.ts
    - e2e/tests/personal-bots.spec.ts
    - e2e/tests/agent-chat-header.spec.ts
    - e2e/tests/agent-dock.spec.ts
    - e2e/tests/agent-row-menu.spec.ts
    - e2e/proof/bots-real-cell.proof.ts
decisions:
  - "personal-bots waits for the ended toast at the same time as expireInterview runs, because the toast is short-lived and the helper polls for up to 20 s"
  - "agent-dock reads the DM's ADR-0113 title from the API once it is no longer pending, instead of hard-coding the heuristic text"
  - "The real-cell proof ends the interview after Exit, then opens the first chat by URL (the stage is no longer open, so endInterview needs no realtime event)"
metrics:
  duration: "~55 min (about 20 of them waiting for the shared e2e lock)"
  completed: "2026-12-29"
actuals:
  tokens: 4200
  tasks: 2
  commits: 3
---

# Phase 35 Plan 23: Agent section specs on D-16 and D-17 Summary

The five Agent section specs and the real-cell proof no longer use the owner's skip. Their agents come from the shared
creation helpers, which already end the interview. Where a spec leaves the stage by Exit, it now expects Team chat
(`/chat`) and opens the interview conversation by its own URL to keep the checks it made before.

## What changed

- **agent-section.spec**
  - The local `skipInterview` helper and its 9 calls are removed. Nova, Atlas and the tracer's agent come from
    `freshNamedAgent`, `addAgent` and `freshPersonalAgent`.
  - In the typed hero, after `stage-exit` the URL is now exactly `${BASE_URL}/chat`. The spec then polls the owner's
    `GET /agents/<id>/onboarding` (parsed with `OnboardingState`) until it reads `running`, which proves Exit keeps
    the interview running. It opens `/agent/<id>/c/<conversationId>` and keeps the "First chat" title check.
  - The cap case is unchanged.
- **personal-bots.spec**
  - The owner's skip is replaced by `expireInterview(samApi, botId)` while the stage is visible.
  - The spec still expects the stage to replace to `/agent/<botId>/c/<dmId>`. It now also expects the ended toast
    ("The interview has ended. Type /profile any time to start it again."), awaited in parallel with the sweep.
  - Every later assertion is unchanged, including exactly one `agent.mention.v1` delivered on the DM.
- **agent-chat-header, agent-row-menu, agent-dock**
  - The skip helper and its call are removed. `freshPersonalAgent` ends the interview.
  - agent-chat-header also loses the `apiAs(SAM)` context that existed only for the skip.
- **agent-dock.spec, two stale expectations (Rule 3: they blocked this plan's 0-failed acceptance)**
  - The window title is plain text since `83b35b611` (35-19's deferred item). Both window-title checks are now
    anchored at both ends, `^First chat — <name>$`, and the agent's name is escaped. This is stricter than before.
  - In the 1440 review case, the owner's first DM message ("Draft the launch notes") names the DM (ADR-0113). The
    spec now polls `chatsOf` until the DM's `titleSource` is no longer `pending`, and asserts the title is neither
    "First chat" nor empty. It then expects that title in the collapsed dock's name
    (`Show pinned chat: <title> (new messages)`) and in the window title (`^<title> — <name>$`). Before, both
    expected "First chat", which the product stopped showing on 2026-12-21.
- **bots-real-cell.proof**
  - The DM id now comes from the parsed `POST /agents/personal` response (`CreatePersonalBotResponse`), not from the
    chat URL after Exit.
  - The welcome URL is checked exactly. Exit now leads to `/chat`.
  - `endInterview(createdId)` replaces the owner's skip and must answer `skipped`. The proof then opens
    `/agent/<id>/c/<dmId>` and checks the header.
  - It type-checks. It needs a real cell, so it did not run here.

## Verification

- `grep -c 'action: "skip"\|skipInterview'` on all six files: 0, 0, 0, 0, 0, 0.
- `pnpm typecheck:e2e`: 0 errors, both before and after the dock fix. `npx biome check --write` on the 6 files: clean.
- Run 1, both projects:
  `e2e-lock.sh bash scripts/e2e-isolated.sh <5 specs> --project=desktop --project=mobile` gave 29 passed (setup
  included), 2 failed, 8 skipped and 2 not run, in 3.6 min.
  - Both failures were on desktop:
    - agent-dock:335 hit the stale "First chat" name described above.
    - agent-row-menu:86 failed at line 231: ⌘/Ctrl+Z after archiving a row that is not open did not bring it back.
  - The 2 not-run cases were the serial follow-ups of those two files.
- Run 2, after the dock fix: agent-dock and agent-row-menu on desktop gave **6 passed, 2 skipped, 0 failed**. The
  row-menu case passed unchanged, so its run-1 failure was a one-off timing failure, not something this plan caused.
- Final result per spec (desktop / mobile):

  | Spec | Desktop | Mobile |
  | --- | --- | --- |
  | agent-section | 10 passed | 9 passed, 1 skipped |
  | personal-bots | 1 passed | 1 passed |
  | agent-chat-header | 1 passed, 1 skipped | 1 passed, 1 skipped |
  | agent-dock | 4 passed, 1 skipped (run 2) | 2 passed, 3 skipped |
  | agent-row-menu | 1 passed, 1 skipped (run 2) | 1 passed, 1 skipped |

  - agent-section's mobile skip is the existing desktop-only tracer, at line 152 (`test.skip(info.project.name !==
    "desktop", "the 1440 tracer; …")`).
  - Every other skip is an existing per-viewport `test.skip`: each of these specs runs its 1440 cases on desktop and
    its 390 cases on mobile.
- Both isolated stacks stopped on exit: nothing was listening on 4290, 4291 or 3290 afterwards. Both run log folders
  were deleted.

## Deviations from Plan

1. **[Rule 3 - Blocking] agent-dock's DM title after the first message (ADR-0113).** The plan only asked to drop the
   skip, but the 1440 review case could not pass with its pre-ADR-0113 "First chat" expectation. Only the expected
   title changed; every check is kept. Commit `b6c7f455f`.
2. **[Rule 2] personal-bots also asserts the ended toast.** The plan says "with the ended toast"; the old spec never
   checked it, so it is a new assertion.
3. **[Process] Tracer and Task 2 browser runs were batched** into one run because of the e2e lock's few-runs rule. The
   tracer's re-check is run 1, where agent-section and personal-bots passed on both projects. Task 1 was committed
   after run 1, Task 2 after run 2.

## Deferred Issues

- **agent-row-menu.spec:231 (desktop): ⌘/Ctrl+Z restore.** It failed once in run 1 and passed in run 2 with no change.
  If it comes back, the owner of `agent-chat-menu.tsx` (`ArchiveShortcut`) should look at it. The shortcut only works
  while `[data-chat-list-agent]` matches the agent and the toast is mounted.

## Not run

- `pnpm verify` and `pnpm guard` (coordinator rule: guard once at the end of the phase).
- `e2e/proof/bots-real-cell.proof.ts` needs a real OpenClaw cell; it was type-checked only.
- No CI, push or PR. STATE.md and ROADMAP.md were not touched.

## Proposed text for the coordinator

- **docs/STATUS.md, phase 35:** "35-23 done: the Agent section specs (agent-section, personal-bots, agent-chat-header,
  agent-dock, agent-row-menu) and the real-cell proof run on normal agents without the owner's skip, and Exit lands in
  Team chat (D-16, D-17)."
- No AGENTS.md change.

## Threat surface

No new surface. The only database writes are 35-16's `endInterview` and `expireInterview`, through `asSuperuser`
(isolated `ocw_e2e` or the CI loopback only), as T-35-23-01 requires. Only the skip, Exit and title lines changed,
and both projects ran (T-35-23-02).

## Commits

- `c93d922e9` test(e2e): the Agent section specs reach normal agents without the owner's skip and Exit lands in Team chat (35-23)
- `b6c7f455f` test(e2e): header, dock and row-menu specs on normal agents, the real-cell proof without the owner's skip (35-23)

## Self-Check: PASSED

- FOUND: the six modified files
- FOUND commits: c93d922e9, b6c7f455f
