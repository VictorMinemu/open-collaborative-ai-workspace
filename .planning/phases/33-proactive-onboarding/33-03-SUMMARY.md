---
phase: 33-proactive-onboarding
plan: "03"
subsystem: ui
tags: [css, fog, onboarding, tokens, contrast, motion, react]
status: complete

requires: []
provides:
  - "--fog-indigo/violet/blue/warm/panel/subtle tokens in :root and .dark (UI-SPEC § 2.1 values)"
  - "the marked .ocw-fog block in globals.css (box, layers, clouds, subtle variant, motion off, leaving, reduced motion, forced colors/print, .ocw-fog-orb, reduced transparency, [data-fog-stage] glass override)"
  - "FogBackground({ variant, motion, leaving, className }), hook-free and server-safe"
  - "fog-contrast.test.ts: UI-SPEC § 2.5 recomputed from the tokens"
  - "fog-motion.test.ts: static transform/opacity-only and no-filter proof over the marked block"
affects: [33-04 orb, 33-07 hero fog stage, 33-08 subtle tray fog, 33-11 runtime trace]

actuals:
  tokens: 7230
  tasks: 2
  commits: 3

tech-stack:
  added: []
  patterns:
    - "Marked CSS block (/* ocw-fog:start */ … /* ocw-fog:end */) with a byte budget and a static property proof"
    - "Contrast proofs parse globals.css tokens and composite in gamma sRGB, printing measured ratios"

key-files:
  created:
    - apps/web/components/agent/onboarding/fog-background.tsx
    - apps/web/components/agent/onboarding/fog-background.test.tsx
    - apps/web/components/agent/onboarding/fog-contrast.test.ts
    - apps/web/components/agent/onboarding/fog-motion.test.ts
  modified:
    - apps/web/app/globals.css

key-decisions:
  - "Phase 33-03: [data-fog-stage] .glass-primary drops backdrop-filter so the CTA never re-blurs the moving fog each frame; the glass rim and fill stay (UI-SPEC § 2.4 budget wins over the utility)."
  - "Phase 33-03: data-motion=off pauses only the cloud layers; the box gets animation:none (a paused ocw-fog-in with fill both would hold a fog mounted as off, e.g. the cap variant, at opacity 0)."
  - "Phase 33-03: cloud falloff is var(--c) → 80% of it at 55% → transparent (UI-SPEC said 55% at 45%) for a fuller, less washed-out cloud; core alpha, and so every contrast ratio, is unchanged."

patterns-established:
  - "Fog motion contract: every @keyframes in the fog block animates transform (clouds) or opacity (box) only; enforced by fog-motion.test.ts with negative controls."

requirements-completed: ["PON-02"]

coverage:
  - id: D1
    description: "FogBackground markup: hero four clouds, subtle three, motion off, leaving, merged class, aria-hidden, no text"
    requirement: "PON-02"
    verification:
      - kind: unit
        ref: "apps/web/components/agent/onboarding/fog-background.test.tsx"
        status: pass
  - id: D2
    description: "--fog-* tokens in both themes and the marked fog block within 3,072 bytes"
    requirement: "PON-02"
    verification:
      - kind: unit
        ref: "apps/web/components/agent/onboarding/fog-background.test.tsx#stays within the 3 KB budget"
        status: pass
  - id: D3
    description: "Contrast proof from the tokens (panel, CTA, subtle fog, O1 control)"
    requirement: "PON-02"
    verification:
      - kind: unit
        ref: "apps/web/components/agent/onboarding/fog-contrast.test.ts"
        status: pass
  - id: D4
    description: "Transform/opacity-only and no filter/blend/backdrop-blur proof over the fog block"
    requirement: "PON-02"
    verification:
      - kind: unit
        ref: "apps/web/components/agent/onboarding/fog-motion.test.ts"
        status: pass

duration: 11min
completed: 2026-12-28
---

# Phase 33 Plan 03: The fog background Summary

