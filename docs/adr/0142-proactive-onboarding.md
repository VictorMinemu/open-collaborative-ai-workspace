# ADR-0142 · Proactive onboarding: one-tap setup and an interview that reads before it asks

**Status** Accepted. Supersedes parts of [ADR-0062](0062-bootstrap-and-connect.md) § 1 and § 2 (the question and turn
caps, the profile's sections and size, and the out-of-scope lines on writing style and check-ins).

**Date** 2026-12-28

## Context

ADR-0062 shipped the first interview of a personal agent. On `/agent` with no agent, Today asked "¿Quieres que prepare
uno para ti?" and, after a typed "crea mi agente", asked again "¿Lo creo?". The interview then asked at most six
questions in at most 40 turns, never tried to learn how the person writes, scheduled no check-in, and ended in a
`PROFILE.md` of seven fixed sections within 4 KiB. It learned only what the person typed, even when their connected
tools already showed most of it, and it produced nothing the person could use in the same session.

The research in `.planning/research/AGENT-ONBOARDING-IDEAL.md` (§ 1 evidence, § 6 the agreed flow) points the other way:

- **Infer, then confirm.** Conversational elicitation gets better answers than forms or self-written profiles, but
  probing costs patience. Hypotheses drawn from what the person actually did, confirmed or corrected by them, beat
  questions about a "typical day".
- **Tools first.** Asking which tools the person uses, then connecting them, lets the agent read before it asks and
  keeps the questions to what data cannot show.
- **First value in the session.** Time to first value decides activation; a shorter flow alone does not.
- **Proactivity invited, not inferred.** Unsolicited help lowers adoption unless the person asked for that kind of help;
  models over-interrupt by default. When and how the agent may write first has to be a stated answer, not a guess.

## Decision

1. **Entry screen.** On `/agent` with no personal agent, one action ("Preparar mi Alter" / "Set up my Alter") creates
   the agent and opens its chat, where the interview starts. The button needs no second confirmation; the typed path
   ("crea mi agente") keeps its confirmation. A quiet "Ahora no" / "Not now" collapses the screen and is remembered for
   7 days per organization and person on the device. The `cap`, `denied` and `off` cases show their sentences in the
   same panel without the action. Every string exists in Spanish and English through Today's existing `say`. Nothing
   else Today does is removed.
2. **The fog.** A CSS-only animated background of soft colour clouds in the product's tokens, light and dark. It moves
   only `transform`, has no JavaScript per frame and no new dependency, and is static under `prefers-reduced-motion`
   and in the blocked cases. It sits behind the hero and, more subtly, behind the agent chat's tray only while the
   interview runs, and nowhere else. Text never sits directly on the fog: only on surfaces measured at 4.5:1 or more.
3. **Interview v2.** The `onboarding` system skill gets a new version with this order: expectations in one message;
   the tools the person uses, as one open question; connecting what they named; a consented read; hypotheses the person
   confirms or corrects; the day-to-day only where data cannot answer; the person's voice; the last questions
   (boundaries, when to write unprompted, what is urgent, quiet hours); the profile card.
   - Connections go only through `ocw_connect` and the existing proxies; a tool that cannot be connected is said
     plainly, with the admin request or questions instead. No new outbound path.
   - The read covers only the scope stated per source before the person connects it (sent mail, not received;
     calendar a few weeks around today; messages the person wrote; titles of documents they edited; their own tasks).
     Raw content is never stored. The taint rules are unchanged: a turn that read outside content writes no memory;
     `ocw_profile_propose` stays allowed because the person reads every line. A read longer than one turn runs on the
     long-task tools.
   - Follow-up, automation and reminder cards are created only in a later turn the person starts with a plain reply,
     never in a reading turn.
   - The person's voice per channel and audience is now in scope: derived from their sent messages only, each voice a
     few descriptors and one sample sentence, confirmed or corrected by the person.
   - After Save the order is: one real result in the same session when a connection allows it, up to three follow-ups
     or automations proposed from observed patterns (each a card the person activates, edits or rejects), skills once
     (ADR-0131 point 9 still holds), and the offer of a day-7 "what did I get wrong?" check-in, created as a reminder
     only when the person says yes.
   - Kept from ADR-0062: one question per turn, every question skippable and skips final, `ocw_ask` chips for closed
     questions, a real request first, never HR or sensitive data, never approval rules from answers, never the profile
     in a plain message as if saved.
4. **Profile.** Three new sections join `PROFILE_SECTIONS`: `people` ("People you work with"), `howYouWrite` ("How you
   write") and `whenToReachYou` ("When I reach out"). Rendering order: Who you are, What you do, People you work with,
   Tools you use, Goals, How to talk to you, How you write, What I may do on my own, What I always ask first, When I
   reach out. Existing keys and headings are unchanged, so saved profiles still parse. The bound is 6 KiB
   (`MEMORY_LIMITS.profileBytes` 6,144) everywhere: API, web card and editor, `person_context` and the OpenClaw plugin.
   A profile over it is still refused, never truncated, and a likely secret is still refused. It is still carried
   whole every turn within `turnFileBytes` (8 KiB). `TURN_PERSON_CONTEXT_BYTES` goes from 8 KiB to 12 KiB so the
   interview's `person_context` keeps its lists beside a full profile.
5. **Limits.** `ONBOARDING_LIMITS.maxQuestions` 6 → 14 (soft guidance; the interview aims at 8 to 12 minutes) and
   `maxTurns` 40 → 60. The 14-day idle stop is unchanged.

Everything else in ADR-0062 § 1 and § 2 stands: who interviews and when, the anchor card, the `agent_onboarding` row,
`/perfil`, the one-card approval `memory.profile`, where `PROFILE.md` lives and that only the card writes it.

## Consequences

- Interview turns carry a longer skill and up to 4 KiB more `person_context`; ordinary turns are unchanged apart from a
  profile that can be up to 2 KiB longer.
- Profiles saved before this change render with Goals moved after Tools; their text is untouched.
- The OpenClaw plugin's mirror of the profile schema and limits changes in the same release; parity tests hold the two
  together.
- The profile card and editor read the limit and the sections from `@ocw/contracts`, so a future change is one edit.
- Phase 34 adds the conditional personal-messaging step to the skill; until then the skill says nothing about it.
- Nothing is migrated in the database.
