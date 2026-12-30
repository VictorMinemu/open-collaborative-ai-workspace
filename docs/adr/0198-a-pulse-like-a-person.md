# ADR-0198 · A Pulse like a person

**Status** Accepted. It supersedes, only where they conflict, parts of
[ADR-0068](0068-background-work.md), [ADR-0146](0146-proactive-onboarding.md) and [ADR-0184](0184-pulse-from-the-chat.md)
(see "What changes"), and makes one exception to
[ADR-0161](0161-the-agent-does-it-and-sets-ocw-up.md). Extends [ADR-0157](0157-a-watch-tells-only-what-matters.md).

**Date** 2026-12-30

## Context

People asked for an agent that speaks first, as a colleague would: "you have this mail from so-and-so", what matters this
morning, "did you agree on a date?". Pulse does not do that. It looks only at follow-ups, uses no model, starts off and
sends one fixed sentence that leads nowhere. Watches read accounts and stay silent well, but each one is asked for,
speaks in its own chat, writes a list, and answering there does little.

Research on products and studies of 2026 points the same way. One conversation works better than a page of cards. Too many
messages at a bad time is the main complaint. Models speak more than they should when asked "is there anything to say?".
Many wrong messages are wrong in fact: the matter was already answered or belonged to somebody else. No study measured how
many messages a day people accept from a personal agent at work.

## Decision

**The agent judges and the server proves.** The agent decides what matters, when to come back and what to write, with the
context of its person. The server decides who may, what may be read, hours, limits, duplicates, cost and whether what the
message says still holds. No topic, phrase or service has a rule of its own. The check that costs nothing may say only
"nothing new happened", never "this does not matter".

**On, and introduced.** Where the company switched it on, every member with a personal agent gets Pulse. Its first message
says what it looks at, when it writes and how to stop it. The company switch starts off on every installation and an
administrator turns it on. A person who stops it is never signed up again, and their stop covers the Pulse of ADR-0068
too, which would otherwise go on the day the company switches this one off. A Pulse that stopped because the person lost
access or the agent was disabled is not a no: the two are told apart by who switched it off.

The introduction comes the same day when Pulse is switched on inside the person's hours with time left to answer, and at
the start of their next working day otherwise. If something already matters, the introduction carries it, and that counts
as told like in any other message.

**What it reads.** From the first day, what its owner can already see in Tandem and the owner's own private chats with that
agent, to remember what they left open. Chats that are shared, incognito, archived or marked by outside content are left
out. The list of what it has on its mind is visible, and one sentence corrects it. Connected accounts are read only after
a yes that names them. An account connected later needs its own. Company services stay out, as ADR-0182 says.

**A wake reads and reports.** The server looks every few minutes without a model. When something is new, a small model
answers one closed question: now, or at the next planned moment. For a new message it reads its first words, at most 240
characters, marked as somebody else's, only of what the person may already read, and they are not stored. Then the agent
wakes, with tools that read and one way to speak, `ocw_pulse_report`. Everything else it writes is dropped. A report
with no message is a success. The turn cannot send, open a link, save memory, propose or change anything.

**What a request is about.** No tool of a wake reads the requests colleagues send, so the wake and both small questions get
their first words, under the same limits. They are somebody else's, so they mark the wake.

**Two looks before it interrupts.** A separate call, without tools and without the agent's reasons, answers whether a
sensible colleague would send this now. It sees what the person said lately and what the agent has in mind, because a
message can only be judged beside them. A no keeps it for the next wake, which judges it by itself: the person never saw
it, so nothing takes it for said, not this look, not the day's limit and not the agent when they ask why it wrote. Then the server checks again the switch, the
hours, the limit, what was already told, that the item is still open and that the person closed no matter meanwhile,
dropped or done: whether the message is about that matter only its words say, so it waits for the next wake. A matter the
agent closes in the same report does not count. The question is asked once,
by one look at a time, so a repeated or interrupted job never sends what the answer holds back. With no small model
available the agent's judgement stands and the record says so.

**Told again only when promised.** What was told is not told again. The exception is a matter whose own time came after it
was told, and only if the person answered in that chat since. Each new telling needs another answer.

**No secrets.** A report with something that looks like a password or a key is refused before anything is stored, and the
agent may report again without it. What surrounds a message loses its secrets where it is read, so the second look is
never skipped because of what somebody once wrote.

**Nothing about a person from their name.** Whether somebody is a man or a woman is a fact like a date: the agent says it
only when something it read does, in any language. No list of names or words checks it. The evaluation counts it as an
invention.