**CSS-only colour fog: `--fog-*` tokens in both themes, a 3,065-byte marked `.ocw-fog` block with transform-only drift, a hook-free `FogBackground`, and two pure proofs (contrast from the tokens, transform/opacity-only from the CSS).**

## Performance

- **Duration:** about 11 min
- **Started:** 2026-12-28T17:11:30Z
- **Completed:** 2026-12-28T17:22:30Z
- **Tasks:** 2
- **Files modified:** 5 (1 modified, 4 created)

## Accomplishments

- `FogBackground` renders `div.ocw-fog` (`aria-hidden`, `data-testid="fog-background"`, `data-variant`, `data-motion`, optional `data-leaving`) with four `ocw-fog__layer` clouds (indigo, violet, blue, warm) for the hero and three for the subtle variant. It has no hooks, timers, canvas or `"use client"`.
- The clouds are radial gradients of `var(--c)` with no blur filter and no blend mode. They drift on 32/38/26/22 s alternate loops with negative delays, and the box fades in once over 1.2 s. `data-motion="off"` freezes the clouds in place, reduced motion renders the static frame, and forced colors and print hide the fog. `.ocw-fog-orb` is the static four-token orb plan 04 uses.
- Light and dark use the same hues through the `--fog-*` tokens. The values follow UI-SPEC § 2.1 exactly, and `--fog-panel` becomes opaque under `prefers-reduced-transparency`.
- The contrast proof reproduces UI-SPEC § 2.5 from the parsed tokens. The motion proof walks the marked block with a brace-matching scanner and checks itself against negative controls.

## Measured numbers

**Fog block:** 3,065 bytes, under the 3,072-byte budget. The CSS added to `globals.css` in total is 4,094 bytes: 12 token lines plus 2 comments (about 1,030 bytes), then the block. UI-SPEC § 2.4's "≤ 3 KB incl. tokens" line is therefore exceeded by the tokens. The plan's enforced budget (the marked block) is met.

**Contrast:** worst composite, measured by `fog-contrast.test.ts` from the committed tokens:

| Text on | Light | Dark | Requirement |
|---------|-------|------|-------------|
| `--foreground` on 80 % panel over the worst hero fog | 15.78:1 | 15.67:1 | ≥ 4.5 |
| `--muted-foreground` on panel | 4.92:1 | 6.10:1 | ≥ 4.5 |
| `--primary-text` on panel | 5.33:1 | 4.97:1 | ≥ 4.5 |
| `--primary-foreground` on flat `--primary` (CTA) | 5.73:1 | 4.70:1 | ≥ 4.5 |
| `--muted-foreground` on subtle fog (no panel) | 4.66:1 | 5.52:1 | ≥ 4.5 |
| `--muted-foreground` straight on hero fog (O1 control) | 2.91:1 | 2.94:1 | < 4.5 in at least one theme |

These match UI-SPEC § 2.5 to two decimals, except the light CTA (5.73 here, 5.99 in the spec) and foreground (15.78/15.67 here, 15.04/14.83 in the spec). Both are above threshold, so no `--fog-*` alpha needed lowering.

**Visual check:** I rendered the real tokens and block in Chromium (Playwright, scratch page, motion off) in light and dark. Dark reads as deep indigo/violet/teal/amber clouds. Light first looked pale, so I gave the gradient a fuller mid stop (next section). Light now shows lavender, violet, sky and peach clouds around the panel, with soft edges.

## Task Commits

