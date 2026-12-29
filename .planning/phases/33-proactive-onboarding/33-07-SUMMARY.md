---
phase: 33-proactive-onboarding
plan: "07"
subsystem: web
status: complete
tags: [onboarding, hero, fog, today, agent, i18n]
requires:
  - "33-03 FogBackground and the [data-fog-stage] glass override"
  - "33-04 OnboardingPanel, NoAgent, HeroStatus, readHeroLater / writeHeroLater"
provides:
  - "AgentHome as the fog stage (data-fog-stage, hero fog behind Today, motion off for cap/denied/off)"
  - "createStatus({ pending, error }) -> HeroStatus"
  - "Today's noAgent prop: OnboardingPanel around the existing blocks, 7-day compact memory, typed path on the same start"
affects: ["33-11 (visual and runtime checks of the hero)"]
tech-stack:
  added: []
  patterns:
    - "Props-only data hand-off: AgentHome passes case/status/start, Today speaks every word through say"
    - "Empty live region inside a flex gap cancels the gap with -mt-6 until a line arrives (has-[>div:not(:empty)]:mt-0), so the aria-live log stays mounted"
key-files:
  created:
    - apps/web/components/agent/agent-empty-state.test.tsx
    - apps/web/components/agent/today/today-onboarding.test.tsx
  modified:
    - apps/web/components/agent/agent-empty-state.tsx
    - apps/web/components/agent/today/today.tsx
decisions:
  - "The success toast uses the say the hero passes to start, so it follows the person's language (Nova está listo. Empezamos en el chat.)"
  - "Only network failures (ApiRequestError.isNetwork) read as offline; a refused create (cap, 403) never becomes a status, it switches the case through createRefusal"
  - "The dialogue log stays mounted inside the panel (no display:none on an aria-live region); its empty state cancels the panel gap instead"
metrics:
  duration: "~20 min"
  completed: 2026-12-28
actuals:
  tokens: 7700
  tasks: 2
  commits: 4
---

# Phase 33 Plan 07: The hero wired into /agent Summary

With no personal agent, `/agent` is now a fog stage. The hero fog drifts behind Today, and Today renders the onboarding
panel around its existing blocks. One press on "Preparar mi Alter" creates the agent, shows a bilingual toast and opens
its chat. The typed "crea mi agente" path keeps its confirmation, and Today with an agent renders as it did before.

## What was built

- **`AgentHome`** (`agent-empty-state.tsx`):
  - The root is `data-fog-stage`, `relative isolate overflow-hidden` (existing classes kept). Its first child is
    `FogBackground variant="hero"` with `absolute inset-0 -z-10`. Motion is `on` for `create` and `off` for cap,
    denied and off.
  - The English-only `COPY` table and both status paragraphs are gone.
  - `createStatus` maps the create call to creating, offline (network), failed or idle.
  - `run(say)` keeps the same refetch and invalidate calls, `createRefusal` and `setRefused`, and toasts
    `say("{name} está listo. Empezamos en el chat.", "{name} is ready. Let's start in the chat.")`.
  - Permissions still pending render `SectionSkeleton` with no fog. `AgentUnavailable`, `AgentLoadError` and
    `SectionSkeleton` are untouched.
- **`Today` / `Desk`** (`today/today.tsx`):
  - `noAgent?: NoAgent` replaces `createPersonal` and `unavailable`. `AgentHome` was their only caller (checked with
    grep).
  - With `noAgent`, `OnboardingPanel` replaces the avatar and greeting. Its children are the existing blocks in their
    order (inbox status or request detail, assistance panel, approvals link, follow-ups) followed by the `role="log"`
    dialogue. The old yes/no paragraph and the `unavailable` line are deleted.
  - The "¿Qué quieres resolver hoy?" line now checks `!noAgent`.
  - "Ahora no" writes `writeHeroLater` for the existing scope, collapses the panel and moves focus to the compact
    link in an effect after the re-render. `collapsed` is initialised from `readHeroLater` over guarded storage.
  - The typed create regex and its "¿Lo creo?" confirmation are unchanged. The trigger is now gated on
    `noAgent?.case === "create"`, and the confirm calls `noAgent.start(speak)`.
  - In `noAgent` mode the column padding is `px-4 py-8 sm:px-7 sm:py-10` and the composer bar is `bg-transparent`.
    With an agent the class strings are the original ones (the test asserts the exact column class).

