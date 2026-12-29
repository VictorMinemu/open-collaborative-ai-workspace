---
phase: 35-onboarding-stage-and-guided-tour
plan: "06"
subsystem: web
status: complete
tags: [onboarding, stage, routing, chat-hooks, fog, tracer, tdd]
requires:
  - "35-02: useDirectChatLive, useDirectChatSend"
  - "35-04: stage-model, stage-copy, the ocw-stage CSS block"
provides:
  - "AgentRoute { kind: 'welcome'; botId } and welcomePath(botId)"
  - "OnboardingStage({ agent, isDesktop }): the /agent/<botId>/welcome body (root, top bar, panel, lead, composer, states, guards)"
  - "StageWaiting({ name, lang, slow }) and fill(template, vars) exported from onboarding-stage.tsx"
  - "e2e/tests/onboarding-stage.spec.ts: the stage tracer case"
affects: [35-07, 35-10, 35-11, 35-13, 35-15]
tech-stack:
  added: []
  patterns:
    - "Outer component reads the row and routes; an inner keyed component calls the chat hooks only once the conversation id is known"
key-files:
  created:
    - apps/web/components/agent/onboarding/stage/onboarding-stage.tsx
    - apps/web/components/agent/onboarding/stage/onboarding-stage.test.tsx
    - e2e/tests/onboarding-stage.spec.ts
  modified:
    - apps/web/components/agent/model.ts
    - apps/web/components/agent/model.test.ts
    - apps/web/components/agent/agent-section.tsx
    - apps/web/components/agent/agent-empty-state.tsx
    - apps/web/components/agent/agent-empty-state.test.tsx
decisions:
  - "404 detection: onboardingQuery maps a 404 to a null state, while a row-less agent is { status: null }, so notFound = row.data === null and goes to /agent"
  - "The guard runs once the row is read; after that every change goes through stageTransition first (ended → toast + chat, complete/skipped-here → chat), so plan 10 can put the completion moment in front of the complete replace"
  - "Offline is the browser's own navigator.onLine (useSyncExternalStore), not the realtime status: UI-SPEC § 1.7 says reconnecting alone shows nothing"
  - "Placeholders are filled by a local fill() with connectText's regex: connectText takes CONNECT_COPY keys, not templates, so plan 04's hand-off line cannot be used as written"
  - "An agent in error or disabled shows the unavailable sentence and Open the chat with no composer"
metrics:
  duration: "~45 min"
  completed: "2026-12-28"
actuals:
  tokens: 9500
  tasks: 2
  commits: 3
---

# Phase 35 Plan 06: The onboarding stage tracer, guards and states Summary

"Set up my Alter" now opens `/agent/<botId>/welcome`. The stage shows the agent's latest interview message large on the
hero fog. The person answers through the chat's own `Composer` and send hook, and Exit lands in the interview chat with
the whole exchange. A reload restores the same step. The routing guards and every non-step state from UI-SPEC § 1.7 are
in place.

## What was built

- **Route:** `model.ts` has `{ kind: "welcome"; botId }` (only `[<uuid>, "welcome"]`; extra segments, the bare literal or
  a non-uuid are `unknown`) and `welcomePath`. `AgentSection` adds `welcome` to the bot-id kinds and, after the agent
  resolves from the viewer's own list, returns `<OnboardingStage>` instead of `AgentWorkspace`. Another person's bot id
  keeps the existing unavailable state.
- **Hero:** on success it calls `router.push(welcomePath(res.agent.id))`, with no "is ready" toast. The typed path uses
  the same `run`. `grep "Let's start in the chat" agent-empty-state.tsx` prints nothing.
- **`OnboardingStage`:**
  - The outer component reads `useOnboarding` and applies `stageGuard` / `stageTransition`. It renders the error,
    unavailable and loading frames.
  - `StageLive` (keyed by the conversation id) calls `useDirectChatLive({ conversationId, agentId, meId, markRead:
    markAgentChatRead })`, `useBotQueue` and `useDirectChatSend` with no extras. It derives `stageView` and
    `stageState`, and marks the last seq read on mount and on each new message.
  - **Frame (§ 1.1):** `section.ocw-stage[data-testid=onboarding-stage][data-state][data-phase=drift][data-fog-stage]`
    holds the hero fog, then `.ocw-stage__glow`, then the sr-only h2. Next comes a sticky top bar: Exit (`X`, label and
    aria-label from `STAGE_COPY`, `h-11` below 1024) and the agent's name. Then the panel (`rounded-3xl … bg-(--fog-panel)`,
    `p-5/6/8`, `max-w-[42rem]`), and below it the composer with the stage placeholder.
  - **Lead:** rendered with `Markdown` at the `leadSize` size: display is 26/32 px, weight 400, `tracking-tight`; body is
    16 px `max-w-prose`. It is muted while the agent types or the person's answer waits, and enters with
    `ocw-stage-in`. A minimal echo ("You · …") and typing line are shown so an answer is visibly in flight. Plan 07
    replaces these with `StageStep`.
  - **States:**
    - `loading`: `aria-busy`, three skeleton bars, the sr-only sentence, and a disabled composer.
    - `waiting`: `FogOrb`, the heading and body, with the slow body after 60 s. The composer stays enabled.
    - Load error (row or messages): `role="alert"` with "Reload the interview" (focused) and an "Open the chat" link.
    - Agent in `error` or `disabled`: the unavailable sentence and "Open the chat".
    - Offline: the `WifiOff` line with `role="status"`, and send disabled.

