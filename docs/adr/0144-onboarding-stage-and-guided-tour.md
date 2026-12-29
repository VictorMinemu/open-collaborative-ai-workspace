# ADR-0144 · Onboarding stage and guided tour

**Status** Accepted. Amends [ADR-0146](0146-proactive-onboarding.md)'s entry: the hero now opens the stage instead of
the chat. Supersedes the owner's skip of a running first interview that [ADR-0062](0062-bootstrap-and-connect.md) § 1
provides and ADR-0146 keeps: before a confirmed profile exists, the interview can no longer be skipped by its owner.
Records six corrections to [ADR-0145](0145-personal-whatsapp.md). ADR-0062, ADR-0145 and ADR-0146 are not changed.

**Date** 2026-12-28

## Context

ADR-0146 runs the first interview of a personal agent inside the normal agent chat, with a subtle fog in the tray. The
product owner's review of those screens asked for two changes: the interview should not happen in the chat screen until
it ends, and when it ends a guided tour should show how the product works. Two follow-ups on the stage came after it:
the interview must not be skippable, and when dictation is on the stage should invite people to answer by voice,
because people give far more context speaking than typing. A third follow-up from the meeting review asked that a
`/perfil` re-run never lock the agent again and that the interview speak the owner's language from its first message.

The interview itself does not change: the same `agent_onboarding` row, the same agent chat, the same onboarding skill,
the same cards and the same server rules. This decision is presentation and navigation, plus the smallest server and
contract additions the stage needs.

## Decision

1. **The stage.** The first interview runs on the route `/agent/<botId>/welcome` (`welcomePath`). It is immersive: on
   the stage route there is no phone top bar below 768 px and no right dock at any width (`immersiveRoute`); the rail
   stays on desktop. It is a real route, so a reload or a shared link restores the same step from the server (D-01).
2. **One backend.** `DirectChatBody`'s realtime and send paths are extracted into `useDirectChatLive` and
   `useDirectChatSend`, and both the chat and the stage use them. There is no second transcript and no new interview
   table or route: whatever happens on the stage is in the chat afterwards (D-02).
3. **One step at a time.** The agent's latest message is the large lead; earlier exchanges collapse into "Ver
   conversación", a sheet with the interview's own `MessageList`. Cards render through `AgentCardView` and answers go
   through `Composer`, never forks. A card whose title repeats the lead hides that title visually and keeps it as the
   card's accessible name (D-03).
4. **Progress without labels.** The top bar carries an unlabelled progress line derived in the web (`stageProgress`)
   from structured facts only: cards posted by the platform or this agent and the owner's answers. It never moves back,
   reaches 1 only at `done`, and a `/perfil` re-run counts from zero. The agent-set step enum (D-04 option a) was not
   chosen: it needed a turn tool, a route, a migration and skill text, and it would still let the model claim a step
   that did not happen (D-04, option b).
