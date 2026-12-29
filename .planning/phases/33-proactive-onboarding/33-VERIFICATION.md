---
phase: 33-proactive-onboarding
verified: 2026-12-28T16:20:00Z
status: human_needed
score: 7/9 must-haves verified
behavior_unverified: 2
overrides_applied: 0
behavior_unverified_items:
  - truth: "The fog moves by transform and opacity only, with no Layout or Paint after the fade-in, at 55 fps or more on a throttled phone"
    test: "Chrome Performance trace of /agent (no agent) at 360 x 640, 4x CPU throttling, recording from mount for 6 s"
    expected: "No Layout or Paint events attributed to .ocw-fog / .ocw-fog__layer after the 1.2 s fade-in; frames at 55 fps or more"
    why_human: "fog-motion.test.ts proves statically that every fog keyframe touches only transform/opacity and that no filter or blend mode is used; whether the compositor keeps it off the main thread can only be seen in a runtime trace"
  - truth: "A real model follows the onboarding skill v2: tools first, connect, consented read, hypotheses, day-to-day, voices, the last questions, the ten-section card, then one result, up to three follow-ups, skills once, and the day-7 offer"
    test: "Create a personal agent on a stack with a real model and at least one connectable tool, run the interview to the profile card and Save"
    expected: "Questions in the D-02 order, at most fourteen, one at a time; no memory writes in reading turns; one ocw_profile_propose card with the new sections; after Save the follow-ups arrive as cards in a turn started by the person's reply"
    why_human: "loader.test.ts pins the skill text and the API proves the 60-turn limit and the card path, but only the fake cell was exercised; model compliance with a prompt cannot be proven by presence checks"
human_verification:
  - test: "Review the 26 0033-* screenshots in /Users/victor/.t3/userdata/attachments/ocw-33-screens/ (hero, Not now, reduced motion, cap, interview tray fog; 360, 390, 768, 1440; light and dark)"
    expected: "Legible text on the panel, no overlap or crop, the fog reads as soft clouds; the tray fog is faint and its side edges following the tray box are acceptable"
    why_human: "Visual quality and taste; the executor's pixel sampling flagged the tray fog's side edges as a judgement call"
  - test: "Chrome Performance trace of the hero fog (see behavior_unverified_items[0])"
    expected: "No Layout/Paint on .ocw-fog after the fade-in, >= 55 fps at 4x throttling, 360 x 640"
    why_human: "Runtime compositor behaviour"
  - test: "Live-model interview (see behavior_unverified_items[1])"
    expected: "The interview follows the v2 flow and ends with the ten-section card and the after-Save offers"
    why_human: "Model behaviour against the skill text"
---

# Phase 33: Proactive onboarding Verification Report

**Phase Goal:** A member without a personal agent sets one up from an animated, responsive onboarding screen in one
step, and the agent's first conversation follows the researched flow: the tools the person uses, connecting them, a
consented read, hypotheses the person corrects, day-to-day questions, the person's voice per channel and audience,
boundaries and the proactivity contract, the confirmed profile, then follow-ups and automations proposed from what it
saw.
**Verified:** 2026-12-28T16:20:00Z
**Status:** human_needed
**Re-verification:** No, initial verification

## Goal Achievement

### Observable Truths

