---
phase: 35-onboarding-stage-and-guided-tour
plan: "07"
subsystem: web
status: complete
tags: [onboarding, stage, cards, progress, drawer, skip, a11y, tdd, tracer]
requires:
  - "35-04: stageView, monotonic, leadSize, stageTransition, STAGE_COPY"
  - "35-06: OnboardingStage, StageLive, the stage frame and spec"
  - "35-02: useDirectChatLive (typers, live), useDirectChatSend (pending, retry)"
provides:
  - "StageStep: earlier lines, lead, echo with retry, typing and activity lines, cards through AgentCardView, routines, skip row"
  - "StageProgress: Base UI Progress, scaleX only, monotonic over a stage-held `highest` ref"
  - "StageTopBar: Exit, name, View conversation (aria-haspopup dialog), progress as last child"
  - "StageConversationSheet: the drawer over MessageList"
  - "plainText(body) exported from stage-step.tsx"
affects: [35-10, 35-11, 35-13]
tech-stack:
  added: []
  patterns:
    - "Cards on the stage are AgentCardView with the props MessageList's row builds (cardProps), never a fork"
    - "Progress floor kept in the outer OnboardingStage ref so a StageLive remount never moves the line back"
key-files:
  created:
    - apps/web/components/agent/onboarding/stage/stage-step.tsx
    - apps/web/components/agent/onboarding/stage/stage-progress.tsx
    - apps/web/components/agent/onboarding/stage/stage-top-bar.tsx
    - apps/web/components/agent/onboarding/stage/stage-conversation-sheet.tsx
  modified:
    - apps/web/components/agent/onboarding/stage/onboarding-stage.tsx
    - apps/web/components/agent/onboarding/stage/onboarding-stage.test.tsx
    - e2e/tests/onboarding-stage.spec.ts
decisions:
  - "The echo is the latest pending send (sending or failed, with retry) and otherwise stageView's persisted echo"
  - "A step with cards but no agent text is a step, not the waiting state (a card-only first turn shows its card)"
  - "'See {n} earlier messages' sits in the skip row, left of Skip, so DOM focus order matches the spec (cards, earlier, Skip)"
  - "Skip lives in OnboardingStage: a ref flags the stage's own skip before the call so stageTransition reads skipped-here"
  - "Below 640 the stage moves the violet and blue hero clouds toward the panel with important utilities on its FogBackground className; the ocw-fog block and tokens stay untouched"
metrics:
  duration: "~70 min"
  completed: "2026-12-28"
actuals:
  tokens: 12200
  tasks: 2
  commits: 4
---

# Phase 35 Plan 07: The full stage step, progress line and conversation drawer Summary

The stage now shows a whole interview step. Earlier lines come first, then the lead, the echo with "Retry sending", the
typing and activity lines, every card through the chat's own `AgentCardView`, the routines and the skip row. The top bar
carries an unlabelled 4 px progress line, and "View conversation" opens the interview's own `MessageList` in a sheet.
A question card answered on the stage moves the step and the line in the real browser run.

## What was built

