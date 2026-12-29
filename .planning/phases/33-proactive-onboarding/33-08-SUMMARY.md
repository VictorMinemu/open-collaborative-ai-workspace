---
phase: 33-proactive-onboarding
plan: "08"
subsystem: ui
tags: [fog, onboarding, chat-tray, motion, react]
status: complete

requires:
  - phase: 33-03
    provides: "FogBackground({ variant, motion, leaving, className }) and the .ocw-fog CSS block"
provides:
  - "tray-fog.ts: TRAY_FOG_FADE_MS = 600, TrayFogPhase, trayFogStep (pure), useTrayFog(active)"
  - "privateBotChatParts().trayFog, true exactly when interviewStripFor returns running for this conversation"
  - "DirectChatBody trayFog prop: subtle FogBackground behind the tray (relative isolate z-30, absolute inset-0 -z-10)"
affects: [33-10 e2e for the tray fog, 33-11 runtime trace]

actuals:
  tokens: 7850
  tasks: 2
  commits: 2

tech-stack:
  added: []
  patterns:
    - "Fade-out state as a pure step plus a hook that adjusts state while rendering and keeps the node mounted for one CSS fade"

key-files:
  created:
    - apps/web/components/agent/onboarding/tray-fog.ts
    - apps/web/components/agent/onboarding/tray-fog.test.tsx
  modified:
    - apps/web/components/chat/private-bot-chat-view.tsx
    - apps/web/components/chat/private-bot-chat-view.test.tsx

key-decisions:
  - "Phase 33-08: the fogged tray is z-30, not the plan's z-10. Jump to latest sits at z-20, so z-10 would have put the in-tray mention and slash menus (z-30) under it. The drop overlay (z-30, later in the DOM) still covers the tray."
  - "Phase 33-08: useTrayFog stores the whole step and applies trayFogStep while rendering, so the 600 ms timer belongs to the stored step and is not cleared by the following leaving → leaving render."

patterns-established:
  - "Tray fog: mounted only while the phase is not off; with the phase off the tray's classes and children are byte-identical to before."

requirements-completed: ["PON-02"]

coverage:
  - id: D1
    description: "trayFogStep transition table, TRAY_FOG_FADE_MS = 600, useTrayFog first render"
    requirement: "PON-02"
    verification:
      - kind: unit
        ref: "apps/web/components/agent/onboarding/tray-fog.test.tsx"
        status: pass
  - id: D2
    description: "trayFog only for the personal agent's running interview in this conversation; false for offer, other chat, done, skipped, loading, team bot, turned off, archived DM"
    requirement: "PON-02"
    verification:
      - kind: unit
        ref: "apps/web/components/chat/private-bot-chat-view.test.tsx#trayFog: only while the interview runs in this conversation"
        status: pass
  - id: D3
    description: "Fog visible in the running interview's tray and gone 600 ms after it stops"
    requirement: "PON-02"
    verification:
      - kind: e2e
        ref: "plan 33-10"
        status: pending

duration: 9min
completed: 2026-12-28
---

# Phase 33 Plan 08: The subtle fog in the agent chat tray Summary

**The agent chat's tray shows the subtle `FogBackground` only while this conversation's interview is `running`, fades it out over 600 ms (at once under reduced motion), and leaves every other tray untouched.**

## Performance

- **Duration:** about 9 min
- **Tasks:** 2
- **Files modified:** 4 (2 created, 2 modified)

## Accomplishments

- `tray-fog.ts` (client, no JSX) has `TRAY_FOG_FADE_MS = 600`, `TrayFogPhase` (`off`, `on`, `leaving`), the pure `trayFogStep(phase, active, reduced)` and `useTrayFog(active)`. The hook reads `prefers-reduced-motion` through `useMediaQuery`. It starts at `on` when active, so the fog mounts with the tray. It sets one timeout to `off` only when a step reports `settleAfter`, and clears that timeout if the interview runs again or the component unmounts. The fade itself is the CSS `data-leaving` from plan 03.
- `privateBotChatParts` returns `trayFog: strip === "running"`. The same rule that shows the running strip drives the fog, so it never appears for the offer, another chat of the agent, a team bot, a turned-off agent or a system-archived DM.
- `DirectChatBody` takes an optional `trayFog` prop. While the phase is not `off`, the tray adds `relative isolate z-30` and its first child is `<FogBackground variant="subtle" leaving={…} className="absolute inset-0 -z-10" />`. When the phase is `off`, the tray's classes and children are exactly as before. `PrivateBotChatView` passes `parts.trayFog`. No other surface passes the prop.

## Task Commits

1. **Task 1: the tray fog's fade state.** `9b0084445` (feat). RED was observed first: `tray-fog.test.tsx` failed to import the missing `./tray-fog` module. GREEN: 7/7.
2. **Task 2: the tray shows the subtle fog only while this chat's interview runs.** `e44eb35bf` (feat). RED was observed first: the new `trayFog` case failed with `expected undefined to be true` (18 others passed). GREEN: 19/19.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] The tray's stacking level is z-30, not z-10**
- **Found during:** Task 2
- **Issue:** The plan's `relative isolate z-10` assumed z-10 would keep the in-tray menus above the message list. `JumpToLatest` is `absolute z-20` in the message area, though. The mention and slash menus (`absolute bottom-full z-30`, not portaled) would be confined to the tray's z-10 context and render under "Jump to latest" wherever they overlap. Before this change they were above it.
- **Fix:** The tray uses `z-30`, the level its menus already had. The drop overlay (`z-30`, later in the DOM inside `DropZone`) still paints over the tray. Without the fog the tray has no z-index at all, as before.
- **Files modified:** apps/web/components/chat/private-bot-chat-view.tsx
- **Commit:** e44eb35bf

**2. [Detail] Reduced motion during a fade removes the fog at once**
- `trayFogStep("leaving", false, true)` returns `off`. The plan's table covers only `leaving` + inactive without reduced motion, which stays `leaving` with no new timer. This added case is in the test.

## Known Stubs

None.

## Threat Flags

None. This is a presentational change driven by the existing onboarding query. T-33-08-01 is covered by the `trayFog` cases for team bots, other chats, turned-off agents and archived DMs.

## Verification

- `pnpm exec vitest run` on `tray-fog.test.tsx`, `private-bot-chat-view.test.tsx`, `components/agent/onboarding` and `composer-queue.test.tsx`: 8 files, 100 tests passed.
- Callers of the view (`skill-chat-wiring`, `private-bot-chat-view`, `dm-view`, `right-dock`, `agent-window`): 5 files, 118 tests passed.
- `pnpm --filter @ocw/web typecheck`: clean.
- `pnpm exec biome check` on the changed files and the onboarding folder: clean.
- Acceptance greps: `export const TRAY_FOG_FADE_MS = 600` and `prefers-reduced-motion` are in `tray-fog.ts`. `trayFog` appears in the parts type and value, the prop and the pass-through. `variant="subtle"` appears once. `git diff --stat` on `composer.tsx` and `interview-strip.tsx` is empty.
- Not run here: the hook's timer in a live DOM, since `apps/web` has no DOM test environment. The tray fog e2e belongs to plan 10, the Performance trace to plan 11, and the combined-tree `pnpm verify` to the orchestrator.

## Self-Check: PASSED

- FOUND: apps/web/components/agent/onboarding/tray-fog.ts
- FOUND: apps/web/components/agent/onboarding/tray-fog.test.tsx
- FOUND: commits 9b0084445, e44eb35bf
