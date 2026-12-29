---
phase: 35-onboarding-stage-and-guided-tour
plan: "02"
subsystem: ui
tags: [react, hooks, realtime, chat, refactor, tdd]

requires: []
provides:
  - "useDirectChatLive: messages query, lost state, typers, live activity rows, the conv: frame switch with resync and revoke, markReadNow"
  - "useDirectChatSend: optimistic rows, post, queue hand-off, retry and refusal handling; quote and context tray as optional extras"
  - "sendRefusal(err, { hasQuote }): the one pure refusal rule (restore-quote, restore-draft, failed)"
affects: [35-06 onboarding stage, any second private-chat surface]

actuals:
  tokens: 6000
  tasks: 2
  commits: 4

tech-stack:
  added: []
  patterns:
    - "Hook inputs that are only known after the call (detached, scroll step, quote) go through a ref read per frame or per send, never during render"

key-files:
  created:
    - apps/web/components/chat/use-direct-chat-live.ts
    - apps/web/components/chat/use-direct-chat-send.ts
    - apps/web/components/chat/use-direct-chat-send.test.ts
  modified:
    - apps/web/components/chat/private-bot-chat-view.tsx

key-decisions:
  - "detached reaches the live hook as a ref set on the line after usePermalinkWindow (the window needs the messages the hook returns)"
  - "useDirectChatSend keeps beforeSend and extras in a latest-value ref: the body's scroll depends on pending, so its scroll step and quote are defined after the call and read at send time; send/retry identity now only depends on deliver"
  - "useCompactCommand moved above the live hook so its onDivider can be passed in; no behaviour change"
  - "sendRefusal keeps today's order exactly: a refusal code restores the draft whatever its status once the quote rule did not apply (a 429 queue_full with a quote restores the draft, pinned by a test)"

patterns-established:
  - "A second surface calls both hooks with no extras: no quote, no context tray, no attached file, learningInput as given"

requirements-completed: ["POS-02"]

coverage:
  - id: D1
    description: "DirectChatBody receives every frame through useDirectChatLive, JSX and props unchanged"
    requirement: "POS-02"
    verification:
      - kind: unit
        ref: "pnpm exec vitest run apps/web/components/chat (57 files, 788 tests incl. agent-window and right-dock)"
        status: pass
      - kind: e2e
        ref: "bash scripts/e2e-isolated.sh 0733-bot-queue 0733-bot-steer team-bot-dm onboarding --project=desktop"
        status: pass
    human_judgment: false
  - id: D2
    description: "DirectChatBody sends through useDirectChatSend; refusal rule is one pure tested function"
    requirement: "POS-02"
    verification:
      - kind: unit
        ref: "apps/web/components/chat/use-direct-chat-send.test.ts (4 tests, observed failing first)"
        status: pass
      - kind: e2e
        ref: "chmu-quote.spec.ts --project=desktop on the dedicated 69xx stack (07.39-REPLAY.md)"
        status: pass
    human_judgment: false

duration: 75min
completed: 2026-12-28
status: complete
---

# Phase 35 Plan 02: DirectChatBody split into useDirectChatLive and useDirectChatSend Summary

**The private chat's realtime path and send path are now two hooks (`useDirectChatLive`, `useDirectChatSend` with the pure `sendRefusal`), with `DirectChatBody` calling both and no behaviour change, so the onboarding stage (35-06) can reuse them instead of forking.**

## Performance

- **Duration:** about 75 min (most of it the browser runs)
- **Completed:** 2026-12-28
- **Tasks:** 2
- **Files:** 3 created, 1 modified (`private-bot-chat-view.tsx`: +48 / -248)

## Accomplishments

- `use-direct-chat-live.ts`: `lost`, `useMessages`, `useTypers`, `useLiveActivity`, `markReadNow` (markRead ref with the `markDmRead` default), the whole `onFrame` switch and the `useTopic` call with resync and `onRevoked` (which still calls `onLost`), moved verbatim. `grep -c "useTopic("` = 0 in the body and 1 in the hook.
- `use-direct-chat-send.ts`: `pending`, `deliver`, `send`, `retry` moved. The `postMessage` body is unchanged (learning input, quote fields, client id, ask context, file ref, attachment ids), and so are `applyMessage`, `afterPost`, `setReadHold`, `markReadNow`, `checkChatIntent`, the toasts and their texts, the restored draft and server attachments, and the failed-row flag. `deliver` now branches on `sendRefusal`. `grep -c "postMessage("` = 0 in the body.
- `sendRefusal(err, { hasQuote })` covers every case in the plan's behaviour block. It was RED (4 failing: "sendRefusal is not a function") before the code existed and GREEN after.
- No existing test edited: `git diff --stat -- apps/web/components/chat/*.test.tsx e2e/` is empty.

