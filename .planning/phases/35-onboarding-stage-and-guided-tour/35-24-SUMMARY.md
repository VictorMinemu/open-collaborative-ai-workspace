---
phase: 35-onboarding-stage-and-guided-tour
plan: "24"
subsystem: web
status: complete
tags: [onboarding, interview-strip, no-skip, e2e, chmu, tracer, tdd]
requires:
  - "35-09: the strip's resume link `interview-resume`"
  - "35-11: the chmu setup's welcome URL and keyboard Exit"
  - "35-16: `endInterview` / `expireInterview` (e2e/support/interview-seed.ts); creation helpers end the interview"
  - "35-18: Exit goes to Team chat (`STAGE_EXIT_HREF = /chat`)"
provides:
  - "InterviewStrip({ agentId }) with no Skip, no toast, no mutation; the resume link is its only action"
  - "privateBotChatParts: onSettled reaches only the offer (D-18 unchanged)"
  - "onboarding.spec on system ends (`expireInterview`) and the run's `onboarding.paused` notice"
  - "chmu setup: Exit → Team chat (or its default channel), the running interview chat checked, `endInterview`"
affects: [35-27]
tech-stack:
  added: []
  patterns:
    - "Prop wiring checked by walking the returned React element tree (no DOM library in the web suite)"
    - "Team chat after Exit is `/chat` or `/chat/<channelId>`: ChatHome replaces to the default channel when the person has one"
key-files:
  created: []
  modified:
    - apps/web/components/agent/onboarding/interview-strip.tsx
    - apps/web/components/agent/onboarding/interview.test.tsx
    - apps/web/components/chat/private-bot-chat-view.tsx
    - apps/web/components/chat/private-bot-chat-view.test.tsx
    - e2e/tests/onboarding.spec.ts
    - e2e/support/chmu-agent-setup.ts
    - e2e/support/chmu-agent-world.ts
decisions:
  - "The strip's hint '· Answer, skip a question or ask anything.' stays: D-16 still lets the owner pass a single question"
  - "Where a spec asserted the skip toast, it now asserts the system end's own word: one `onboarding.paused` notice per run for that chat, naming /profile (2 after the /perfil re-run, deduplicated per run)"
  - "The chmu setup keeps its interview coverage: it opens the running interview chat (reachable under D-17), fit-checks the strip, proves it has no button and round-trips the keyboard on the resume link, then ends it with `endInterview`"
  - "private-bot-chat-view.tsx diff kept to one line (the strip call), for the later merge with the other branch"
metrics:
  duration: "~40 min"
  completed: "2026-12-29"
actuals:
  tokens: 6500
  tasks: 3
  commits: 4
---

# Phase 35 Plan 24: The interview strip without Skip Summary

The interview strip in the chat has no Skip any more (D-16): its only action is the resume link back to the stage. No web code sends the skip action. onboarding.spec and the chmu helpers now end the interview the way the system does (`expireInterview` while a page watches, `endInterview` as setup). Every case keeps what it checked.

## What was built

- **Task 1 (tracer), `InterviewStrip`.**
  - Removed: the skip handler, both toasts ("Interview skipped…" and "Couldn't skip…"), the `SkipForward` button with its spinner, and the `onSettled` prop.
  - No longer used here: `useOnboardingAction`, `useOnboardingPending`, `failureText`, `Button` and `Spinner`.
  - The text and the hint are unchanged.
  - `privateBotChatParts` now renders `<InterviewStrip agentId>`. The offer keeps `onSettled`, and its Start and Not now are untouched (D-18).
- **Unit tests (TDD).**
  - Strip tests: the three skip cases (pending, success, failure) are replaced by an absence case, run with and without a pending onboarding action. The case checks: no `interview-skip`, no "Skip interview", no `>Skip<`, no skip icon, no `<button>`, no recorded Button control, exactly one `interview-resume`, no POST and no toast.
  - A type-level case (`expectTypeOf`) pins the props to `{ agentId: string }`.
  - The region test still checks the hint.
  - New chat-view case: it walks `composerNote`'s element tree. The offer gets the same `onSettled`, and the strip's props equal `{ agentId }`, both in a plain chat and in an archived chat.
  - RED was observed for both before the change: 1 failed in each file.
- **onboarding.spec.**
  - The first case asserts that `interview-skip` has count 0 and that the resume link shows.
  - Slash-menu case (f): no Skip, then `expireInterview`. The strip leaves, the status reads `skipped`, there is one paused notice naming `/profile`, and the next turn has no onboarding block.
  - After the `/perfil` restart, the second end also uses `expireInterview`. The strip leaves, the status reads `skipped`, there are 2 paused notices, and the later turn has no onboarding block.
  - Fog case: no Skip, then `expireInterview`. The strip leaves, and the fog is gone within 2 s.
  - Titles now name "the system end".
  - The `SKIPPED` constant is gone.
  - Mia's 404 cases are unchanged, including her skip POST.
  - A new spec-local helper, `pausedNotices`, was added.
- **chmu setup and world.**
  - Setup: the keyboard Exit now expects Team chat. It then opens the running interview chat, checks "First chat", fits the strip, checks that the strip has no button, and runs the keyboard round trip on `interview-resume`. Next, `endInterview(agent.id)` (which returns `skipped`), a reload of the chat, "First chat" again, the composer visible and no strip. Everything after that is unchanged.
  - World: the two owner skips of Nova and Atlas are gone. `freshNamedAgent` and `addAgent` already end the interview.