**One chat, and answers work.** All of it happens in one private chat. The person's reply is an ordinary turn. An action
follows ADR-0150: the exact thing was shown and the person said yes, else a card. An answer inside a mail
thread carries an id nobody can read, so it asks for one tap. A yes covers only what the person could read, so a draft
carries its recipient, its subject and the account it leaves from. What only the person can decide stays in it as a gap that
the agent names in its report, and that includes their yes or no to what somebody asks. The second look sees those gaps
and waits for a draft that already gives, in its subject too, what one of them leaves open, or that has one nobody named. The platform shows such a draft as
unfinished, so no yes covers it: the agent fills it with them and shows it whole. The server keeps the gaps of what it
posted, so this holds also where ADR-0150 compares no text: after such a draft, what goes out from this chat to other
people was written by the person or shown to them whole, else a card. This lasts the 30 days the report is kept, also once
the finished draft went out: telling it from any other text would take a comparison that could be fooled, and the cost is
one card more when the agent did not show the text first. In any other chat the agent gets the message without a draft that
has gaps or does not fit, so it has none to copy. Less of Pulse applies at once, always, because it can only
reduce. More of Pulse is a card, or the person's own words while the chat holds nothing from outside. Text from outside is
never a yes.

**An exception to ADR-0161, for one operation in one chat.** There `ocw_settings` is withdrawn once outside content
entered a chat. The chat of Pulse holds mail almost from the first day, so the person could never ask it for more. In
that chat, and only there, the tool stays, under four rules the server checks on each call, whatever the tool list says:

1. Only `me.pulse`. Every other operation is refused there, and in every other marked chat nothing changes.
2. What widens Pulse always waits for its card. The platform writes the exact values on it, never a text of the agent,
   and no yes in the chat takes the place of the tap.
3. One such card is open at a time. After a no, or a card nobody answered, the same chat cannot propose more for seven
   days, so a mail cannot insist. The person can still change it in Settings.
4. A wake never has the tool. Only a turn that the person's own message started has it.

**Limits.** By default 5 messages and 8 wakes a day, Monday to Friday, in the person's hours and zone. Days off are
respected. Something urgent at night waits, unless the person asked otherwise. A company may set lower limits, never force
Pulse on a person.

**Who pays.** The agent's own model, with an allowance of turns apart from the person's. Pulse stops before their work
does. The small questions use the person's small model or, without one, the organization's subscription pool. This is the
decision ADR-0114 and ADR-0115 ask for each new use of that pool.

**Its own rows.** Pulse is not an automation: it would use one of a person's ten, show in lists, be edited as a schedule
and disappear with its agent, and the person's no with it. It keeps the minute tick of `background`, with a claim of its
own because everybody has a look every ten minutes or so, and a turn origin of its own.
Its wakes do not count against the agent's daily turns, so a company that turns it on allows up to its wakes on top.

**Checking an account without a model.** The agent may ask the server to repeat a call it made in that wake. The server
repeats only that call, only with a tool declared read-only, and compares a keyed hash. So there is no code for one mail
service or another. The arguments of those calls are kept sealed, for that alone, and deleted with the yes. What changed
goes once to the small model and is not stored.

**Leaving.** Deactivating a person or an agent ends the wake at work and keeps the person's decision, which passes to
their next agent. Everything goes with the membership. The export of a person's data holds memory, files, tasks and
skills. It has no category for follow-ups or preferences, and Pulse adds none: its messages stand in the person's chat and
its open matters are read there by asking.

**What others can see.** Audit gets ids, counts and cost. Never messages, matters, topics or silences. The company page has
the switch and no totals: in a small company a total points at one person.

## What changes

- ADR-0184: "Nobody gets Pulse without asking for it" and "it is offered once" no longer hold where the company switched
  it on. `me.pulse` stays and drives this Pulse.
- ADR-0146: proactivity invited by a stated answer. Now the answer in the interview sets it, "never" leaves it off, and
  nobody else is asked first.
- ADR-0068: its Pulse, with a zero daily allowance and a cost bound per call, gives way to this one, limited by turns. Its
  follow-ups, evidence and missions stay.
- ADR-0150: one more case for a card, in the chat of Pulse alone: the agent left there a draft with gaps.
- ADR-0161: `ocw_settings` stays in the marked chat of Pulse for `me.pulse` alone, under the four rules above.
- ADR-0157: there, what one mail said never reaches the next check. Here the open matters and the last messages do. What
  came from outside keeps its mark, set by the server, and marks every wake or chat that reads it. Watches do not change.
- ADR-0065: reviewing the person's own chats with their agent, to know what they left open, needs no separate consent
  inside this Pulse. Learning from them still does.

## Alternatives

- **OpenClaw's heartbeat.** It would bypass the Control Plane's permission, delivery and audit. It stays off.
- **More on top of watches.** A watch answers a request and keeps its place. Making it carry this would give two meanings
  to one thing.
- **Fixed weights and kinds of notice.** Easier to test, and it fails at the first case nobody wrote.
- **A silent trial week.** Rejected by the owner. A set of cases on the real models comes before the release instead,
  Claude and GPT apart, with the bar and the held-back cases written before the first run.

## Consequences

- An installation that never turns the switch on sees no change.
- Cost is estimated at 0.58 to 1.08 USD per person and working day at list prices for 4 to 8 wakes. Measured tokens
  replace it before release. A subscription pays in allowance, not per call.
- A mail can still make the agent write something false and believable. It cannot make it act. Payment changes are always
  told as something to verify.
- Google's own limits allow about 25 people for each Google project at one check every 30 minutes. A larger company needs
  its own project or fewer checks.
- Right to disconnect and information to employees need legal review before a client company turns it on.
- The limits of 5 and 8 are ours, untested with people.
