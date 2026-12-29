# Phase 35: Onboarding stage and guided tour - Context

**Gathered:** 2026-12-28
**Status:** Ready for planning
**Source:** Víctor's review of the phase 33 screens: "creo que el onboarding no debería ser en la pantalla de chat hasta el final y al acabar que se haga un tutorial de como funciona todo guiado". Decisions below were taken by the orchestrator under his full-autonomy instruction. He may revise them.

<domain>
## Phase Boundary

Phase 33 runs the first interview inside the normal agent chat, with a subtle fog in the tray. This phase moves that interview into its own full-screen **onboarding stage**, then adds a **guided tour** of the product.

- **The stage.** It shows one step at a time on the fog, in our colors. The connect, WhatsApp, routines and profile steps appear inline. The person reaches the normal chat only at the end: when they save the profile card, or when they skip the interview.
- **The tour.** It starts right after landing. It walks the person through every main area they can actually use, and they can run it again from the user menu.

The interview itself does not change: the same `agent_onboarding` state, the same agent chat, the same onboarding skill v2 (phase 33), the same cards and the same server rules. This phase is presentation and navigation, plus the smallest server or contract additions the stage truly needs.

Out of scope:
- a new interview engine;
- new questions, or per-person hard-coded content;
- changing what the agent may read or save;
- mobile-native (Expo) screens;
- videos inside the tour.
</domain>

<decisions>
## Implementation Decisions

### Stage
- **D-01:** The stage is a dedicated route of the agent section, for example `/agent/<botId>/welcome`. The researcher confirms the name against the router. It is full screen: no agent sidebar or chat list. On mobile there is no app chrome beyond a small top bar with "Salir" (exit, progress kept). On desktop it fills the main area.
- **D-02:** The same backend serves it. The stage reads and writes the existing onboarding agent chat and its interview turns through the existing queries and realtime (`lib/onboarding-queries.ts`, `lib/realtime.tsx`, the private bot chat data). There is no second transcript and no new interview tables. Whatever happens on the stage is in the chat afterwards.
- **D-03:** One step at a time:
  - The agent's latest message is shown large. Streaming is shown softly.
  - Below it sits the person's answer box, reusing the composer pieces, dictation included.
  - Inline cards (connect, secret, choice, WhatsApp link card from phase 34, routines, profile card) render with the existing card components, never forks.
  - Earlier exchanges collapse into a "Ver conversación" drawer.
- **D-04:** A progress indicator follows the skill's flow: tools → connect → read → your day → your voice → WhatsApp (only when phase 34's step is active for this person) → a few more questions → routines → profile. It must come from structured server state, never from parsing the model's text. The researcher picks between two sources:
  - Option (a): a closed step enum the agent sets per interview turn, through a tiny existing-style tool or card field, validated in contracts and recorded on the onboarding row.
  - Option (b): progress derived only from existing structured facts (question count against `maxQuestions`, cards posted, profile proposed), shown as an unlabeled progress line.
  - Preference: (a) if it costs one small contract and column; otherwise (b). Labels must never claim a step that did not happen.
- **D-05:** Entry and exit:
  - Phase 33's hero CTA "Preparar mi Alter" creates or starts the interview as today, then navigates to the stage instead of the chat.
  - A person with an interview in `running` who opens the agent section is offered the stage ("Seguir donde lo dejé") through a short banner in the chat, not forced into it.
  - "Salir" keeps the progress.
  - Skipping the interview (the existing skip) leaves the stage and lands in the chat.
- **D-06:** The finish: when the profile card is saved (the confirmed `PROFILE.md` path from phase 33), the stage plays a short completion moment. The fog brightens and settles, using transform and opacity only, then lands in the normal chat, where the whole conversation is visible. Then the tour starts.
- **D-07:** Phase 33's tray fog in the chat stays, but now only shows if someone continues the interview in the chat.

