---
phase: 35-onboarding-stage-and-guided-tour
plan: "04"
subsystem: web
status: complete
tags: [onboarding, stage, progress, css, motion, contrast, tour]
requires: []
provides:
  - "stage-model.ts: stageView, stageProgress, monotonic, leadSize, stageGuard, stageTransition, stageState, COMPLETION"
  - "stage-copy.ts: STAGE_COPY es/en, stageLanguage()"
  - "lib/tour-handover.ts: leaveTourHandover, takeTourHandover, shouldOfferTour, useTourHandover"
  - "globals.css: --fog-glow, --tour-scrim and the ocw-stage block"
affects: [35-06, 35-07, 35-10, tour plans]
tech-stack:
  added: []
  patterns: ["pure node-tested stage model", "one-shot in-memory zustand hand-over (composer-prefill pattern)", "marked CSS block with static motion proof"]
key-files:
  created:
    - apps/web/components/agent/onboarding/stage/stage-model.ts
    - apps/web/components/agent/onboarding/stage/stage-model.test.ts
    - apps/web/components/agent/onboarding/stage/stage-copy.ts
    - apps/web/components/agent/onboarding/stage/stage-motion.test.ts
    - apps/web/lib/tour-handover.ts
    - apps/web/lib/tour-handover.test.ts
  modified:
    - apps/web/app/globals.css
    - apps/web/components/agent/onboarding/fog-contrast.test.ts
decisions:
  - "The anchor is the platform-owned generic card titled ONBOARDING_ANCHOR_TEXT (or whose body starts with it); without an anchor in the loaded page the whole page is the interview window"
  - "stageProgress counts cards by the platform (authorKind system) or this agent; without agentId it takes the anchor's author, so another agent's or a user's card never sets a floor"
  - "The answers' share of a gap is capped at 0.98, so 0.8^n rounding to zero never reaches the next floor or 1"
  - "While the owner's answer waits (echo), the lead stays the question it answers (UI-SPEC § 1.4 muted lead), with no earlier lines or cards"
  - "stageGuard: undefined status (row not read) stays; done/skipped prefer conversationId then dmId; null prefers dmId then conversationId; else agentPath"
  - "shouldOfferTour needs me.tour strictly null (undefined = not loaded = no offer)"
  - "Placeholders stay as {agent}/{n}/{text} tokens filled by connectText from @ocw/contracts; the two 'Abrir el chat' rows share one key, openChat"
metrics:
  duration: "~35 min"
  completed: "2026-12-28"
actuals:
  tokens: 33000
  tasks: 2
  commits: 3
---

# Phase 35 Plan 04: Stage model, copy, tour hand-over and the ocw-stage block Summary

Pure, node-tested rules for the onboarding stage (one step after the owner's last message, an unlabelled progress number
from card facts only, routing guards and transitions), its ES/EN copy, a one-shot in-memory tour hand-over, and the
`ocw-stage` CSS block plus `--fog-glow` / `--tour-scrim`, proven transform/opacity-only, within budget and legible.

## What was built

- **`stage/stage-model.ts`**
  - `stageView(messages, { meId, agentId, status })` returns `{ current, lead, earlier, hiddenEarlier, cards, echo, history, waiting, ownerAnswers, progress }`.
  - It is generic over the caller's message type (`StageMessage` is a `Pick` of `Message`), so the stage gets real `Message`s back.
- **`stageProgress({ status, messages, ownerAnswers, agentId? })`**
  - Floors: connect 0.25, whatsapp 0.6, profile 0.9, counted since the latest anchor. Between floors the line moves by `floor + (next − floor) × min(1 − 0.8^n, 0.98)`.
  - It reaches 1 only at `done` and reads no message body.
  - `monotonic(prev, next)` is the clamp.
