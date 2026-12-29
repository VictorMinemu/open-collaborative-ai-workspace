---
phase: 33-proactive-onboarding
plan: "11"
subsystem: verification
status: complete
tags: [onboarding, hero, fog, e2e, playwright, verify, status]
requires:
  - "33-02, 33-05, 33-06, 33-10, 33-12 (the combined tree of plans 01 to 10 and 12)"
provides:
  - "Browser proof of phase 33 on desktop (1440) and mobile (390) against this tree's isolated stack"
  - "26 0033-* review screenshots outside the repository"
  - "Cached pnpm verify passing on the combined tree"
  - "docs/STATUS.md entry 33 Proactive onboarding linking ADR-0146"
affects: ["phase 33 verification (human visual review, performance trace, live interview)"]
tech-stack:
  added: []
  patterns:
    - "useToastClearance re-subscribes each commit when the node behind its ref is replaced (followElement)"
    - "A settled interview-strip act makes the composer autofocus on mount (composerAutoFocus)"
key-files:
  created:
    - apps/web/hooks/use-toast-clearance.test.ts
    - .planning/phases/33-proactive-onboarding/deferred-items.md
  modified:
    - apps/web/hooks/use-toast-clearance.ts
    - apps/web/components/chat/private-bot-chat-view.tsx
    - apps/web/components/chat/private-bot-chat-view.test.tsx
    - apps/web/components/agent/onboarding/onboarding-hero.tsx
    - apps/web/components/agent/onboarding/onboarding-hero.test.tsx
    - e2e/tests/agent-section.spec.ts
    - docs/STATUS.md
decisions:
  - "Specs run through scripts/e2e-isolated.sh, not docker compose up: the specs need the fake model, cell and sandboxd on loopback, which only the harness starts"
  - "chmu-agent runs separately on its protected 69xx loopback profile, which its fixtures require"
  - "The remount after the strip leaves is kept; focus and toast clearance are made robust to it instead of changing the work dialogue wiring"
  - "Four chmu-agent failures outside phase 33 are deferred to the 07.39 evidence owner (deferred-items.md)"
metrics:
  duration: "~2 h 35 min"
  completed: 2026-12-28
actuals:
  tokens: 2100
  tasks: 2
  commits: 6
---

# Phase 33 Plan 11: Local proof of proactive onboarding Summary

The phase's browser specs pass on desktop and phone against this tree's isolated stack. Three bugs the run exposed are
fixed at their root, the cached `pnpm verify` passes on the combined tree, and `docs/STATUS.md` records phase 33. The
visual review, the fog performance trace and a live-model interview still need a person.

## Results

**Browser specs** (`bash scripts/e2e-isolated.sh …`, own stack: compose project `ocw33onb`, ports block 38xx from
`pnpm ocw setup --ports 38 --project ocw33onb`, harness slot 1 on 3290/4290/4291/4292):

| Run | Tree | Result |
|-----|------|--------|
| proactive-onboarding, agent-section, onboarding, personal-bots | `feeed4bbc` (final code) | **54 passed, 0 failed, 1 skipped** (6.3 min) |
| per spec × project | | proactive-onboarding 7+7, onboarding 9+9, agent-section 10+9 (+1 skipped), personal-bots 1+1, setup 1 |
| chmu-agent (protected profile: web 6989, API 6990, fake 6991, storage 6992) | `feeed4bbc` | 15 passed, 4 failed (all outside phase 33, see Deferred Issues) |
| chmu-agent "create a personal agent, decline the interview" (the phase-33 scenario) | `feeed4bbc` | passed, desktop and mobile |

The one skip is the existing `test.skip(project !== "desktop")` of the agent-section tracer (bed0cd555), not new.
`e2e/proof/bots-real-cell.proof.ts` was not run (it needs a real cell), as planned.

**Static fog proofs:** `pnpm exec vitest run …/fog-motion.test.ts …/fog-contrast.test.ts` gave 2 files and 21 tests
passed. `fog-motion.test.ts` is the automated proof that the fog animates only transform and opacity and uses no
filter. Both files also ran inside `pnpm verify` (8 and 13 tests).

**Cached `pnpm verify`** (exit 0, on the tree with the STATUS entry uncommitted, then committed unchanged):