- **`StageStep`** (§ 1.4) shows these blocks in order:
  - Up to two earlier lines (16 px, muted, `Markdown`).
  - The lead at display 26/32 px or body 16 px from `leadSize`. It is muted while the agent types or an echo shows.
  - The echo "You · …" (`line-clamp-2`, plain text). A failed send shows "Not sent." and a "Retry sending" link that
    calls the send hook's `retry`.
  - The typing line (`role="status"`, Spinner) and the activity line (the live row's API label, `line-clamp-1`).
  - The cards and `<Routines agentId compact />` (aligned to the card width, 36rem).
  - The skip row: "See {n} earlier messages" on the left, which opens the drawer, and Skip on the right.
  - Spacing follows the § 1.4 gaps (16/16/8/4/24/16/24).
  - On a new step the lead remounts with `ocw-stage-in`. Cards follow 100 ms apart, capped at 300 ms. A card that
    arrives later in the same step enters alone with no delay.
- **`StageProgress`** (§ 1.3) uses Base UI Progress. The fill is `bg-(--primary-text)` on a `bg-foreground/10` track.
  Its width is set with `transform: scaleX(p)` only, over 500 ms (no transition under reduced motion). It is
  `monotonic` over a `highest` ref held by `OnboardingStage`, so it never moves back, even when the inner component
  remounts. Attributes: `aria-label` "Interview progress", `aria-valuenow` rounded, and `aria-valuetext` "Interview in
  progress" or "Interview finished". There is no text in or beside it.
- **`StageTopBar`** (§ 1.2):
  - Exit has moved here from plan 06's inline header.
  - The name is 14/600 and truncated.
  - "View conversation" has `aria-haspopup="dialog"` and `aria-expanded`. It is icon only below 640 and disabled until
    the messages are read.
  - The progress line is the bar's last child.
- **`StageConversationSheet`** (§ 1.6):
  - `side="right"` (`w-full max-w-[28rem]`) from 640, `side="bottom"` (`h-[85dvh] rounded-t-3xl`) below.
  - The title is "Conversation with {agent}" and the description "Only you can read it.". The close button reads "Close
    conversation" at `size-11`.
  - The body is `MessageList` over the stage's own hook data, with messages, pending, typers, live rows and the queue.
    It stays pinned to the latest message for its first second, unless the person scrolls.
  - The footer "Open in the chat" behaves like Exit. `finalFocus` returns focus to the drawer button.
- **`OnboardingStage`:**
  - Skip calls `useOnboardingAction().mutateAsync({ action: "skip" })`, flagged first. On success it shows
    `STAGE_COPY.skipToast` and replaces to the chat. On failure it shows the error toast (`failureText`) and the button
    is enabled again. While busy the button shows "Skipping…" with a spinner.
  - Focus from 1024: a new lead refocuses the composer only if focus was in the composer or on the body, never while the
    drawer is open. Below 640, a composer `focusin` scrolls the lead's end into view.
  - Announcement: one `sr-only aria-live="polite"` region gets "{agent}: {plain lead}" once per lead id.

## TDD record

- Task 1 RED (`f11d52dca`): the 9 new unit cases failed. GREEN followed in `c9b38f1ca`. Two test fixtures were fixed on
  the way:
  - The anchor was built after the card, so its seq was higher.
  - A `\d+%` check matched a style; it now checks text only.
- Task 2 RED (`0d50eee10`): the sheet, drawer-enabled and live-region cases failed. GREEN followed in `14b06c771`.
- Tracer gate: the full `<verify>` (unit, typecheck, biome, Playwright desktop + mobile) was re-run before Task 2 and
  was green.

## Verification

- `pnpm exec vitest run apps/web/components/agent/onboarding`: 172 passed.
  `apps/web/components/agent apps/web/components/shell`: **85 files, 1106 tests passed**.
- `pnpm --filter @ocw/web typecheck` and `pnpm typecheck:e2e`: 0 errors. `biome check` on the stage folder and the spec
  is clean.
- `grep -n "text-\[1[23]px\]\|text-xs"` on stage-step, stage-top-bar and stage-progress prints nothing.
- `bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/onboarding-stage.spec.ts --project=desktop --project=mobile`:
  **5 passed (setup + 2 desktop + 2 mobile), 0 failed, 0 skipped**. The new case covers:
  - The first turn's `ocw_ask` card shows under the lead, inside the stage panel.
  - The bar has its accessible name and valuetext and no text.
  - Tapping "Meetings" makes Q2 the lead, removes the card from the step and raises `aria-valuenow`, and the option is
    Sam's message in the chat.
  - The drawer shows the conversation and the answered card. Esc closes it and focus returns to its button.
  - Skip lands in the chat with "Interview skipped…", no "ended" toast, and the row is `skipped`.
- Screenshots at 1440, 390 and 360, light and dark, in `/Users/victor/.t3/userdata/attachments/ocw-35-screens/`:
  `0035-stage-card-*` (progress line plus card inline), `0035-stage-drawer-*` (drawer),
  `0035-stage-skip-*` (skip row and the line at 5 %).

## Deviations from Plan

1. **[Rule 1 - Bug] A card-only step is not `waiting`.** `stageView().waiting` is true while no agent text exists, which
   would hide a first turn that only posts a card. The stage passes `waiting && cards.length === 0 && no pending`
   (onboarding-stage.tsx only; stage-model.ts is plan 04's).
2. **[Rule 2] The echo also covers in-flight sends.** The plan names "the send hook's retry", but `stageView` only sees
   persisted messages. The echo therefore takes the latest `pending` first, so a failed send can show "Not sent." with
   Retry at all.
3. **Skip's busy case was green at Task 2 RED.** Skip was wired in Task 1, because the skip row needed a handler, so
   that one Task 2 case passed before its implementation. The sheet, drawer and announcement cases did fail first.
4. **Progress "no text".** Base UI's Progress Root always appends a visually hidden `<span role="presentation">x</span>`
   (a screen reader workaround). The unit test and the spec assert that nothing else is in the bar.
5. **Dark fog at 390 (orchestrator's note).** The dark tokens match UI-SPEC § Color; they are 33's and unchanged. The
   dim middle came from placement: the hero clouds are sized for a landscape box and sit on a portrait column's top
   and bottom edges. Below 640, the stage's own `FogBackground` className moves the violet cloud to `top: 17%` and the
   blue cloud to `bottom: 8%`. These use important utilities, because the `.ocw-fog` block is unlayered. The
   `.ocw-fog` block and the tokens are untouched, and the cloud count and motion are the same.
6. **Steer from the stage was not added** (35-06's optional hand-off). The composer still sends with `queue.mode`; the
   shortcut and `SteerConfirm` stay chat-only.

## Hand-offs

- **35-10:** the completion moment goes in `OnboardingStage`'s `complete` branch. `StageProgress` already shows 1 when
  `done` is true.
- **35-11/13:** test ids in use: `stage-step`, `stage-earlier`, `stage-earlier-line`, `stage-card`, `stage-echo`,
  `stage-echo-row`, `stage-retry`, `stage-typing`, `stage-activity`, `stage-skip`, `stage-progress`,
  `stage-conversation`, `stage-conversation-sheet`, `stage-conversation-close`, `stage-open-in-chat`, `stage-announce`.
- The fake cell's `ocw_ask` turn answers with "Tool ocw_ask: Asked: …" as its text, so that is the lead in the
  screenshots. A real agent writes its own sentence.

## Known Stubs

None.

## Threat Flags

None. T-35-07-01: cards render only through `AgentCardView`, and the spec answers a question card on the stage with
the card's own call. T-35-07-02: no text sits near the progress line, and its value comes from `stageView` only.
T-35-07-03: agent text goes through `Markdown`; the echo and the live region are plain text.

## Commits

- `f11d52dca` test(web): failing cases for the stage step, cards, progress line, echo and skip row (35-07)
- `c9b38f1ca` feat(web): the stage step with cards, the unlabelled progress line and the stage top bar (35-07)
- `0d50eee10` test(web): failing cases for the conversation drawer, Skip in flight and the lead announcement (35-07)
- `14b06c771` feat(web): the stage's View conversation drawer, Skip, focus rules and lead announcement (35-07)

## Self-Check: PASSED

- FOUND: the four new stage components, onboarding-stage.tsx, onboarding-stage.test.tsx and the spec
- FOUND commits: f11d52dca, c9b38f1ca, 0d50eee10, 14b06c771
