# ADR-0184 · Pulse and follow-ups from the chat, and one tap for Pulse on its screen

**Status** Accepted. Extends [ADR-0068](0068-background-work.md) and [ADR-0161](0161-the-agent-does-it-and-sets-ocw-up.md).

**Date** 2026-12-29

## Context

Pulse looks again at a person's open follow-ups in working hours and stays silent unless one needs them. It starts off.
Turning it on took a visit to Jobs, a form, a box to confirm the time zone and a review. People said that is a nuisance.
The agent could not help: `ocw_settings` had no operation for Pulse, and nothing told it what Pulse is or how it differs
from a watch ([ADR-0157](0157-a-watch-tells-only-what-matters.md)).

Pulse alone is empty: it looks at follow-ups, and those too were made only on their page, with a draft, criteria and a
review. "Tell me if they have not answered by Thursday" had no answer in the chat.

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

**Follow-ups are a fourth area of the same tool, `follow_ups`.** The agent reads the open ones and starts, changes, puts
off or finishes one. Each operation runs the functions of the page (create, revise, confirm, close, stop) as the person,
so the hash, the versions and the audit events, which carry ids and never the text, are the same.

**The chat follows a day, nothing else.** A follow-up started there has a text, a day from tomorrow on, and reminders if
they were asked for. Only a rule checks it, so it uses no model and reads no source. One that follows a card or a feed,
or that a model checks, can be read and finished in the chat. It is changed on its page, where its source and its cost
are reviewed. Drafts are neither listed nor confirmed.

**Finishing tells the truth.** The page closes a follow-up only with its evidence. "It is done" closes it when its day has
come. Before that it stops it, and the record says stopped.

**Its text is not a way around taint.** The agent reads that text again another day as the person's own. In a turn that
read outside content the tool refuses, and the agent writes the line and waits for a yes. In a later turn of that chat a
yes applies it only when the person wrote or saw that text. Otherwise the card waits. A kind of approval declares this
with `keeps`.

**Four things, told apart.** A reminder is one message at an exact time. A follow-up stays open and comes back on its day.
Pulse looks at the follow-ups. A watch reads a connected service. When Pulse is turned on with no follow-up, the agent
says that it has nothing to look at and offers to start the first one from what this conversation already named.

**It is offered once.** When it fits, the agent adds one sentence and notes in the person's memory that it did. Nobody
gets Pulse without asking for it.

## Consequences

- No schema change and no new scheduler, tool or kind of card. The tools reserved for a turn stay as they were.
- A follow-up does not know whether somebody answered. It brings the matter back on its day and the person says how it
  went. When the answer arrives in a service the agent can read, that is a watch.
- Without Pulse the notice comes on its day at the time the follow-up was started. With Pulse, at the first look that day.
- Settings and follow-ups share the limit of proposals a day.
- "Once" rests on the agent's memory and judgement, not on a stored flag.
- Pulse on for everyone from the start is not decided here. It would cost nothing today, but a later paid check would
  begin with people who never agreed to one.
