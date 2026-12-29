---
phase: 35-onboarding-stage-and-guided-tour
plan: "18"
subsystem: web
status: complete
tags: [onboarding, stage, focus, accessibility, no-skip]
requires:
  - phase: 35-10
    provides: completion moment on the stage
  - phase: 35-16
    provides: expireInterview (the platform's idle end) for e2e
provides:
  - "A stage with no skip: running -> skipped is always `ended` (D-16)"
  - "Exit to Team chat (`/chat`) with the interview still running; drawer without a footer (D-17)"
  - "One StageFrame / StageTopBar instance across loading, live and error (focus on Exit survives)"
  - "`repeatsLead(leadBody, title)`: a card repeating the lead hides its title visually"
  - "Stage anchor recognised in English and Spanish; a /perfil re-run counts from zero; a stored first message shows as the echo"
affects: [35-19, 35-20, 35-21, 35-22, 35-27]
tech-stack:
  added: []
  patterns:
    - "Live part reports its chrome (state, progress, readable conversation) to the parent's one top bar in useLayoutEffect"
    - "Visual-only title hiding through a Tailwind arbitrary variant on the stage's own wrapper (AgentCardView untouched)"
key-files:
  created: []
  modified:
    - apps/web/components/agent/onboarding/stage/onboarding-stage.tsx
    - apps/web/components/agent/onboarding/stage/onboarding-stage.test.tsx
    - apps/web/components/agent/onboarding/stage/stage-step.tsx
    - apps/web/components/agent/onboarding/stage/stage-model.ts
    - apps/web/components/agent/onboarding/stage/stage-model.test.ts
    - apps/web/components/agent/onboarding/stage/stage-copy.ts
    - apps/web/components/agent/onboarding/stage/stage-conversation-sheet.tsx
    - apps/web/components/chat/profile-card.tsx
    - apps/web/components/chat/profile-card.test.tsx
    - e2e/tests/onboarding-stage.spec.ts
decisions:
  - "The stage's root data-state, the progress and the drawer button's enabled state are lifted from StageLive by a layout-effect callback; StageLive keeps its key and hooks"
  - "The composer's mount autoFocus is replaced by a one-time stage rule: focus the composer once it is usable only when focus is on body or already in it"
  - "The interview's start is the newest of the latest anchor and the owner's latest exact /perfil; the view and the progress both count from it"
  - "The profile card suppresses only its plain 'Profile saved.' toast while the stage root is mounted; rename toasts stay"
metrics:
  duration: "~110 min (including e2e lock waits)"
  completed: 2026-12-29
actuals:
  tokens: 10200
  tasks: 3
  commits: 8
---

# Phase 35 Plan 18: Stage without skip, Exit to Team chat, one top bar, a question shown once

The stage now has no way out of the interview except Exit. Exit goes to Team chat (`/chat`) and leaves the row `running`. Loading, live and error all render inside one `StageFrame`, so focus on "Salir" survives when the interview arrives. A card whose title repeats the lead now hides that title visually but keeps it as the card's accessible name. Three stage fixes from the coordinator are also in: a stored first message shows as the echo, a `/perfil` re-run counts progress from zero, and a Spanish start card is recognised as the anchor. Finally, the profile card's duplicate "Profile saved." toast no longer shows on the stage.

## What was built

**Task 1, tracer (D-16, D-17):**
- Removed the skip row and its prop, `onSkip`, the busy state, the skip toasts, the `useOnboardingAction`/`useOnboardingPending` use, the `skipped-here` transition and the `skipPending` input.
- `stageTransition({ before, after })` now returns only `complete | ended | null`.
- Removed five copy keys (`skip`, `skipBusy`, `skipToast`, `skipFailed`, `drawerOpenInChat`) and the drawer footer.
- Exit is `router.push("/chat")` (`STAGE_EXIT_HREF`).
- e2e:
  - Exit lands on `/chat` and the onboarding read stays `running`.
  - Browser Back returns to the stage at the same step.
  - The interview chat still holds the whole exchange and shows the strip.
  - `stage-skip` and "Skip the interview" have count 0 on the stage and in the open drawer, and the drawer has no `stage-open-in-chat`.
  - An interview ended by `expireInterview` while the stage is open lands in its chat with the ended toast.

**Task 2, one top bar:**
- `OnboardingStage` renders the only `<StageFrame` (grep count 1): the section root, fog, glow, title and `StageTopBar`.
- Each state renders a `StageBody` inside it (the panel with offline line and skeleton, plus the answer box).
- `StageLive` keeps `key={conversationId}` and its hooks. It renders its body, live region and drawer as frame children, and reports `{ state, progress, canOpenConversation }` through `onChrome` in `useLayoutEffect`, so the values are in place before paint.
- The stage now holds the drawer's open state and button ref.
- The composer no longer takes focus on its own at mount. The stage focuses it once, when it becomes usable, and only if focus is on `<body>` or already in the composer.

**Task 3, a question shown once:**
- `repeatsLead(leadBody, title)` in stage-model.ts compares both sides after Markdown removal, NFKC, whitespace collapsing, lower-casing and dropping the edge marks `¿¡?!.:`. Empty text never matches.
- In `StageStep`, each card's visible title is `card.question?.question` for a question card, else `card.title`. When it repeats the lead, the wrapper gets `data-repeats-lead` and `[&_[data-testid=agent-card-title]]:sr-only`.
- The lead always stays. `agent-card.tsx` is unchanged (`git diff --name-only` is empty).

## TDD and RED evidence

- **Task 1:** 6 unit cases failed first (copy keys ×2, no skip, Exit ×2, drawer without footer), then passed.
- **Task 2:** RED observed in e2e run 1, against the committed Task 1 tree with the old structure. The desktop case "focus on Exit survives" failed with `{ testId: "composer", same: false }`: focus moved to the composer, not the same Exit node. After the change it passes in both projects.
  - The unit tests are static markup in node, which cannot test node identity: the web suite has no DOM library, and adding one is a package install.
  - So the unit side covers the structure instead: `StageLive` alone renders no root and no top bar; loading, live and error each render exactly one top bar right after the title, with Exit to `/chat`; the composer gets no `autoFocus`.
  - These cases were written after the change. They fail on the old structure by construction, but I did not run them against it.
- **Task 3:** 4 cases failed first (`repeatsLead` ×2, render cases ×2), then passed.

## Verification

- `pnpm exec vitest run --maxWorkers=3 apps/web/components/agent/onboarding/stage apps/web/components/chat/profile-card.test.tsx`: **123 passed**, 0 failed. Stage folder 95 (onboarding-stage 49, stage-model 36, stage-motion 10), profile-card 28.
- `pnpm --filter @ocw/web typecheck`: clean. `tsc --noEmit -p e2e`: clean. `npx biome check` on every touched file: clean.
- e2e `bash scripts/e2e-isolated.sh e2e/tests/onboarding-stage.spec.ts --project=desktop --project=mobile` (through the lock), final run 7: **9 passed** (setup + 4 desktop + 4 mobile), **0 failed, 0 skipped**.
- Acceptance greps:
  - The skip, `skipped-here` and footer identifiers, minus the `toHaveCount(0)` lines: no output.
  - `grep -c "<StageFrame"` = 1.
  - `agent-card.tsx` unchanged.
- Earlier e2e runs, for the record:
  - Run 1: the Task 2 RED, plus a mobile stall in test 1. Sam's POST returned 200 but the fake cell never answered. It did not recur in runs 5 to 7.
  - Runs 2 to 4: port 4290 was held by another agent's stack, or the lock waiter was killed.
  - Runs 5 and 6: my own e2e assertions (see deviation 6).
- Screenshots (light and dark, 1440 / 390 / 360): `/Users/victor/.t3/userdata/attachments/ocw-35-screens/35-18/` with `0035-stage-step-*`, `0035-stage-card-*`, `0035-stage-drawer-*` (no footer) and `0035-stage-completion-*`.
- **Not run:** `pnpm verify` (coordinator rule), `pnpm guard` (left for the end of the phase), integration tests (none touched).

## Deviations from Plan

### Auto-fixed issues

1. **[Brief] Profile card toast on the stage.** 35-10 found that the card's "Profile saved." toast showed over the completion moment and repeated it. `profile-card.tsx` now skips only that plain toast while `[data-testid="onboarding-stage"]` is mounted. It matches the stage root, not `data-fog-stage`, which the hero shares. The rename toasts still show. TDD: 1 failing case first. File outside the plan's list. Commit c55f1815b.
2. **[Coordinator, debugger fix 1] First message before a reply.** `waiting` now also requires `view.echo === null`, so a stored, unanswered first message shows as the echo instead of "is getting ready". TDD. Commit fe7aae334.
3. **[Coordinator, debugger fix 2] /perfil re-run progress.** The interview's start is now the newest of the latest anchor and the owner's latest exact `/perfil` (`isProfileCommand`). `stageView` (window, answers, step) and `stageProgress` (new optional `meId`) both count from it, so the previous profile card no longer lifts the line to about 94%. TDD. Commit fe7aae334. D-20 (a re-run never locks the agent) is noted; this plan adds no lock.
4. **[Coordinator, language fix] Spanish anchor.** `isAnchor` uses `isOnboardingAnchorText` for both the title and the sentence, so "Conociéndote — …" starts the window. TDD. Commit 3c20d90c9.
5. **[Rule 1] Composer mount focus.** The composer's `autoFocus` effect ran when it became enabled and took focus from Exit (the RED above). It is replaced by the stage's one-time "focus is free" rule (§ 1.5). Part of commit 0e7a80f97.
6. **[Rule 1] e2e repeated-title case.** The fake cell's `ocw_ask` turn writes its own line ("Tool ocw_ask: Asked: …"), not `replyText`, so the lead never repeats the question there. The spec now checks the other case on the real card: a title that differs stays visible, and the card's accessible name is the question. The repeated case stays in the unit tests. Commits 601bf5712 and 0d02a7f3f.
7. **Static-markup tests read the panel.** The root's `data-state`, the progress and the drawer button now come from the live part's layout-effect report, which SSR tests can't see. The panel (`stage-panel`) carries `data-state` synchronously, so unit cases read the live state there. The frame-level progress and drawer cases render `StageFrame` directly. In e2e the root still carries every state (the completion case checks `data-state="completing"`).

## Known Stubs

None.

## Proposed text for the coordinator

- **docs/STATUS.md, phase 35 row:** "35-18: the stage has no skip (D-16); Exit goes to Team chat and keeps the interview running (D-17); one top bar across loading, live and error keeps focus on Exit; a question shown in the lead is shown once; the stage recognises the Spanish start card, counts a /perfil re-run from zero and shows a first unanswered message."
- **AGENTS.md:** no change needed. The "Agent section and agent chats" row already says nothing about a stage skip.

## Self-Check: PASSED

- Files exist: every path in key-files.
- Commits present: 087d8a3cb, 0e7a80f97, 601bf5712, fe7aae334, c55f1815b, 0d1acbf40, 3c20d90c9, 0d02a7f3f.