- `verify lint: ok (4.1 s)`: Biome checked 7,034 files, 0 errors and 77 warnings (all older than this plan).
- `verify typecheck: ok (20.3 s)`: Turbo, 14 successful, 2 cached.
- `verify guard: ok (52.7 s)`: semgrep, licenses, fields and codeowners all ok.
- `verify test: ok (2657 ran, 0 reused) (2513.8 s)`: 2,656 files passed and 1 skipped. 30,663 tests passed and 25
  skipped. Nothing was reused because this worktree had no prior cache (cold). It was never run with `--no-cache`.

## Screenshots (outside the repository)

Final set (26 files, tree `feeed4bbc`), in `/Users/victor/.t3/userdata/attachments/ocw-33-screens/`:

- Hero, light and dark: `0033-hero-1440.png`, `0033-hero-390.png`, `0033-hero-360-1440.png`, `0033-hero-360-390.png`,
  `0033-hero-768-1440.png`.
- Not now (compact): `0033-hero-later-1440.png`, `0033-hero-later-390.png`.
- Reduced motion: `0033-hero-reduced-1440.png`, `0033-hero-reduced-390.png`.
- Cap: `0033-hero-cap-1440.png`, `0033-hero-cap-390.png`.
- Interview tray fog: `0033-interview-fog-1440.png`, `0033-interview-fog-390.png`.
- Each of these also has a `-dark` variant.

The same folder holds the 07.23/07.26 review screens written by agent-section and onboarding (`0723-*`, `0726-*`).
Earlier sets are kept in the subfolders `run1-superseded/`, `run2-interrupted/` and `run3-before-toast-fix/`.

Visual review done here, by eye and by pixel sampling:

- 360, 390, 768 and 1440 px, light and dark: no overlap, no crop and no sideways scroll. The panel and its text are
  legible.
- The hero fog is a smooth gradient with no hard edges. For example, 246→255 over about 45 px at the top of 1440 light.
- The tray fog is faint, as the spec intends (`--fog-subtle` 0.2/0.3). Its side edges follow the tray box (a step of
  about 4 to 6 levels), which matches UI-SPEC § 3 ("covers exactly the tray"). A person should judge whether that is
  acceptable.
- One flaw was found and fixed: the compact "Set up my Alter" link sat 16 px in from its sentence at 390 (see
  Deviations 3).

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 1 - Bug] The composer lost the focus after the interview offer on phones**
- **Found during:** Task 1 (`onboarding.spec.ts:519` mobile, line 562 `composer toBeFocused`; its 7 serial followers
  were skipped).
- **Root cause:** Once the offer leaves, `PrivateBotChatView` passes `workDialogue`. `DirectChatBody` then returns
  `<Today embedded …>` instead of `renderChat(null)`, so the chat remounts. `onSettled` focused the old composer. The
  new one autofocuses only on desktop (`autoFocus={isDesktop}`). A focus trace showed focusin on the composer, then
  focusout 7 ms later, on a new element. The cause predates phase 33 (5a3e1aeca, 2026-12-24).
- **Fix:** `composerAutoFocus(autoFocus, settled)`: after a settled strip act, the composer autofocuses on mount. The
  unit test was red, then green.
- **Files:** `apps/web/components/chat/private-bot-chat-view.tsx`, `private-bot-chat-view.test.tsx`.
- **Commit:** f0a79a21f

**2. [Rule 1 - Bug] The skip toast covered the composer (toast clearance lost on remount)**
- **Found during:** Task 1 (`chmu-agent-setup.ts:47`, desktop 1024 and mobile 768: the composer was focused but
  `occluded`). Instrumentation showed that the element hit at the composer's center was the sonner toast `LI`.
- **Root cause:** The same remount. `useToastClearance` subscribed once, with `[ref, edge]`, and kept watching the
  detached tray. Its box fell to 0, so `--toast-clearance` became 0 and the toast dropped onto the composer.
- **Fix:** The pure `followElement` re-subscribes on every commit when the node behind the ref changes. Its unit test
  was red, then green. The scenario then passed on both projects, and `chmu-agent-permissions` on mobile, which had
  failed before, passed too.
- **Files:** `apps/web/hooks/use-toast-clearance.ts`, `use-toast-clearance.test.ts`.
- **Commit:** feeed4bbc

**3. [Rule 1 - Bug, visual] The hero's compact link was indented on phones**
- **Found during:** Task 1, while reviewing the screenshots (`0033-hero-later-390`).
- **Root cause:** The link variant's `px-0` loses to the default size's `px-4` in `buttonVariants`.
- **Fix:** `px-0` on the compact link only. The shared Button is untouched to limit the blast radius. A test asserts
  the rendered class. The fix stays within the UI-SPEC (`Button variant="link"`, `max-lg:h-11`).
