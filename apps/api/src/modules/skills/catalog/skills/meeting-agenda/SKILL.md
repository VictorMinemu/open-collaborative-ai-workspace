---
name: meeting-agenda
description: Writes a meeting agenda with a clear objective, timeboxed items with owners, pre-reads, decisions needed and the right attendees, for an executive assistant or a project manager to send ahead.
version: 1.0.0
---

# Meeting agenda

Produces an agenda that makes a meeting worth holding: the objective, who needs to attend and why, the items in a
sensible order with a timebox, an owner and the expected outcome for each, the pre-reads and the decisions the meeting
must take. It works for an executive assistant preparing a leader's meeting and for a project manager running a
working session.

## When to use

- Before any meeting of more than three people or longer than 30 minutes: a leadership meeting, a steering group, a
  project kickoff, a client review, a planning session.
- When recurring meetings drift, run over or end without decisions.
- When an executive asks for "an agenda for Thursday" with only a topic.
- Not for notes afterwards: use the meeting notes skill. Not for finding a time: meeting scheduling fits better. Not
  for running a retrospective: the retrospective skill has its own session plan.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The purpose: what must be different when the meeting ends (a decision, an agreed plan, shared information).
2. The date, length and format (in person, remote, hybrid).
3. The topics people want to cover and who raised each.
4. Who is invited, and who decides if a decision is needed.
5. Documents that exist and should be read beforehand.

If the length is not given, propose 30 minutes for one decision and 60 for a working session. If there is no purpose
that needs people together, say so and suggest an update in writing instead.

## Method

1. Write the objective as an outcome in one sentence ("Agree the launch date and the budget for the pilot"). If you
   cannot write one, the meeting probably should not happen yet.
2. Classify each item by the outcome it needs: decision, discussion (input for a later decision) or information.
   Move information-only items to a written pre-read or to the end, with two minutes each at most.
3. Order the items: decisions that unlock other items first, the hardest item while energy is highest (in the first
   half), information last. Keep a recurring meeting's standing items short and at the start (actions review).
4. Timebox every item and leave about 10% of the time free for overrun and wrap-up. The timeboxes must add up to the
   meeting length. Five items is a practical maximum for an hour.
5. Give each item one owner who presents or leads it and states the outcome wanted ("Decision: approve option B";
   "Input: risks we have missed"). For decisions, name the decider in the item.
6. List the pre-reads with their owner and the time they need, and send them with the agenda at least one working
   day before (two for board or client meetings). State that the meeting assumes they have been read.
7. Check attendees: each person is there to decide, contribute to a named item or represent a team. Mark optional
   attendees and suggest that people needed for one item join only for that slot.
8. Close with a wrap-up slot: confirm decisions, action items with owners and dates, and what goes in the notes. Name
   the note-taker in advance.
9. For an executive's meeting, add a short briefing line for them per item: who raised it, what they will be asked,
   and the position or background they need.

## Quality checks

- [ ] The objective is one sentence describing an outcome.
- [ ] Every item has an owner, a timebox and its outcome type (decision, discussion or information).
- [ ] Timeboxes add up to the meeting length with about 10% left free.
- [ ] Every decision item names its decider.
- [ ] Pre-reads are listed with owners and a send-by date.
- [ ] Every attendee has a reason to be there; optional ones are marked.
- [ ] A wrap-up slot and a note-taker are included.

## Output format

```markdown
# ‹Meeting name›
**Date:** ‹date, time, time zone› · **Length:** ‹minutes› · **Where:** ‹room or video›

**Objective:** ‹one sentence outcome›

**Attendees:** ‹name or role› (decides), ‹name or role›, ‹name or role› (optional, item ‹n› only)
**Note-taker:** ‹name or role›

## Pre-reads (send by ‹date›)
- ‹Document› (‹owner›, ‹minutes to read›)

## Agenda
| # | Time | Item | Owner | Outcome |
|---|------|------|-------|---------|
| 1 | ‹min› | Actions from last meeting | ‹owner› | Information |
| 2 | ‹min› | ‹item› | ‹owner› | Decision: ‹what›, decided by ‹who› |
| 3 | ‹min› | ‹item› | ‹owner› | Discussion: ‹input wanted› |
| 4 | ‹min› | Wrap-up: decisions, actions, notes | ‹chair› | Confirmation |

## Decisions needed
1. ‹Decision› (decider: ‹who›)
```

Optional, for an executive:

```markdown
## Briefing
- Item ‹n›: raised by ‹who›; you will be asked ‹question›; background ‹two lines›
```