| # | Truth (roadmap requirement) | Status | Evidence |
|---|-----------------------------|--------|----------|
| 1 | PON-01: with no personal agent, `/agent` shows the onboarding hero; one tap creates the agent with no second confirmation and opens its chat; "Ahora no" is remembered 7 days per organization × person; cap/denied/off keep their sentences without actions; the typed path and every other Today behaviour stay | ✓ VERIFIED | `agent-section.tsx:152,158` renders `AgentHome`; `agent-empty-state.tsx` calls `createPersonalBot`, refreshes agents and me, toasts, `router.push(agentChatPath(id, dmId))`; `today.tsx:572` renders `OnboardingPanel` only when `noAgent`; `onboarding-hero.tsx` `heroLaterKey(scope)` with `scope = orgId/userId`, `HERO_LATER_DAYS = 7`; typed "crea mi agente" branch kept at `today.tsx:347-365`. Tests: `today-onboarding.test.tsx` ("starts with one press and never asks the typed confirmation", "renders as before"), `agent-empty-state.test.tsx`, `onboarding-hero.test.tsx`; e2e `proactive-onboarding.spec.ts` (7 cases × 2 projects) and the typed path in `agent-section.spec.ts:521-576`, reported 54/0 |
| 2 | PON-02: CSS-only fog in product colours, light and dark, transform-only, static under reduced motion, hidden in forced colours and print, behind the hero panel and subtly in the tray only while the interview runs; contrast proven from tokens | ✓ VERIFIED (static half) | `globals.css` `ocw-fog:start…end`: keyframes only `transform`/`opacity`, `@media (prefers-reduced-motion)` → `animation: none`, `@media print, (forced-colors: active)` → `display: none`, `--fog-*` in `:root` and `.dark`. `private-bot-chat-view.tsx:1121` `trayFog: strip === "running"`, `FogBackground variant="subtle"` inside `[data-chat-tray]` only. `tray-fog.ts` 600 ms fade, immediate under reduced motion. `fog-motion.test.ts`, `fog-contrast.test.ts`, `tray-fog.test.tsx` pass; e2e tray case `onboarding.spec.ts:721` |
| 3 | PON-02 runtime: no Layout/Paint from the fog, ≥ 55 fps on a throttled phone | ⚠️ PRESENT_BEHAVIOR_UNVERIFIED | Static proof present and passing; runtime trace not run (human check 2) |
| 4 | PON-03: skill v2 text follows the D-02 order, no messaging-channel step | ✓ VERIFIED | `skills/system/onboarding/SKILL.md` `version: 2`: expectations → tools first (never assumes Google/Microsoft) → connect via `ocw_connector_find`/`ocw_connect` → read with stated scope (sent mail 30 d, calendar 4 w/2 w, own chat, doc titles, own PRs), never store raw content, no memory in reading turns, long-task tools → hypotheses → day-to-day → voice per channel × audience → last questions (never-without-asking chips, proactivity, urgent, quiet hours) → `ocw_profile_propose` once → after Save: one result, ≤ 3 follow-ups in a later untainted turn, `ocw_skill_find` once, day-7 offer via `ocw_ask` then `ocw_reminder_create`. No WhatsApp text. "Do not imitate style" and "do not schedule check-ins" removed. `loader.test.ts` passes (KNOWN_TOOLS check) |
| 5 | PON-03 runtime: a real model follows the flow | ⚠️ PRESENT_BEHAVIOR_UNVERIFIED | Only the fake cell was exercised (human check 3) |
| 6 | PON-04: ten sections in D-03 order, 6 KiB in every consumer, `person_context` 12 KiB, secret refusal and server size checks unchanged | ✓ VERIFIED | `packages/contracts/src/memory.ts:535-546` (D-03 order), `profileBytes: 6_144`; plugin mirror `agent-channel-protocol.ts:229,2584`, `TURN_PERSON_CONTEXT_BYTES = 12_288` in contracts and mirror; `profile-tool.ts` schema from `PROFILE_SECTIONS`; API `memory/files.ts:119,201`, `memory/profile.ts:139,160` from `MEMORY_LIMITS.profileBytes`; web `text-file-adapter.ts:633` `PROFILE_LIMIT_KB`, `profile-card.tsx` from `PROFILE_SECTIONS`. No "4 KB"/"seven sections" left in sources. Tests run here: `profile-propose.int`, `profile.int` (6,145 → 422, 6,144 saves), `person-context.int` (≤ 12 KiB with full profile, no email/foreign id), `bot-capabilities/memory.int`, `outside-content.int`, `plugin-contract`, `profile-tool` all pass |
| 7 | PON-05: up to 14 questions and 60 turns | ✓ VERIFIED | `onboarding.ts` `maxQuestions: 14`, `maxTurns: 60`; API `agent/onboarding.ts:460` `row.turns >= ONBOARDING_LIMITS.maxTurns`; `onboarding.int.test.ts:226` "the last interview turn still carries blocks; the next carries none" (turn_limit audit) passes |
| 8 | PON-06: ADR-0146 supersedes parts of ADR-0062 § 1 and § 2, ADR-0062 untouched, AGENTS.md row states 6 KiB and ten sections | ✓ VERIFIED | `docs/adr/0146-proactive-onboarding.md` Status line supersedes parts of 0062 § 1/§ 2; `git log -- docs/adr/0062-bootstrap-and-connect.md` shows only 3055349ed (07.26); `AGENTS.md:46` "(6 KiB, ten sections…)" + 0142 link; AGENTS.md 199 lines |
| 9 | PON-07: unit, integration, Playwright specs, review screenshots, cached `pnpm verify`, STATUS entry | ✓ VERIFIED | Specs exist and cover desktop/mobile, light/dark, 360–1440, reduced motion, cap, offline; 26 `0033-*` screenshots present; cached `pnpm verify` exit 0 on feeed4bbc (reported, accepted as given context, not re-run per instructions); `docs/STATUS.md:1179` entry links ADR-0146 |