- **`leadSize`** chooses `display` only for a short lead: at most 200 visible characters with Markdown links counted by their text, at most two paragraphs, and no list, table, fence, heading or quote.
- **Routing and timings:** `stageGuard`, `stageTransition` (`complete` / `ended` / `skipped-here` / null), `stageState`, and `COMPLETION = { glowMs: 500, leaveAtMs: 300, replaceAtMs: 900 }`.
- **`stage/stage-copy.ts`:** `STAGE_COPY.es/en` holds every row of the UI-SPEC "Stage" and "Strip and chat" tables. `stageLanguage()` uses `connectLanguage(navigator.language)`.
- **`lib/tour-handover.ts`**
  - Zustand, viewer- and conversation-bound, taken once, expires after 120 s.
  - It never touches a URL or storage (negative grep is empty).
  - `shouldOfferTour` is true only for running → done with `tour === null`.
- **`globals.css`**
  - The two tokens sit in `:root` / `.dark` after `--fog-band`.
  - The `ocw-stage` block (1,059 of 1,228 bytes) is at the end of the file. It holds the `ocw-stage-in` and `ocw-stage-glow` keyframes, the glow layer, the settle pause, the settled glow, `[data-leaving]` reusing `ocw-fog-out`, reduced motion, and print/forced-colours hiding.

## TDD record

- Task 1 RED: the two new test files failed to import (modules missing). GREEN: 33/33 after the implementation. One fixture fix happened along the way: the test now orders fixtures by array position, because `anchor()` built after other messages had a higher seq.
- Task 2 RED: 11 contrast rows failed (tokens undeclared) and `stage-motion.test.ts` failed (no block). GREEN: all pass.
- Final focused run: `vitest run apps/web/components/agent/onboarding apps/web/lib/tour-handover.test.ts` gives **9 files, 148 tests passed**. `@ocw/web` typecheck has 0 errors. Biome is clean on every touched file.
- Tracer gate: `<verify>` re-run end to end after Task 1 and passed; then expanded.

## Acceptance checks

- Diffing the fog block against HEAD prints nothing (byte-identical).
- `git diff --stat` on `fog-motion.test.ts` and `fog-background.test.tsx` prints nothing.
- The "same value with other text" `stageProgress` case exists and passes ("Step 8 of 9 · 95% done" in every body).

## Deviations from Plan

1. **[Rule 2 - Correctness] `stageProgress` takes an optional `agentId`, and otherwise uses the anchor's author.** The plan's signature has no agent, but it requires that only cards by the platform or this agent count. `stageView` passes `agentId`.
2. **Block placement:** the coordinator asked for the `ocw-stage` block at the end of `globals.css` in its own section, which satisfies the plan's "after `ocw-fog:end`". The test asserts that it comes after the fog block, not that it comes right after it.

Otherwise the plan ran as written. STATE.md and ROADMAP.md were not touched (shared-tree rule).

## Hand-offs to later plans (06, 07, 10, tour)

- Use `stageView(...).progress` through `monotonic` with a ref holding the highest value shown, and render it as `scaleX(p)`.
- During echo, `lead` is the question being answered; render it muted while typing. `cards` and `earlier` are empty then.
- Fill placeholders with `connectText(STAGE_COPY[lang].typing, { agent })` (from `@ocw/contracts`).
- `stageGuard` returns `{ kind: "stay" }` while the row is undefined (loading). Pass `notFound` from the 404.
- Call `leaveTourHandover({ viewer: me.id, conversationId })` only when `shouldOfferTour({ before, after, tour: me.tour })`. The chat calls `takeTourHandover` on first paint, then starts the tour 600 ms later.
- CSS: the stage root needs `class="ocw-stage"`, `data-phase="drift|settle"` and `data-leaving` at `COMPLETION.leaveAtMs`, with a `<div class="ocw-stage__glow" aria-hidden>`. Steps use `motion-safe:animate-[ocw-stage-in_500ms_ease-out_both]`.

## Known Stubs

None.

## Threat Flags

None. The model reads no text for progress (T-35-04-01), and the hand-over stays in memory and expires (T-35-04-02). The CSS is transform/opacity only and reduced motion turns it off (T-35-04-03).

## Commits

- `5f7d4f21a` feat(web): stage model, copy and tour hand-over for the onboarding stage (35-04)
- `3b07bf778` feat(web): fog-glow and tour-scrim tokens and the ocw-stage motion block (35-04)

## Self-Check: PASSED

- All six created files and both modified files exist.
- Commits 5f7d4f21a and 3b07bf778 are in `git log`.
