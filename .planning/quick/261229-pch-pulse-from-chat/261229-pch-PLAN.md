---
quick_id: 261229-pch
title: Pulse from the chat, and one tap on the screen
status: complete
adr: "0184"
migration: none
---

# Goal

A person turns Pulse on, slows it down or stops it by saying so to their agent, and one tap does it on the screen.
The agent may offer it once.

# What exists

- Pulse (ADR-0068) looks again at open follow-ups in working hours and is silent unless one needs a person. It starts off.
- Without a daily limit it uses no model. No production provider has a verified cost bound, so today it never spends.
- The screen needs three steps: set up, confirm the zone, review. `ocw_settings` (ADR-0161) has no operation for it.
- Watches (ADR-0157) read connected services. They stay the only way to look at mail, orders or projects.

# Decisions

- D-01 One operation, `me.pulse`: `enabled`, `days`, `start`, `end`, `intervalMinutes`, `timeZone`. No field for money.
- D-02 It runs `previewPulse` and `confirmPulse`, the functions of the screen, as the person, on the agent of the turn.
- D-03 Defaults are the last settings, else the screen's: Monday to Friday, 09:00 to 17:00, hourly, in the person's
  zone. With no known zone the change is refused and the agent asks.
- D-04 The daily limit is kept as it is. When it is above zero, a change that leaves Pulse on always shows its card.
- D-05 On the screen, "Turn on" does it with those values when the limit is zero. With a limit it opens the review.
- D-06 The agent offers it at most once and notes that in its memory. Nobody gets it turned on without asking.
- D-07 The guidance is its own file, `pulse-guidance.ts`, and says when to use Pulse, a watch or a scheduled task.
- D-08 Follow-ups are a fourth area, `follow_ups`, not a new tool: create, change and finish, through the page's functions.
- D-09 From the chat only a day is followed and only a rule checks it. Sources and model checks stay on the page.
- D-10 The text is read again another day, so after outside content it needs the person's own words or eyes (`keeps`).

# Tasks

1. Contracts: `me.pulse`, `pulseWhen`. Tests first.
2. API: `background/pulse-chat.ts`, wired to the `me` area with the agent of the turn. Integration tests first.
3. Plugin: `pulse-guidance.ts`, the tool's description. Tests first.
4. Web: one tap on Jobs and Follow-ups. Tests first, then desktop and phone captures.
5. Follow-ups: contracts, `background/follow-up-chat.ts`, `keeps`, the guidance that tells the four apart. Tests first.
6. ADR-0184, SUMMARY.
