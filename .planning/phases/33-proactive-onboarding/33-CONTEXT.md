# Phase 33: Proactive onboarding — Context

**Gathered:** 2026-12-28 (conversation with Víctor; replaces discuss-phase)
**Status:** Ready for planning
**Research:** [AGENT-ONBOARDING-IDEAL.md](../../research/AGENT-ONBOARDING-IDEAL.md) (§ 1 evidence, § 2 ideal, § 3 gap analysis, § 6 the agreed flow). Do not redo the research; plan from it.

## Goal

A member without a personal agent sets one up from an animated, responsive onboarding screen in one step. The agent's
first conversation follows the agreed flow and ends with the agent already useful.

## Locked decisions

### D-01 The entry screen (web, `/agent` with no personal agent)

- Replace the no-agent state of `apps/web/components/agent/agent-empty-state.tsx` / `today/today.tsx` (the sentence
  "Todavía no tienes agente personal. ¿Quieres que prepare uno para ti?" and the typed "crea mi agente" → "¿Lo creo?"
  double confirmation) with an onboarding hero:
  - Greeting with the first name, a two-line promise (what the agent will do, ~10 minutes, nothing saved or sent
    without the person seeing it, any question can be skipped), one primary action "Preparar mi Alter" / "Set up my
    Alter" that creates the agent immediately (no second confirmation) and opens its chat where the interview starts,
    and a quiet secondary "Ahora no" / "Not now".
  - The `cap`, `denied` and `off` cases keep their sentences, rendered in the same hero without the action.
  - Keep every existing behaviour of Today that is not the no-agent prompt (typed commands still work: never remove UI
    or behaviour as a side effect). The typed "crea mi agente" path stays valid but no longer needs the second "¿Lo
    creo?" step when the person pressed the button.
- **Animated fog background** ("niebla"): only the background idea of Víctor's reference image (soft, large, blurred
  colour clouds drifting slowly behind a light surface), not its interface. Product colours: the indigo-violet primary
  `oklch(0.52 0.22 277)`, a lighter violet, a soft blue, and a faint warm tint for depth; zinc surfaces. CSS only
  (blurred radial gradients on absolutely positioned layers, `transform`/`opacity` keyframes, 20–40 s loops,
  `will-change` on the moving layers), no canvas, no new dependency. Dark mode variant with the same hues on a dark
  surface. `prefers-reduced-motion: reduce` → static fog. Respect contrast: text sits on a translucent surface.
- Reuse one component (e.g. `components/agent/onboarding/fog-background.tsx` + CSS in `globals.css` or a colocated
  CSS file) so the agent chat can show a subtler version of the same fog while the interview is `running`
  (`interview-strip.tsx` area), and nowhere else.
- Responsive first: mobile (360 px) full-bleed with ≥ 44 px targets, tablet and desktop centred; the composer stays
  usable on mobile.
- Copy in Spanish and English with the existing `say`/`speak` pattern.

### D-02 The interview flow (skill `onboarding` v2)

Rewrite `apps/api/src/modules/skills/system/onboarding/SKILL.md` (bump `version`) to this order. Nothing is specific to
one person: everything the agent proposes comes from what it observed and what the person said.

1. **Expectations, one message**: what it will do, ~10 minutes, any question skippable, the person reviews what is
   saved. Confirm what `person_context` already says in one line.
2. **Tools first**: one open, voice-friendly question ("¿Qué herramientas usas en tu día a día? Correo, calendario,
   chat, documentos, tareas, CRM… dímelo como te salga"). Never assume Google or Microsoft.
3. **Connect what they named**: map the answer with `ocw_connector_find` / `connected` / `available`, then offer the
   connections through the existing connect pipeline (`ocw_connect` cards: one sign-in per provider; read scope stated
   per source). A tool that cannot be connected is said plainly with the way out: ask an admin through the existing
   member proposal flow, or skip and learn it by questions. "Prefiero solo preguntas" falls back to questions only.
4. **Read, with the stated scope only**: sent mail ~30 days (not received), calendar ~4 weeks back and 2 ahead,
   chat messages the person wrote ~30 days, titles of documents they edited this month, own PRs/issues/tasks. Never
   store raw content. While it reads (or between reads), ask the 90-day goal. If reading needs more than one turn,
   use the long-task tools (`ocw_task_start/continue/finish`) rather than a giant turn.
5. **Hypotheses**: a short numbered list of what the person seems to do (work split, recurring rituals, clients or
   teams, meeting load, who they work with). The person confirms or corrects; corrections supersede.
6. **Day-to-day in detail**, text questions only on what data cannot show: how they handle incoming requests, what
   eats time or energy ("¿qué pasaría si dejaras de hacerlo?"), what they would hand over first and at which level
   (automate / draft for review / just remind).
7. **Voice per channel and audience**: from the person's *sent* messages only, one short voice per (channel ×
   audience) it actually saw (work mail internal, work mail external/clients, team chat, other channels), each as a few
   descriptors plus one sample sentence the agent writes. The person confirms or corrects each.