**Score:** 7/9 truths verified (2 present, behavior-unverified; both are the requested human checks)

### Required Artifacts

| Artifact | Status | Details |
|----------|--------|---------|
| `packages/contracts/src/memory.ts` | ✓ VERIFIED | ten sections, 6,144, 6 KB sentence |
| `packages/contracts/src/onboarding.ts` | ✓ VERIFIED | 14 / 60 |
| `packages/contracts/src/bot-capabilities.ts` | ✓ VERIFIED | `TURN_PERSON_CONTEXT_BYTES = 12_288` |
| `apps/openclaw-channel/src/agent-channel-protocol.ts`, `profile-tool.ts` | ✓ VERIFIED | mirror and tool schema, parity test green |
| `apps/api/src/modules/skills/system/onboarding/SKILL.md` | ✓ VERIFIED | version 2, D-02 flow |
| `apps/api/src/modules/memory/files.ts`, `profile.ts` | ✓ VERIFIED | messages from `MEMORY_LIMITS.profileBytes` |
| `apps/api/src/modules/agent/person-context.ts` | ✓ VERIFIED | pops lists over 12 KiB, profile kept |
| `apps/web/components/agent/onboarding/fog-background.tsx` | ✓ VERIFIED | no hooks, aria-hidden, 4/3 clouds |
| `apps/web/components/agent/onboarding/onboarding-hero.tsx` | ✓ VERIFIED | panel, compact form, 7-day memory |
| `apps/web/components/agent/onboarding/tray-fog.ts` | ✓ VERIFIED | 600 ms fade |
| `apps/web/components/agent/agent-empty-state.tsx` | ✓ VERIFIED | fog stage, wired from `agent-section.tsx` |
| `apps/web/components/agent/today/today.tsx` | ✓ VERIFIED | `OnboardingPanel` when `noAgent` |
| `apps/web/components/chat/private-bot-chat-view.tsx` | ✓ VERIFIED | `trayFog` only when strip is `running` |
| `apps/web/components/chat/profile-card.tsx`, `lib/text-file-adapter.ts` | ✓ VERIFIED | ten sections, `PROFILE_LIMIT_KB` |
| `apps/web/app/globals.css` | ✓ VERIFIED | tokens light/dark, marked fog block |
| `docs/adr/0146-proactive-onboarding.md`, `AGENTS.md`, `docs/STATUS.md` | ✓ VERIFIED | |
| `e2e/tests/proactive-onboarding.spec.ts`, `e2e/tests/onboarding.spec.ts` | ✓ VERIFIED | |

### Key Link Verification

| From | To | Via | Status |
|------|----|-----|--------|
| `agent-section.tsx` | `AgentHome` | rendered when the person has no agent | WIRED |
| `AgentHome` | `Today` | `noAgent={{ case, status, start }}` | WIRED |
| `Today` | `OnboardingPanel` | `!embedded && noAgent`, `readHeroLater`/`writeHeroLater(scope)` | WIRED |
| `AgentHome` | `createPersonalBot` → `agentChatPath` | `useCreatePersonalBot().mutate` → `router.push` | WIRED |
| `privateBotChatParts` | tray `FogBackground variant="subtle"` | `trayFog: strip === "running"` → `useTrayFog` | WIRED |
| API `onboarding.ts` | `ONBOARDING_LIMITS.maxTurns` | `row.turns >= maxTurns` | WIRED |
| `person-context.ts` | `TURN_PERSON_CONTEXT_BYTES` | pop loop | WIRED |
| plugin mirror | contracts | parity test | WIRED |
| web/API limit text | `MEMORY_LIMITS.profileBytes` | computed, no literal | WIRED |

### Behavioral Spot-Checks (run by the verifier)

| Behavior | Command | Result | Status |
|----------|---------|--------|--------|
| Web hero, fog, tray fog, Today, profile card, editor, toast clearance | `pnpm exec vitest run --project web --project web-isolated <12 files>` | 12 files, 162 tests passed | ✓ PASS |
| Contracts: sections, limits, person context | `vitest run src/memory.test.ts src/onboarding.test.ts src/bot-capabilities.test.ts src/memory-growth.test.ts` | 4 files, 223 passed | ✓ PASS |
| Plugin parity and profile tool | `vitest run src/plugin-contract.test.ts src/profile-tool.test.ts` | 2 files, 185 passed | ✓ PASS |
| Skill text and memory files cap | `vitest run loader.test.ts memory/files.test.ts` | 44 passed | ✓ PASS |
| Propose → card → PROFILE.md, 6,144/6,145, 60/61 turns, 12 KiB person context, 6 KiB carried whole, taint rules | `vitest run --project integration` on 6 `.int.test.ts` files (ephemeral PostgreSQL) | 6 files, 70 passed | ✓ PASS |