### Guided tour
- **D-08:** Coachmarks over the real UI:
  - Each step has an anchored popover with a spotlight cutout on the real element: title, one or two sentences, step count, Back / Next / Skip.
  - Keyboard and screen-reader friendly: focus moves into the popover, Esc skips, arrows move between steps.
  - With reduced motion there are no movement transitions.
  - On mobile the popover becomes a bottom sheet. Steps that point into the navigation drawer open it first.
- **D-09:** The steps are only the areas this person can use, filtered by the same navigation data the shell already gets from the module-access resolver. Nothing is shown that the person cannot open. The candidate list (6–9 steps, fixed copy) is:
  - Alter (your agent and its chats);
  - Pending / Action reviews (approvals);
  - Docs and Memory;
  - Tools (Skills, Connections, WhatsApp, Jobs/routines);
  - Team chat;
  - Work Zone (only with the module);
  - Mini apps;
  - Search;
  - Settings / user menu ("Ver tutorial otra vez").
- **D-10:** Tour copy is fixed ES/EN product sentences in a copy module, no AI and no per-person content. It speaks in the product voice already used in UI-SPEC 33.
- **D-11:** Completion and skip are stored per user. Use an existing per-user preference store on the server if there is one, so it carries across devices. Otherwise use localStorage keyed by user id, and say so in the plan. The tour starts automatically once after the first onboarding finish. It never starts automatically for people who already finished onboarding before this phase. It is re-runnable from the user menu ("Ver tutorial").
- **D-12:** Build our own small tour component on Base UI Popover or anchored positioning: no new dependency. Only if the researcher finds a hard blocker (spotlight or scroll-into-view robustness) may a small MIT library be proposed, pinned exactly, with the reason.

### Visual and quality
- **D-13:** Reuse phase 33's `--fog-*` tokens and `.ocw-fog` hero variant. The stage uses the full four-cloud hero, animated with transform and opacity only, never filter. With reduced motion it is static. It must stay at 60 fps at 360×640 with a 4× CPU slowdown. The UI checker enforces 33's four font sizes and spacing grid.
- **D-14:** Responsive first: 360, 768 and 1440, light and dark. Everything is verified in the browser with screenshots outside the repository, as in phases 33 and 34.
- **D-15:** Accessibility: serious axe findings fail the browser spec on the stage and on each tour step, including contrast on the fog.

### Interview cannot be skipped (added 2026-12-28)
Víctor, after reviewing the stage: "que no se pueda skipear la entrevista". This supersedes the skip parts of D-05 and the stage's skip row. The orchestrator decided the details below under full autonomy; Víctor may correct them.

- **D-16:** A new personal agent's interview cannot be skipped by its owner.
  - **UI:** there is no skip control anywhere. That covers the stage's "Saltar la entrevista" row, the InterviewStrip's "Skip interview" and any slash command or menu entry that skips.
  - **Server:** `POST` onboarding action `skip` from the owner is refused with a closed code (for example 409 `interview_required`) and audited like other refused moves. It is never just hidden in the UI.
  - **What stays:**
    - Answering "prefiero no decirlo" or passing on a single question is part of the conversation, not a skip.
    - The system safety ends (`turn_limit`, `idle`) stay as they are; they are budgets, not an owner skip.
    - The `/perfil` restart after `done` stays.
- **D-17:** "Salir" keeps the progress, but leaving does not unlock the agent.
  - While the interview is `running`, opening "My Alter" (the agent section) lands on the stage.
  - "Salir" goes to the rest of the app (Today or Team chat), not to the agent chat. The conversation stays readable in "Ver conversación".
  - Everything else in the product (Team chat, Work Zone, etc.) stays usable.
  - The agent's other chats and its normal features are reachable once the interview is `done`, or once a system end has made it `skipped`.
- **D-18:** Agents created before the interview existed keep their one-time offer, with its "decline". The no-skip rule applies to interviews that are running, and to new agents, whose interview starts at creation.
- **Tests and fixtures:** e2e and integration fixtures that today skip the interview through the owner route to reach a normal agent must instead seed the onboarding state directly in the ephemeral test database, through one shared helper. Never through a production bypass flag.