- **Files:** `apps/web/components/agent/onboarding/onboarding-hero.tsx`, `onboarding-hero.test.tsx`.
- **Commit:** f5c007ec5

**4. [Rule 1 - Stale spec] The agent-section coordination tracer expected a canned desk reply**
- **Found during:** Task 1 (`agent-section.spec.ts:1013`, both projects, the "Oye, avisa a Nacho…" step).
- **Root cause:** Since c919b17c4 (2026-12-24, `.planning/debug/agent-led-conversations.md`), ordinary turns with an
  active agent go to the personal chat. The page went to `/agent/<id>/c/<new>`, and the spec still waited for the
  desk's "A quién te refieres | Avisaré".
- **Fix:** The spec now asserts the current behavior: the new chat route, the message in that chat and no canned reply.
  It also keeps the "no dialog" and "no sideways scroll" checks. No check was loosened. The removed "Cancela" step can
  no longer be reached by free text.
- **Files:** `e2e/tests/agent-section.spec.ts`.
- **Commit:** db935a6c3

**5. [Rule 3 - Blocking] The specs run through the e2e harness, not `docker compose up`**
- The specs need the fake model, cell, sandboxd and MCP on loopback, and only `scripts/e2e-isolated.sh` starts them. The
  harness runs on this tree's own compose project (`ocw33onb`, 38xx). No other project was stopped, nothing was run
  with `down -v`, and no testcontainers were removed.
- `chmu-agent` requires a separate profile on 69xx loopback ports (`chmuFixtures`), so it ran in its own invocation.

## Deferred Issues

Four `chmu-agent` scenarios still fail. None of them touches a file that phase 33 changed, and all four failed before
any 33-11 fix. Root-cause notes are in `.planning/phases/33-proactive-onboarding/deferred-items.md`:

- `chmu-agent-actions.ts` desktop: "Copy text" moved out of the ⋯ menu in f528500d3.
- `chmu-agent-permissions.ts` desktop: the PDF card's `p[title]`.
- `chmu-agent-records.ts` mobile: touch targets in the restore dialog.
- `chmu-agent-actions.ts` mobile: touch targets in the steer confirmation.

The specs date from 2026-12-19 and the product surfaces changed on 2026-12-24. They are left to the 07.39 evidence
owner.

## Pending human checks

1. **Visual review** of the 26 `0033-*` screenshots listed above: legibility, spacing and the look of the fog,
   especially how faint the tray fog is and its side edges.
2. **Runtime performance trace** (UI-SPEC § 2.4): a Chrome Performance trace of `/agent` at 360 × 640 with 4× CPU
   throttling, 6 s after mount. It must show no Layout or Paint events attributed to `.ocw-fog` after the fade-in and
   frames at 55 fps or more. This is the runtime complement of the static `fog-motion.test.ts`, which passes. Status:
   **pending, not run** (it needs a person at DevTools).
3. **A live-model interview**, to see whether a real model follows the fourteen-question, tools-first skill and
   proposes the ten-section card. Status: **pending**. Only the fake cell was exercised here.

## Known Stubs

None.

## Threat Flags

None. `.env` was generated by `pnpm ocw setup` and is gitignored. `git status --porcelain -- .env` prints nothing, and
every commit used a pathspec (T-33-11-01). No other stack was stopped (T-33-11-02). Screenshots of test accounts only,
outside the repository (T-33-11-03).

## Commits

- `f0a79a21f` fix(web): the composer keeps the focus after the interview offer on phones (33-11)
- `db935a6c3` test(e2e): an ordinary desk turn opens the agent's private chat (33-11)
- `f5c007ec5` fix(web): the hero's compact link lines up with its sentence on phones (33-11)
- `feeed4bbc` fix(web): toast clearance follows the chat tray when the chat remounts (33-11)
- `473121001` docs(status): record 33 Proactive onboarding and its pending person checks (33-11)

## Self-Check: PASSED

- FOUND commits: f0a79a21f, db935a6c3, f5c007ec5, feeed4bbc, 473121001
- FOUND: apps/web/hooks/use-toast-clearance.test.ts, .planning/phases/33-proactive-onboarding/deferred-items.md
- FOUND: 26 `0033-*` screenshots; one "33 Proactive onboarding" line in docs/STATUS.md linking ADR-0146