## TDD evidence

- Task 1 RED `b1c0bf382`: 7 failed, 1 passed (the skeleton case). The failures were a missing `noAgent` and a missing
  `createStatus`. GREEN `4133f9d0a`: 8/8.
- Task 2 RED `7cbf5b262`: the 4 new no-agent cases failed, and the with-agent guard passed before the change, as a
  regression guard should. GREEN `cb741ec6e`: 5/5.

## Verification

- `vitest run` on `today-onboarding.test.tsx`, `agent-empty-state.test.tsx` and `components/agent/onboarding`: 8 files, 92
  tests passed.
- `vitest run apps/web/components/agent`: 75 files, 906 tests passed (no regression in the section).
- `pnpm --filter @ocw/web typecheck`: 0 errors.
- `biome check apps/web/components/agent`: 0 errors. The 86 infos are pre-existing.
- Tailwind 4.3.3 `compile().build()` confirmed that `-mt-6`, `empty:hidden` and `has-[>div:not(:empty)]:mt-0` generate
  CSS.
- Acceptance greps:
  - The old English strings are absent from `agent-empty-state.tsx`.
  - `data-fog-stage`, `FogBackground` and `noAgent` are present.
  - The three other exports remain.
  - The old Spanish prompts, `createPersonal` and `unavailable?:` are absent from `today.tsx`.
  - "¿Lo creo?" is still present.
  - `OnboardingPanel`, `readHeroLater` and `writeHeroLater` are wired.
- Not run: `pnpm verify` (the orchestrator's combined-tree run) and the visual checks at 360 px, which belong to plan 11.

## Deviations from Plan

**1. [Rule 3 - Blocking] A temporary bridge in `today.tsx` inside the Task 1 commit**
- Task 1's typecheck needs `Today` to accept `noAgent`. Commit `4133f9d0a` therefore also added the prop and a
  three-line bridge onto the old `createPersonal` path. Task 2 (`cb741ec6e`) replaced the bridge. Both files belong to
  this plan.

**2. [Design] The empty log cancels the panel's gap**
- Inside the panel's `gap-6` column, an empty `role="log"` would add 24 px under the actions. Hiding it with
  `display:none` would break the first aria-live announcement. In `noAgent` mode the log gets
  `-mt-6 has-[>div:not(:empty)]:mt-0`, and the blocks wrapper is `empty:hidden`. The with-agent class string is
  unchanged.

**3. Test harness:** the refusal path is checked by spying on `createRefusal`, because a static render cannot observe
the state change. The case switch itself is `agentEmptyCase`, which already has tests, and the panel's cap and denied
variants are covered in plan 04.

## Known Stubs

None.

## Threat Flags

None. The create call, its cap and its permission are still decided and audited by the API. The CTA is disabled while
creating (T-33-07-02, via plan 04's `creating` status). The panel shows only the viewer's first name and Today's existing
blocks, which are scoped to the viewer.

## Commits

- `b1c0bf382` test(web): add failing tests for the AgentHome fog stage and one-tap start (33-07)
- `4133f9d0a` feat(web): the no-agent Agent pane is a fog stage with one-tap start (33-07)
- `7cbf5b262` test(web): add failing tests for Today's onboarding panel and the with-agent guard (33-07)
- `cb741ec6e` feat(web): Today renders the onboarding panel around its blocks with no agent (33-07)

## Self-Check: PASSED

- FOUND: apps/web/components/agent/agent-empty-state.tsx, agent-empty-state.test.tsx
- FOUND: apps/web/components/agent/today/today.tsx, today-onboarding.test.tsx
- FOUND commits: b1c0bf382, 4133f9d0a, 7cbf5b262, cb741ec6e
