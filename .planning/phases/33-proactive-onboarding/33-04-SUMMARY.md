---
phase: 33-proactive-onboarding
plan: "04"
subsystem: web
status: complete
tags: [onboarding, hero, agent, i18n, ui]
requires: []
provides:
  - "OnboardingPanel, FogOrb, HeroStatus, NoAgent (the AgentHome -> Today contract for plan 07)"
  - "HERO_LATER_DAYS, heroLaterKey, readHeroLater, writeHeroLater (the 7-day 'Ahora no' memory)"
affects: ["33-07 (wires the panel into Today / AgentHome)"]
tech-stack:
  added: []
  patterns:
    - "Props-only bilingual component: every word through Say (O4)"
    - "Base UI focusableWhenDisabled on the CTA so focus stays on it while creating and after a failure"
    - "Defensive storage read (try/catch, exact ISO round-trip, safe default)"
key-files:
  created:
    - apps/web/components/agent/onboarding/onboarding-hero.tsx
    - apps/web/components/agent/onboarding/onboarding-hero.test.tsx
  modified: []
decisions:
  - "The CTA and the compact link use Base UI focusableWhenDisabled: the button stays focusable (aria-disabled) while creating, so after a failure focus is still on it, as UI-SPEC Accessibility asks."
  - "readHeroLater accepts only the exact ISO string writeHeroLater stores (Date round-trip); any other value reads as 'show the full hero'."
  - "The actions row animates in with delay-100 fill-mode-both so it stays hidden during the delay instead of flashing."
  - "Reduced transparency is left to plan 03's --fog-panel override in globals.css (no duplicate utility here)."
metrics:
  duration: "~25 min"
  completed: 2026-12-28
actuals:
  tokens: 8100
  tasks: 2
  commits: 4
---

# Phase 33 Plan 04: Onboarding hero panel Summary

A props-only, bilingual onboarding hero (`OnboardingPanel` + `FogOrb`) that renders the create, creating, failed,
offline, cap, denied and off variants plus the compact and open-request forms, with a failure-safe 7-day "Ahora no"
memory per organization × person.

## What was built

- `OnboardingPanel({ say, first, noAgent, collapsed, hasRequest, onLater, compactRef, children })`:
  - `section[data-testid=onboarding-hero][data-case][aria-label="Preparar tu Alter" | "Set up your Alter"]` around the
    fog panel (`rounded-3xl border-white/60 bg-(--fog-panel) shadow-(--shadow-raised) p-4 sm:p-6 lg:p-8`, no backdrop,
    tw-animate-css enter with `motion-reduce:animate-none`).
  - Full create: orb, greeting (today.tsx's classes verbatim), two promise lines, `glass-primary` CTA with trailing
    `ArrowRight`, ghost "Ahora no"; stacked full width < 640 (CTA `h-12`), a wrapping row from `sm` (CTA `h-11`),
    "Ahora no" `max-lg:h-11 lg:h-9`.
  - Creating: CTA disabled (still focusable) with Spinner + "Preparando tu Alter…", `aria-busy` row, one `role=status`
    line. Failed / offline: `role=alert` in `text-destructive` under the actions, CTA enabled.
  - cap / denied: orb, greeting, sentence, no buttons. off: no orb.
  - Collapsed: greeting, compact line, `variant=link` "Preparar mi Alter" (`max-lg:h-11`, `compactRef` attached), then
    `children`. With an open request: greeting, `children` (request first), then the request-variant line and link.
  - `start` is called as `noAgent.start(say)` so the success toast can speak the person's language.
- Memory: `HERO_LATER_DAYS = 7`, key `ocw.onboardingHero.later/{orgId}/{userId}`; read is true from the stored time
  through exactly 7 days, false at 7 days + 1 ms, for missing / malformed / future values, and when storage throws.

## TDD evidence

- Task 1 RED: `ede05a970` (suite failed: `./onboarding-hero` did not exist). GREEN: `20f712edb`, 13/13.
- Task 2 RED: `514ccf3d4` (13 failing: no compact control, helpers missing). GREEN: `063b4542c`, 27/27.

## Verification

- `pnpm exec vitest run apps/web/components/agent/onboarding/onboarding-hero.test.tsx`: 27 passed.
- `pnpm --filter @ocw/web typecheck`: clean. `biome check` on both files: clean.
- Acceptance greps: no `Sparkles` / `backdrop-blur`; 16 `say(` calls; all four test ids present; `ocw.onboardingHero.later`
  and `HERO_LATER_DAYS = 7` present; edge cases named ("exactly 7 days", "7 days plus 1 ms", "store throws").
- `ocw-fog-orb` and `--fog-panel` already exist in `globals.css` (plan 03), so the orb and panel surface resolve.

## Deviations from Plan

None in behaviour. Two test-harness corrections during GREEN (not product changes): the lucide `<svg>` attribute order
and the button's class list containing `disabled:` / `data-disabled:` variants made the first assertions match wrongly;
they now check the opening tag's real attributes (` disabled=""`, `aria-disabled="true"`, `data-disabled=""`).

## Known Stubs

None. The panel is not mounted yet by design: plan 07 wires it into Today / AgentHome.

## Commits

- `ede05a970` test(web): add failing tests for the onboarding hero panel (33-04)
- `20f712edb` feat(web): onboarding hero panel with create, status and blocked variants (33-04)
- `514ccf3d4` test(web): add failing tests for the compact hero and the 7-day Not now memory (33-04)
- `063b4542c` feat(web): compact hero, open-request form and the 7-day Not now memory (33-04)

## Self-Check: PASSED

- FOUND: apps/web/components/agent/onboarding/onboarding-hero.tsx
- FOUND: apps/web/components/agent/onboarding/onboarding-hero.test.tsx
- FOUND commits: ede05a970, 20f712edb, 514ccf3d4, 063b4542c
