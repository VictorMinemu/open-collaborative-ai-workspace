---
name: one-on-one
description: Prepares and records a manager and employee one-on-one with a shared agenda, check-in, priorities, blockers, feedback both ways, growth topics, and notes with follow-ups; use it before and after each one-on-one.
version: 1.0.0
---

# One-on-one

Prepares a one-on-one that belongs to the employee more than the manager, and records it so follow-ups do not get
lost: a short agenda, a check-in, priorities, blockers, feedback in both directions, a growth topic now and then, and
notes with owned actions.

## When to use

- Before a regular one-on-one, to build the agenda from the last notes and anything new.
- Right after it, to turn rough notes into a record both people can see.
- When one-on-ones have become status updates and someone wants them to be useful again.
- Not for the formal review at the end of a cycle (use the performance review skill) or a group meeting (use the
  meeting agenda or meeting notes skills).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. Who is preparing: the manager or the employee.
2. The notes and open follow-ups from the last one-on-one.
3. Topics either person already wants to raise.
4. The length and frequency (default: 30 minutes, weekly or every two weeks).

If there are no previous notes, start a fresh record. Keep personal matters the employee shares in confidence out of
the shared notes unless they ask for them to be recorded, and never note health or family details.

## Method

1. Build the agenda from three sources in this order: the employee's topics, open follow-ups from last time, then the
   manager's topics. Keep it to three or four items; the employee's items go first so they are never squeezed out.
2. Open with a two-minute check-in: how are things going, energy and workload on a simple scale. Watch for a pattern
   across sessions (three low readings in a row deserves its own conversation), not one bad week.
3. Review priorities briefly: are the top two or three things still the right ones? Status that could be written in
   a message should not take the meeting; ask for it in writing beforehand.
4. Work blockers into actions: for each, what is blocked, what has been tried, and who removes it. A manager-owned
   action is the most common and most often forgotten outcome; write it down.
5. Exchange feedback both ways. The manager gives one specific observation (situation, behaviour, impact) and asks
   one question back, such as "What is one thing I could do differently that would help you?".
6. Once a month, spend the time on growth instead of work: what the person wants to get better at, the next role
   they are curious about, and one experience that would build toward it.
7. Close with actions: each with one owner and a date. Read them back in the last two minutes.
8. Write the notes the same day in the shared record, newest on top, and carry open actions to the next agenda.

## Quality checks

- [ ] The employee's topics are first on the agenda.
- [ ] The agenda has no more than four items and leaves time for feedback.
- [ ] Every blocker discussed ends with an action that has one owner and a date.
- [ ] Feedback is specific (situation, behaviour, impact) and went in both directions.
- [ ] Open actions from last time are either closed or carried forward, never silently dropped.
- [ ] The shared notes contain nothing private the employee did not agree to record.

## Output format

```markdown
# One-on-one: ‹manager role› and ‹employee role› · ‹date›

## Agenda
1. ‹Employee topic›
2. ‹Open follow-up›
3. ‹Manager topic›

## Check-in
Energy: ‹1-5› · Workload: ‹1-5› · ‹one line›

## Priorities
- ‹Priority› - ‹still right? change?›

## Blockers
| Blocker | Tried so far | Action | Owner | Due |
|---------|--------------|--------|-------|-----|

## Feedback
- Manager to employee: ‹situation, behaviour, impact›
- Employee to manager: ‹what would help›

## Growth (monthly)
‹goal, next experience›

## Actions
- [ ] ‹action› - ‹owner› - ‹date›

## Carried from last time
- ‹action›: ‹closed or carried›
```