### Voice first on the stage (added 2026-12-28)
Víctor: "y sobre todo que incite a dictar, ya que la gente da mucho más contexto hablando, siempre y cuando haya habilitado el sistema de dictado".

- **D-19:** When dictation is available to this person, the stage's answer area leads with the voice option.
  - **When it counts as available:** the organization has a dictation engine configured (ADR-0052, the same signal the composer already uses to show its mic), the person may use it, and the browser supports recording.
  - **The voice option:**
    - a large, primary "Responder hablando" / "Answer by voice" mic control, with a short line: "Hablando das mucho más contexto. Cuéntamelo como se lo contarías a un compañero." / "Speaking gives far more context. Tell me like you'd tell a colleague.";
    - a visible recording state with elapsed time and a stop control;
    - after transcription, the text lands in the answer box for review before sending. This is the existing dictation flow; never send unseen text.
  - **Text stays one tap away:** a secondary "Prefiero escribir" / "I'd rather type" switches to the text composer and remembers the choice for the rest of the interview.
  - **When dictation is not available:** the stage shows the normal text composer, with no mic, no voice copy and no dead button.
  - **Voice is never required.** Audio handling is exactly ADR-0052's: in memory only, never stored, logged or audited.
  - **Phrasing:** the onboarding skill text may add one neutral line saying long, spoken-style answers are welcome. It must not claim dictation exists, because the skill cannot know whether it is enabled.

### Re-runs and language (added 2026-12-28, from the meeting follow-ups)
- **D-20:** Only the first interview locks the agent, the one before any confirmed `PROFILE.md` exists.
  - A `/perfil` re-run, after a profile was confirmed once, never locks "My Alter" and never redirects to the stage. The person keeps using Alter while the re-run interview runs in that chat. They may also open it on the stage through "Seguir donde lo dejé".
  - The no-skip server rule (D-16) also targets only that first interview. A re-run can be left unfinished; the old profile stays until a new one is saved.
- **D-21:** The interview speaks the owner's language from its first message.
  - The start card and the first turn use the owner's locale. That is the locale the hero/stage sends, or the person's saved language preference, or else the browser locale the web already passes.
  - It is never English by default for a Spanish-speaking owner.

### Claude's Discretion
- File and component names, the exact route segment, and the animation curves within D-13.
- Whether the stage is a route or a full-screen layer over the agent section, as long as D-01's behavior holds and the URL is shareable and restorable.
</decisions>

<canonical_refs>
## Canonical References

- `.planning/phases/33-proactive-onboarding/33-CONTEXT.md`, `33-UI-SPEC.md`, `33-*-SUMMARY.md`: interview flow, fog, hero, profile card.
- `.planning/phases/34-personal-whatsapp-for-alter/34-UI-SPEC.md`, `34-14/17/18/19-SUMMARY.md`: WhatsApp link card and onboarding step 8.
- `.planning/research/AGENT-ONBOARDING-IDEAL.md`: the researched onboarding flow.
- `docs/adr/0146-proactive-onboarding.md`, `docs/adr/0145-personal-whatsapp.md`, ADR-0059/0062 (agent section, agent chats).
- `apps/web/components/agent/onboarding/*`, `apps/web/components/chat/private-bot-chat-view.tsx`, `apps/web/components/agent/agent-empty-state.tsx`, `apps/web/lib/onboarding-queries.ts`, `apps/api/src/modules/skills/system/onboarding/SKILL.md`.
- `packages/contracts/src/onboarding.ts`, `packages/contracts/src/module-access.ts`.
</canonical_refs>

<specifics>
## Specific Ideas

- Víctor wants it "muy bonita, con animaciones de fondo, niebla con nuestros colores, full IA y responsive para móvil". Take only the background animation from his reference image, not its interface.
- Nothing may be hard-coded per person: the interview content stays entirely the skill's.
</specifics>

<deferred>
## Deferred Ideas

- Tour steps inside Work Zone sessions and the desktop app's own windows.
- Contextual tips after the tour, for example the first time someone opens Skills.
</deferred>

---

*Phase: 35-onboarding-stage-and-guided-tour*