## TDD record

- RED: `model.test` (welcome cases), `agent-empty-state.test` (expects `/agent/agent-1/welcome` and no toast, ES and EN)
  and `onboarding-stage.test` (module missing). Observed failing before any implementation: 3 failed plus the
  unresolved module. Committed as `da615f7a4`.
- GREEN: 104/104 on the plan's files. The whole `components/agent` + `components/shell` folders give **85 files, 1093
  tests passed**.
- Tracer gate: `<verify>` re-run end to end, green.

## Verification

- `pnpm exec vitest run apps/web/components/agent/model.test.ts apps/web/components/agent/agent-empty-state.test.tsx
  apps/web/components/agent/onboarding/stage`: 5 files, 104 tests passed.
- `pnpm --filter @ocw/web typecheck`: 0 errors. `pnpm typecheck:e2e`: 0 errors. `biome check apps/web/components/agent
  e2e/tests/onboarding-stage.spec.ts --diagnostic-level=error`: clean (only pre-existing infos in other files).
- `bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/onboarding-stage.spec.ts --project=desktop --project=mobile`:
  **3 passed (setup + desktop + mobile), 0 failed, 0 skipped**. The run goes from the hero through the stage, Q1 as the
  lead, the answer, Q2 as the lead, a reload (Q2 again) and Exit to `/agent/<id>/c/<dmId>`. There, Q1, the answer and
  Q2 are in the chat, the interview strip shows, and the row is still `running` in that conversation.
- Visual check, stage at 1440, 390 and 360, light and dark, written outside the repo to
  `/Users/victor/.t3/userdata/attachments/ocw-35-screens/0035-stage-step-{1440,390,360}{,-dark}.png`. It shows the hero
  fog in the palette's indigo, violet, blue and warm clouds, the panel centred with the display lead, the composer at the
  bottom on the same width, and no sideways scroll. At 360/390 the app's `MobileTopBar` still shows above the stage's
  bar: the immersive frame is plan 05's.

## Deviations from Plan

1. **[Structure] Tasks 1 and 2 landed in one implementation commit.** Both tasks write the same two files. All of their
   unit cases were written first and observed failing together (`da615f7a4`), then the stage was implemented once
   (`343b07153`). Task 2 therefore has no separate commit.
2. **[Rule 1 - Bug] `fill()` instead of `connectText`.** `connectText(lang, key, vars)` only accepts `CONNECT_COPY`
   keys, so I added a local one-pass `fill(template, vars)` with the same regex.
3. **[Rule 2 - Correctness] 404 is `row.data === null`.** `onboardingQuery` already turns a 404 into `null`, which is
   distinct from a row-less `{ status: null }`, so `stageGuard` receives `notFound` without a second query.
4. **Scope kept small for plan 07:** the composer gets `mode` from the queue but not the steer shortcut or `SteerConfirm`
   (no steer from the stage yet). Cards, earlier lines, the drawer, progress, Skip and routines are plan 07's. The
   minimal echo and typing line are temporary and live in this file only.

## Hand-offs

- **35-07:** replace the inline top bar (`StageFrame` header) and the step block in `StageLive` with your components.
  Test ids `onboarding-stage`, `stage-top-bar`, `stage-exit`, `stage-panel`, `stage-lead`, `stage-echo`, `stage-typing`,
  `stage-load-error`, `stage-reload`, `stage-offline` and `stage-waiting` are in use. Wire the steer shortcut and
  `SteerConfirm` if the stage should steer like the chat.
- **35-10:** the `complete` branch of the transition effect in `OnboardingStage` is where the completion moment goes
  before `router.replace(chatHref)`.
- **35-11:** `proactive-onboarding.spec.ts`'s one-tap case still expects the removed toast and the chat URL, and
  `agent-section.spec.ts` / `personal-bots.spec.ts` expect the chat after the hero's create. These cases fail until
  plan 11 updates them (not this plan's files).

## Known Stubs

None that block the plan's goal. The echo and typing line are intentionally minimal and plan 07 replaces them.

## Threat Flags

None. T-35-06-01: `AgentSection` resolves only the viewer's agents, and a 404 row goes to `/agent`. T-35-06-02: the
lead uses the shared `Markdown` only. T-35-06-03: sends go only through `useDirectChatSend` into the row's conversation,
and the spec checks that the chat holds the exchange.

## Commits

- `da615f7a4` test(web): failing cases for the welcome route, the hero's stage target and the onboarding stage (35-06)
- `343b07153` feat(web): the hero opens the onboarding stage at /agent/<id>/welcome (35-06)

## Self-Check: PASSED

- FOUND: onboarding-stage.tsx, onboarding-stage.test.tsx, e2e/tests/onboarding-stage.spec.ts, and the five modified files
- FOUND commits: da615f7a4, 343b07153