8. **WhatsApp (conditional)**: only when the personal WhatsApp connector exists for them (Phase 34). Until then the
   skill says nothing about it. Phase 34 adds this step.
9. **Two or three last questions**: what never without asking (chips: send on your behalf, contact clients, share
   files, merge/deploy, spend money, accept or move meetings; unstated = ask first), when to write unprompted (daily
   digest at a time / urgent only / when a request is detected / never), what counts as urgent, quiet hours.
10. **Profile card** (`ocw_profile_propose`, once) with the new sections (D-03). Saved only on Save.
11. **Useful from minute one**: after Save, one real result in the same session when a connector allows it (e.g. the
    brief of today, drafts left unsent), then up to three follow-ups or automations proposed from observed patterns
    (`ocw_automation_propose`, `ocw_reminder_create`), each a card the person activates, edits or rejects, plus an
    open invitation to write their own rule in their words ("cuando… haz…"). Then skills (`ocw_skill_find`) once. A
    day-7 "what did I get wrong?" check-in is offered as a reminder card, never scheduled silently.

Keep: one question per turn; `ocw_ask` chips for closed questions with `allowOther`; skips are final; "enough" jumps to
the mandatory last questions and the card; a real request comes first; never ask HR or sensitive data; never create
approval rules from answers; never put the profile in a plain message as if saved.

Remove from "Out of scope": "Do not try to learn or imitate their writing style" (now step 7, confirmed by the person)
and "Do not schedule check-ins" (now an offered, confirmed reminder).

### D-03 Profile sections and size

- Add to `PROFILE_SECTIONS` (`packages/contracts/src/memory.ts`), keeping existing keys and headings unchanged so
  saved profiles still parse:
  - `people` — "People you work with" (who, what they need; who is always urgent).
  - `howYouWrite` — "How you write" (voices per channel × audience).
  - `whenToReachYou` — "When I reach out" (digest time, what is urgent, quiet hours, what may trigger a message).
- Order: whoYouAre, whatYouDo, people, toolsYouUse, goals, howToTalkToYou, howYouWrite, onMyOwn, alwaysAskFirst,
  whenToReachYou. (Order of rendering only; parsing accepts any order already.)
- `MEMORY_LIMITS.profileBytes` 4,096 → 6,144 (and every consumer: API files/profile caps, web editor limit, person
  context cut, OpenClaw profile tool schema in `apps/openclaw-channel`). Check the turn memory budget that carries
  `PROFILE.md` every turn and raise its reserve accordingly.
- The profile card (`apps/web/components/chat/profile-card.tsx`, `profile-edit-dialog.tsx`) shows and edits the new
  sections; mobile layout verified.

### D-04 Limits

`ONBOARDING_LIMITS.maxQuestions` 6 → 14 (soft guidance; the flow aims at 8–12 minutes) and `maxTurns` 40 → 60. Any
test or text that asserts "six questions" follows.

### D-05 ADR

`docs/adr/0142-proactive-onboarding.md` (renumbered from 0141 at planning: 0141 is taken on a parallel branch; plan 05 re-checks the next free number): supersedes the numbers and the out-of-scope lines of ADR-0062 § 1 and § 2 that
this phase changes (question cap, turns, sections, size, style, check-in offer); records the entry screen and the
consented read. Never edit ADR-0062. Update the AGENTS.md row of "Agent section and agent chats" only if a rule there
changes (the `PROFILE.md` 4 KiB mention → 6 KiB).

## Constraints (from AGENTS.md, unchanged)

- Reading connectors taints the turn: no memory writes after that; `ocw_profile_propose` is allowed after outside
  content (the person reads every line). Do not weaken that.
- The confirmed `PROFILE.md` is written only from the profile card; secrets refused.
- Connections only through the existing connect pipeline and proxies; no new outbound path.
- Approvals still decide every action; boundaries are preference text.
- Tests: colocated, failing first; web component tests with the existing harness; no DB mocks for API tests.

## Out of scope (Phase 34)

Personal WhatsApp: the connector, pairing, chat allowlist, message reading, the onboarding step 8 text.

## Verification

- `pnpm verify:changed` while iterating; `pnpm verify` (cached) before the final commit.
- Screenshots of the hero at 360 px, 768 px and 1440 px, light and dark, reduced motion on.