## Verification

- `pnpm exec vitest run --maxWorkers=3 apps/web/components/agent/onboarding apps/web/components/chat/private-bot-chat-view.test.tsx`: **11 files, 254 passed**.
- `pnpm --filter @ocw/web typecheck`: 0 errors. `pnpm typecheck:e2e`: 0 errors. `npx biome check` on all 7 files: clean (infos only).
- Tracer gate and Task 2, in one batch under the e2e lock: `scripts/e2e-isolated.sh e2e/tests/onboarding.spec.ts e2e/tests/interview-resume.spec.ts --project=desktop --project=mobile`. Result: **23 passed** (setup + 11 desktop + 11 mobile), **0 failed, 0 skipped** (3.4 min).
- Task 3, chmu-agent on its 69xx profile (`OCW_E2E_WEB_PORT=6989 … STORAGE_PORT=6992`):
  - Full run: 15 passed and 7 failed, plus setup.
    - 2 of the failures were this plan's setup scenario at line 46. That line was the exact `/chat` URL; see Deviation 1.
    - The other 5 are the failures 35-11 deferred, at the same frames: desktop `chmu-agent-actions.ts:48` (Copy text) and `chmu-agent-permissions.ts:40` (PDF card `p[title]`); mobile actions steer `expectAgentFit` (`:149`), records restore dialog `expectAgentFit` (`:48`), and permissions file card `expectAgentFit` (`:39`).
    - Every `startAgentWorld` scenario ran with the new world. No new failure appeared.
  - Rerun after the fix (`-g "leave the stage for Team chat"`): **setup scenario passed on desktop and mobile**, 0 failed.
- Acceptance greps:
  - `grep -rn 'action: "skip"' apps/web`: empty.
  - `grep -c interview-skip interview-strip.tsx`: 0.
  - onboarding.spec's only `action: "skip"` is Mia's 404 case (line 785).
  - chmu setup and world: 0 and 0.
  - The slash menu (`apps/web/lib/slash-commands.ts`) holds only profile, import, compact and skills.
- **Not run:** `pnpm verify` and `pnpm guard` (coordinator rule: guard runs once at the end of the phase). There were no screenshots, because the plan has no visual change beyond a removed button.
- Cleanup: the isolated stacks exited on their own (no 69xx containers left). Run logs were deleted from the scratchpad.

## Deviations from Plan

**1. [Rule 1 - Bug, test-side] Team chat after Exit is not always `/chat`**
- **Found during:** Task 3, first chmu run. The setup failed at `toHaveURL(BASE_URL + "/chat")` on both projects.
- **Cause:** `ChatHome` (`/chat`) runs `router.replace('/chat/<id>')` to the person's default or first joined channel. The chmu world's Sam has one. Ana in onboarding-stage and agent-section does not, so the exact URL passes there.
- **Fix:** the setup accepts `^<BASE_URL>/chat(?:/<uuid>)?$`, with the base URL escaped. Both forms are Team chat. No source change.
- **Files:** e2e/support/chmu-agent-setup.ts. **Commit:** 2bae07629.

**2. [Coverage] The chmu setup visits the running interview chat before the seeded end.** The plan said: Exit, then `endInterview`, then open the chat. That order would have dropped the "interview" branch's fit and keyboard checks on the strip. So the setup opens the interview chat while the interview runs, which D-17 keeps reachable, checks the strip, and then ends the interview. The composer-focus check after the skip is gone. It tested the skip's `onSettled`, and that no longer exists. The composer's visibility is checked instead.

**3. [Process] The tracer gate and Task 2 shared one browser batch.** Task 1 was committed after its unit, type and lint checks. The e2e run covered both tasks' spec edits at once, to keep to one stack under the lock. The run passed, so the tracer was proven before Task 3 expanded it.

## Known Stubs

None.

## Deferred Issues

- The 5 chmu-agent failures listed under Verification, unchanged since 33/35-11. Owners are those named in 33 deferred-items and 35-11.

## Threat Flags

None. T-35-24-01 is mitigated: the button, handler and toasts are gone and a grep finds no web caller. The server-side refusal belongs to plan 27. T-35-24-02 is mitigated: no `expect` about what follows an end was removed. Only how the interview ends changed, and each skip toast became the system end's notice.

## Proposed text for the coordinator

- **docs/STATUS.md, phase 35 row:** "35-24: the interview strip has no Skip (D-16), only Continue where I left off; nothing in the web sends the skip; onboarding.spec and the chmu helpers end interviews by the system's idle end or the seed."
- **AGENTS.md:** no change needed.

## Commits

- 7a768d71a feat(web): the interview strip has no Skip; its only action is the resume link (35-24)
- dc88c6e3b test(e2e): onboarding.spec ends the interview by the system's idle end, never the owner's skip (35-24)
- 2bae07629 test(e2e): the chmu setup leaves the stage for Team chat and ends the interview by the seed; the world drops its owner skips (35-24)

## Self-Check: PASSED

- All 7 modified files exist, and the 3 task commits are in `git log`.