## Verification

- `pnpm exec vitest run apps/web/components/chat apps/web/components/agent/agent-window.test.tsx apps/web/components/shell/right-dock.test.tsx`: **57 files, 788 tests passed**. The four task-1 files plus dm-view and skill-chat-wiring: 6 files, 94 tests passed.
- `pnpm exec biome check apps/web/components/chat`: clean (only pre-existing infos).
- `pnpm --filter @ocw/web typecheck`: no errors in this plan's files. During the run the only errors were the parallel plans' RED tests (`nav.test.ts`, `stage-model.test.ts`, `tour-handover.test.ts`). After 35-03 and 35-04 landed it passed with no errors at all.
- Browser regression, desktop project:
  - `bash scripts/e2e-isolated.sh e2e/tests/0733-bot-queue.spec.ts e2e/tests/0733-bot-steer.spec.ts e2e/tests/chmu-quote.spec.ts e2e/tests/team-bot-dm.spec.ts e2e/tests/onboarding.spec.ts --project=desktop`: 0733-bot-queue 2/2, 0733-bot-steer 2/2, team-bot-dm 1/1, onboarding 9/9, setup 1/1, chmu-quote 2/6 passed, **0 skipped**. The 4 chmu-quote failures stop in `chmuFixtures()` → `assertLocalOrigins` within 1–3 ms: that fixture only accepts a stack on `127.0.0.1:69xx`, so an ordinary run cannot pass it, whatever the code.
  - chmu-quote on its own dedicated stack, following `07.39-REPLAY.md`: a fresh compose project `ocw-chmu-739-<random>`, ports 6987–6996, `--keep-db --rebuild-web`, then `down -v` on that project only. **6/6 passed, 0 skipped.**
  - Total: **20 measured browser cases passed, 0 failed, 0 skipped** on the correct stacks.

## Task Commits

1. **Task 1 (tracer): realtime path into useDirectChatLive**: `c3ddc21f8` (refactor). Tracer gate: verify re-run green, expanded.
2. **Task 2 RED: sendRefusal cases**: `c35652c51` (test)
3. **Task 2 GREEN: useDirectChatSend and the body using it**: `a0398e32a` (feat)

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 3 - Blocking] chmu-quote needs the dedicated 69xx stack**
- **Found during:** Task 2, browser regression
- **Issue:** 4 of 6 chmu-quote cases fail in the ordinary isolated run at the fixture's loopback-origin guard. This is the environment, not the code.
- **Fix:** ran that spec alone on the dedicated ephemeral project from `07.39-REPLAY.md`, without evidence capture, then removed the project. No spec or script edited.
- **Files modified:** none

**2. [Hook order] `useCompactCommand` moved above the live hook**
- Its `onDivider` is an input of `useDirectChatLive`. Moving it is a plain reorder with no behaviour change.

Otherwise the plan was executed as written. The body's JSX and `DirectChatBodyProps` / `PrivateBotChatView` props are unchanged.

## Notes for 35-06 (the stage)

- Call `useDirectChatLive({ conversationId, agentId, meId })`, then `useBotQueue(...)`, then `useDirectChatSend({ conversationId, composerApi, markReadNow, queue, beforeSend })` with no `extras`. That gives no quote, no context and `learningInput` as passed.
- `beforeSend` and `extras` are read at send time, so they may refer to values defined after the call.

## Issues Encountered

- The first browser run could not build the web app while the parallel plans' RED tests were in the tree. I waited until they landed and reran, as the plan says.

## Self-Check: PASSED

- FOUND: apps/web/components/chat/use-direct-chat-live.ts, use-direct-chat-send.ts, use-direct-chat-send.test.ts
- FOUND commits: c3ddc21f8, c35652c51, a0398e32a
