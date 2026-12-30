# ADR-0184 · Pulse from the chat, and one tap on its screen

**Status** Accepted. Extends [ADR-0068](0068-background-work.md) and [ADR-0161](0161-the-agent-does-it-and-sets-ocw-up.md).

**Date** 2026-12-29

## Context

Pulse looks again at a person's open follow-ups in working hours and stays silent unless one needs them. It starts off.
Turning it on took a visit to Jobs, a form, a box to confirm the time zone and a review. People said that is a nuisance.
The agent could not help: `ocw_settings` had no operation for Pulse, and nothing told it what Pulse is or how it differs
from a watch ([ADR-0157](0157-a-watch-tells-only-what-matters.md)).

Most of those steps protect money. With the daily limit at zero, where it starts, Pulse uses no model, and no production
provider has the verified cost bound ADR-0068 asks for. There is nothing to protect in that case.

## Decision

**One settings operation, `me.pulse`.** It turns Pulse on or off and changes its days, hours, interval and time zone, for
the agent the person is talking to. It runs the preview and the confirmation of the screen, as that person, so the
version checks, the hash, the audit events and the cancelled queue are the same. ADR-0161's limits apply: only the
owner's private turns, never after outside content, and a receipt or a card for each change.

**The daily limit is not in it.** The operation has no field for money and keeps the limit as it is. When that limit is
above zero, a change that leaves Pulse on always shows its card, with the most it may spend a day. Turning it off never
needs one.

**Usual hours, never a guess.** Turning it on uses the last settings, or Monday to Friday, 09:00 to 17:00, every hour, in
the person's time zone. When the platform does not know the zone, the change is refused and the agent asks. New hours
alone never turn Pulse on.

**One tap on the screen.** "Turn on" does the same with the hours written above the button. With a limit above zero it
opens the review instead. The form stays, as "Change settings", and Pulse is also on the Follow-ups page.

**The agent chooses by what the person wants to hear about.** Follow-ups are Pulse. Mail, orders and projects are a watch.
"Every morning, what is pending" is Pulse once a day when they have follow-ups, else a daily task.

**It is offered once.** When it fits, the agent adds one sentence and notes in the person's memory that it did. Nobody
gets Pulse without asking for it.

## Consequences

- No schema change and no new scheduler, tool or kind of card.
- Pulse still looks only at follow-ups, and the agent has no tool to create one. With none, it says so.
- "Once" rests on the agent's memory and judgement, not on a stored flag.
- Pulse on for everyone from the start is not decided here. It would cost nothing today, but a later paid check would
  begin with people who never agreed to one.