Browser specs and `pnpm verify` were not re-run (instructed); their results (54/0, exit 0 on feeed4bbc) are taken from the
given context, and feeed4bbc is an ancestor of HEAD.

### Probe Execution

N/A: the phase declares no `probe-*.sh`.

### Requirements Coverage

| Requirement | Plans | Status | Evidence |
|-------------|-------|--------|----------|
| PON-01 | 04, 07, 10 | ✓ SATISFIED | Truth 1 |
| PON-02 | 03, 07, 08, 10 | ✓ SATISFIED (runtime trace pending a person) | Truths 2, 3 |
| PON-03 | 02 | ✓ SATISFIED (live-model behaviour pending a person) | Truths 4, 5 |
| PON-04 | 01, 06, 09, 10, 12 | ✓ SATISFIED | Truth 6 |
| PON-05 | 02 | ✓ SATISFIED | Truth 7 |
| PON-06 | 05 | ✓ SATISFIED | Truth 8 |
| PON-07 | 10, 11 | ✓ SATISFIED | Truth 9 |

No orphaned requirements: REQUIREMENTS.md maps PON-01..07 to Phase 33 and every one is claimed by a plan.

### Test Quality Audit

| Test File | Linked Req | Skipped | Circular | Assertion Level | Verdict |
|-----------|-----------|---------|----------|-----------------|---------|
| `today-onboarding.test.tsx`, `agent-empty-state.test.tsx`, `onboarding-hero.test.tsx` | PON-01 | 0 | No | Value/behavioural | OK |
| `fog-motion.test.ts`, `fog-contrast.test.ts`, `fog-background.test.tsx`, `tray-fog.test.tsx` | PON-02 | 0 | No (contrast recomputed from tokens) | Value | OK |
| `loader.test.ts` | PON-03 | 0 | No | Value (text pins) | OK |
| `profile-propose.int`, `profile.int`, `person-context.int`, `memory.int`, `plugin-contract` | PON-04 | 0 | No | Behavioural | OK |
| `onboarding.int.test.ts` | PON-05 | 0 | No | Behavioural (turn 60 vs 61) | OK |
| `proactive-onboarding.spec.ts`, `onboarding.spec.ts` | PON-07 | conditional `test.skip(!cellToken())` (pre-existing; the harness sets the token) | No | Behavioural | OK |

Disabled tests on requirements: 0. Circular patterns: 0.

### Anti-Patterns Found

None. No `TBD`/`FIXME`/`XXX` in the 59 non-planning files changed since 6a1fe7d66; no `TODO`/`HACK`/placeholder in the
hero, fog, Today, chat view or profile card; no stale "4 KB", "seven sections" or "six questions" text in sources.

### Deferred / Out of Scope (informational)

- Four `chmu-agent` browser failures (`deferred-items.md`) touch no phase-33 file and predate it (07.39 drift); the
  phase-33 scenario in that suite passes. Not a gap of this phase.
- `e2e/proof/bots-real-cell.proof.ts` was not run (needs a real cell), as planned; covered by human check 3.
- Onboarding step 8 (personal WhatsApp) is Phase 34 by design.

### Human Verification Required

1. **Screenshot review** — `/Users/victor/.t3/userdata/attachments/ocw-33-screens/0033-*` (26 files). Expected:
   legible, no overlap, fog soft; judge the faint tray fog and its side edges. The verifier opened
   `0033-hero-390.png`: panel, greeting, two promise lines, "Set up my Alter" and "Not now" render cleanly.
2. **Chrome performance trace** — `/agent` at 360 × 640, 4× CPU, 6 s: no Layout/Paint on `.ocw-fog` after the fade-in,
   ≥ 55 fps.
3. **Live-model interview** — a real model runs the v2 flow to the ten-section card and the after-Save offers.

### Gaps Summary

No blocking gaps. Every PON requirement has wired code and passing tests that the verifier ran itself (contracts,
plugin, API integration on a real ephemeral PostgreSQL, web). The two unproven truths are runtime behaviours the phase
itself assigned to a person: the fog's compositor cost and a real model following the skill. Status is `human_needed`
until those three checks are done.

---

_Verified: 2026-12-28T16:20:00Z_
_Verifier: Claude (gsd-verifier)_