1. **Task 1: the --fog-* tokens, the .ocw-fog block and FogBackground.** `15bb7392a` (feat). The RED run was observed first: `fog-background.test.tsx` failed on the missing `./fog-background` module before the component and CSS existed.
2. **Task 2: the contrast and motion-property proofs.** `b2e885c69` (test). These are proofs over CSS that already existed (Task 1), so there was no RED phase against missing code. Non-vacuity comes from the negative controls (a `left` keyframe, `filter: blur`, `mix-blend-mode`, a non-none `backdrop-filter`, an unknown or `var()` animation, a `width` transition, a nested rule) and the O1 control.
3. **Visual tuning of the cloud falloff:** `ecf9bbfda` (feat).

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] A paused fade-in hid a fog mounted with motion off**
- **Found during:** Task 1
- **Issue:** UI-SPEC § 2.3 sets `animation-play-state: paused` on the box as well as the layers. A box mounted with `data-motion="off"` (the `cap`, `denied` and `off` hero variants) would then hold `ocw-fog-in` at its first frame (opacity 0, `fill-mode: both`), so the fog would never show.
- **Fix:** `.ocw-fog[data-motion="off"] { animation: none }` renders the box at once with no fade-in, which is UI-SPEC's "static first frame, no fade-in". The layers keep `animation-play-state: paused`, so a switch from on to off freezes the clouds in place. `[data-leaving]` comes later in the cascade and still wins.
- **Files modified:** apps/web/app/globals.css
- **Commit:** 15bb7392a

**2. [Budget] Changes to fit 3,072 bytes under Biome's formatting (line width 110, quoted attribute values)**
- Hero cloud selectors are `[data-cloud="…"]`, not `.ocw-fog [data-cloud="…"]`. Only fog layers carry `data-cloud`, and the subtle overrides keep higher specificity. Because of this, `fog-motion.test.ts` applies the filter, blend and backdrop checks to every rule in the block, not only to selectors containing `.ocw-fog`. That is stricter than the plan.
- `overflow: hidden` and `isolation: isolate` are dropped from `.ocw-fog`. `contain: strict` already clips through paint containment and creates the stacking context.
- `ocw-fog-a`, `ocw-fog-d` and `ocw-fog-out` omit their identity `from` step (equal to the computed `none` transform and opacity 1). `ocw-fog-b` and `ocw-fog-c` write `translate(0)`.
- `print` and `forced-colors: active` share one `@media` rule.
- **Commit:** 15bb7392a

**3. [Design bar] Fuller cloud falloff**
- The UI-SPEC § 2.2 gradient is `var(--c) 0%, 55 % mix at 45 %, transparent`. The committed one is `var(--c), 80 % mix at 55 %, transparent`. The worst-case composites use the core alpha, so the contrast proof is unaffected (re-run: 13/13). The token alphas stay at UI-SPEC values, because light muted on the subtle fog (4.66:1) leaves no room to raise them.
- **Commit:** ecf9bbfda

None of this needed a Rule 4 decision.

## Known Stubs

None. `FogBackground` is not mounted yet; plans 07 (hero) and 08 (tray) own the mounts.

## Threat Flags

None. The plan adds static CSS and a decorative component, with no data, input or network.

## Verification

- `pnpm exec vitest run` on the three fog test files: 3 files, 29 tests passed.
- `pnpm exec biome check` on globals.css and the four fog files: clean.
- `pnpm lint`: exit 0. It reports 77 warnings and 2,722 infos, all pre-existing and none in this plan's files.
- `pnpm --filter @ocw/web typecheck`: no errors in this plan's files. The first run showed TS2305 errors only in `onboarding-hero.test.tsx`, which is 33-04's in-progress RED test; the later run was clean.
- Acceptance greps: `--fog-panel:` appears twice, both markers are present, and `fog-background.tsx` contains no `use client`, `useState` or `useEffect`.
- Not run: `pnpm verify`, which belongs to the orchestrator's combined-tree run, and plan 11's runtime Performance trace.

## Self-Check: PASSED

- FOUND: apps/web/components/agent/onboarding/fog-background.tsx
- FOUND: apps/web/components/agent/onboarding/fog-background.test.tsx
- FOUND: apps/web/components/agent/onboarding/fog-contrast.test.ts
- FOUND: apps/web/components/agent/onboarding/fog-motion.test.ts
- FOUND: commits 15bb7392a, b2e885c69, ecf9bbfda
