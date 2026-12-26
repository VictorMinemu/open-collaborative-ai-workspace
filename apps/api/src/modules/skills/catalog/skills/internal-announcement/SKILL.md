---
name: internal-announcement
description: Writes an internal announcement that says what changes, why, who is affected, what each group must do and where to ask, for a mixed audience of employees; use it for organisational, policy, process or tool changes.
version: 1.0.0
---

# Internal announcement

Produces a message to employees that everyone can act on: what is changing and when, why, who it affects, what each
group must do by which date, and where to ask questions.

## When to use

- For changes inside the organisation: a reorganisation, a new policy, a process or tool change, an office move, a
  leadership change, a benefit update.
- When the audience is mixed (different teams, levels, locations or languages) and must understand the same thing.
- Not for a regular digest of news: use the newsletter skill. Not for external news: use the press release skill. Not
  for an incident affecting customers: use the crisis statement skill. For a sensitive change affecting specific
  people (layoffs, pay), tell those people first and in person; this message comes after.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. What changes, from when, and what stays the same.
2. Why the change is being made.
3. Who is affected and how, by group.
4. What people must do, by when, and what happens if they do not.
5. Who sends it, through which channel, and where questions go.

If the reason is not given, ask for it: an announcement without a reason is read as hiding one. If the person cannot
share the reason, say what can be said and avoid inventing one.

## Method

1. Put the change in the subject and the first sentence: "From ‹date›, expense claims move to ‹new process›". Readers
   who stop after one line must know what happened.
2. Say why in two or three sentences, in terms of what it solves for the company and for employees. Be honest about
   trade-offs; people notice when a loss is described as a benefit.
3. Say who is affected and how, group by group. A table works well when impact differs. State explicitly who is not
   affected, so they can stop reading.
4. List what each group must do as numbered actions with dates. If no action is needed, say "No action needed".
5. Answer the three or four questions people will ask first (pay, jobs, workload, timing, tools). Anticipating them
   prevents a flood of private messages and rumours.
6. Say where to ask: a named contact or channel, office hours or a session with a date. Name a person, not just a
   mailbox, for anything sensitive.
7. Write for a mixed audience: plain words, no internal acronyms without explanation, short sentences, no jokes about
   sensitive changes. Keep the main message under about 300 words; put details in a linked document placeholder
   ‹link: details›.
8. Match the sender to the weight of the change: the person accountable for it signs it. Check that managers received
   the message, and talking points, before it reaches their teams.

## Quality checks

- [ ] The change and its date are in the subject and the first sentence.
- [ ] The reason is stated honestly, including trade-offs.
- [ ] Each affected group knows its impact, and unaffected groups are told so.
- [ ] Every required action has a date; "no action needed" is stated where true.
- [ ] A named person or channel is given for questions.
- [ ] Managers are briefed before the announcement goes out.
- [ ] The main message is about 300 words or fewer and uses no unexplained acronyms.

## Output format

```markdown
**Subject:** ‹What changes and when›

‹One-sentence summary of the change and its date.›

## Why
‹Two or three sentences.›

## Who is affected
| Group | What changes for you | What to do | By |
|-------|----------------------|------------|----|
| ‹group› | ‹impact› | ‹action or "No action needed"› | ‹date› |
Not affected: ‹groups›

## What stays the same
- ‹…›

## Questions you may have
**‹Question?›** ‹Answer.›

## Where to ask
‹Named person or channel; session on ‹date››

‹Sender name, role›

---
Before sending: managers briefed on ‹date›; details at ‹link: details›
```