5. **Entry and exit.** The hero's "Preparar mi Alter" creates the agent and opens the stage. The interview
   conversation's strip offers "Seguir donde lo dejé", which returns to the stage at the same step. Exit ("Salir")
   keeps the interview `running` and goes to Team chat (`/chat`, which may forward to the person's default channel);
   browser Back returns to the stage. An interview ended by the system (the 60-turn limit, the 14-day idle sweep) while
   the stage is open lands in its chat with a toast. Phase 33's tray fog shows only when the interview continues in
   the chat (D-05, D-07, D-17).
6. **The completion moment.** When the profile card's Save lands while the stage is open, in this tab or another, the
   stage shows "{agent} knows you now", the clouds settle, the glow brightens and the stage replaces to the interview
   chat with the whole conversation. The motion lives in its own `ocw-stage` CSS block, transform and opacity only,
   static under reduced motion; the `ocw-fog` block is untouched. The profile card's plain "Profile saved." toast does
   not show over it (D-06, D-13).
7. **The tour component.** The tour is our own component over Base UI Popover, with no new dependency. On desktop the
   coachmark is a popover beside the real element, with a spotlight that moves by `transform` only. On phones its card
   renders inside the modal nav drawer (`openMobileNav`, `data-tour-slot`). Plan 05's spike confirmed assumption A2:
   inside Base UI's modal drawer the card takes and holds focus and passes axe, so no fallback was needed; the drawer
   ignores close requests only while a drawer step shows (D-08, D-12).
8. **Only the areas the person can use.** Steps come from `visibleNavItems`, the same filter the rail uses, through
   `stepsFor`, and from anchor presence: a step whose anchor is missing is dropped and the count drops with it. The
   copy is fixed ES/EN product sentences in a copy module, with no AI and no per-person content (D-09, D-10).
9. **Tour state on the server.** The tour's state is `tour_state` (`done` | `skipped`) and `tour_at` on
   `app.person_preferences` (the `person_preferences` row's owner-only policies), written by `PUT /api/v1/me/tour`
   behind `account.manage` on self and read on `MeResponse.tour`. It carries across devices. It is not audited: it is a
   walkthrough marker, not a sensitive action (D-11, assumption A4).
10. **When the tour starts.** It starts by itself only after a finish seen on the stage, through a one-shot in-memory
    hand-over, and only when `me.tour` is null; the chat starts it once after it mounts. A profile saved in the chat
    offers the tour in a toast and never starts it. People who finished before this phase never see it start, so no
    backfill exists. Anyone can run it again from the user menu or Settings (D-11).
11. **No owner skip of the first interview.** There is no skip control on the stage, the interview strip or the
    composer, and no web code sends the skip action. On the server, the owner's
    `POST /agents/:id/onboarding { action: "skip" }` answers 409 `interview_required` only before any confirmed
    `PROFILE.md` exists, the same signal the web gate reads: in every first-interview state (running, done without a
    profile, ended by the system or by the decline, or no row). The row is left as it was, no event is published and
    one committed `onboarding.skip_refused` audit is written (actor the owner, result `denied`, the agent id and the
    row's status only). `skip` stays in the contract's enum, so an older client gets this one closed answer instead of
    a 400. A `/perfil` re-run after a confirmed profile can still be ended by its owner, and the old profile stays
    until a new one is saved. Non-owners still get the one 404. Answering "prefiero no decirlo" or passing on one
    question stays part of the conversation. The system ends (the turn limit and the idle sweep) stay, and the decline
    stays: agents created before the interview existed keep their one-time offer and its "Not now" (D-16, D-18, D-20).
12. **Leaving does not unlock the agent.** While the first interview runs, every Agent section route that names or
    selects that agent, except the stage and the interview conversation itself, lands on the stage
    (`interviewGate`, `useInterviewGate`, `router.replace`). The right dock, the chat window and quick chat show a short
    notice with "Seguir la entrevista" instead of the agent's other chats. Team chat, the viewer-wide pages and the rest
    of the product stay usable. A `/perfil` re-run after a confirmed profile never locks or redirects anything. The
    gate is presentation only: a failed read leaves it open and the API keeps serving every chat to its owner
    (D-17, D-20).
13. **Voice first when dictation is available.** Availability is the composer's one rule, `dictation.available` from
    `useDictation` ([ADR-0052](0052-voice-dictation-engines.md): `dictation.use` ∩ the organization's engine ∩ a
    browser that records). Only the stage passes the composer its optional `voiceLead`: a large "Responder hablando",
    one line ("Hablando das mucho más contexto. Cuéntamelo como se lo contarías a un compañero.") and "Prefiero
    escribir", remembered for that interview in sessionStorage. Recording and transcribing are the existing
    dictation flow, and the transcript lands in the answer box for review: nothing is sent until the person presses
    Send. With no dictation there is no
    mic and no voice copy. Audio handling is exactly ADR-0052's. The onboarding skill gains one neutral line that
    welcomes long, spoken-style answers and never says how they are produced (D-19).
14. **The owner's language from the first message.** Creating an agent and instantiating a template send the browser
    locale; `onboardingLocaleFor` resolves that tag, else the person's saved dictation language, else the `/perfil`
    hint, for the create, the offer's start and a `/perfil` restart of a row without a locale. The anchor card's title
    and sentence come in Spanish for a Spanish tag, and the stage recognises the anchor in both languages. The
    interview is never English by default for a Spanish-speaking owner (D-21).
15. **Test fixtures seed state, never bypass the product.** Tests that need a normal agent end the interview in the
    ephemeral database: in e2e through one shared helper (`endInterview` for setup, `expireInterview` to run the
    product's own idle sweep while a page watches), and in API tests through `endInterviewForTest`, both on the guarded
    superuser path that refuses any database but the test ones. There is no production flag or route for it. The e2e
    creation helpers end the interview by default; the interview specs ask for a running one.

## Corrections to ADR-0145 (personal WhatsApp)

These decisions were taken on 2026-12-29 and correct how ADR-0145 applies. ADR-0145 is not changed.

1. **Follow-up chats are the person's own work.** Chats a WhatsApp follow-up opens with the member are the member's
   own agent chats. Neither the retention purge nor Disconnect deletes them automatically, and the consent copy and the
   Disconnect copy say so.
2. **A contact's name keeps its source.** A WhatsApp `pushName` never replaces a name the member already has for that
   contact. Each stored name records where it came from, and the send card warns when the name shown was chosen by the
   other person or is shared by another chat of the same link.
3. **Removed drafts close their cards.** Drafts removed by a scope change or by Disconnect close their cards in the
   same transaction, so no card offers to send a draft that no longer exists.
4. **The read notice always shows.** A reply drafted after reading WhatsApp always carries the "drafted after reading
   WhatsApp" notice.
5. **A WhatsApp follow-up is never a watch.** The server refuses an automation that combines `watch` with a WhatsApp
   `source`, on create and on edit.
6. **A yes in words binds the whole action.** The automation approval's `sameAction` compares every action field that
   its `hashInput` binds, except the proposal's own identity, so approving one follow-up never closes another that
   differs in source or language.

## Consequences

- The chat and the stage are two consumers of the extracted hooks; a change to one path is checked on both.
- The tour depends on stable `data-testid` anchors; a renamed anchor drops its step instead of breaking the tour.
- Older desktop renderers that still offer Skip get the 409 and its error toast; nothing else changes for them.
- An owner who leaves the first interview keeps the rest of the product but not the agent's other chats until the
  profile is saved or the system ends the interview, so the agent proposes the profile as soon as the person asks.
- The e2e and API fixtures that used the owner's skip now seed the row; any new fixture follows the same helpers.
- Tour steps inside Work Zone sessions and desktop windows, and contextual tips, stay deferred.
