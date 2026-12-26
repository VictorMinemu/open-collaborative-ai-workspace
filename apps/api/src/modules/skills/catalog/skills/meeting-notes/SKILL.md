---
name: meeting-notes
description: Turns a meeting transcript or rough notes into a short summary, the decisions taken, action items with an owner and a due date, and the open questions; use it right after a meeting.
version: 1.0.0
---

# Meeting notes

Turns what was said in a meeting into notes people can act on: a three-line summary, the decisions, the action items
(each with one owner and a due date) and the questions still open.

## When to use

- Right after a meeting, from a transcript, a recording's text, a chat log or someone's rough bullet points.
- When notes exist but nobody can tell what was decided or who does what next.
- Before the follow-up email: write the notes first, then send them (the work email skill helps with the message).
- Not for preparing a meeting: an agenda is a different job. Not for a long document that was not a meeting: use the
  document summary skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The source: transcript, notes or chat log.
2. The meeting's name, date and who attended (names or roles).
3. The readers: the attendees only, or people who were not there and need more context.
4. Any template the team already uses for notes.

If the date or attendees are unknown, leave a `‹date›` or `‹attendees›` placeholder and say so at the end. Never invent
a name, an owner or a deadline.

## Method

1. Read the whole source once before writing anything. Mark where the topic changes; each topic becomes one section.
2. Separate four kinds of statement: a decision (the group agreed, or the person with authority said so), an action
   (someone will do something), an open question (raised and not settled) and discussion (everything else). Only the
   first three go into the notes in full; discussion is compressed into the summary.
3. For each decision, write it as a complete sentence that stands alone ("The launch moves to the second week of the
   month"), not as a fragment ("launch: later"). Record who decided when it matters.
4. For each action, name exactly one owner and a due date. If the source gives a vague time ("soon", "next week"),
   turn it into a date only when the meeting date makes it unambiguous; otherwise write "due date not agreed". If two
   people share a task, pick the one who said they would drive it and list the other as a helper.
5. Phrase actions as a verb and a result ("Send the revised budget to finance"), never as a topic ("budget").
6. Keep open questions as questions, each with the person expected to answer it when one was named.
7. Write the summary last, in at most three lines: why the meeting happened, what changed, what happens next.
8. Remove filler, repetition, small talk and anything said off the record. Keep numbers, names of documents and
   dates exactly as they were said.
9. When something in the source is unclear or contradictory, keep both versions and flag it under open questions rather
   than choosing one.

## Quality checks

- [ ] Every action item has exactly one owner and either a due date or "due date not agreed".
- [ ] Every decision reads as a full sentence someone who missed the meeting understands.
- [ ] Nothing in the notes is absent from the source: no invented owners, dates or decisions.
- [ ] The summary is three lines or fewer and mentions the most important decision.
- [ ] Numbers, dates and document names match the source exactly.
- [ ] Open questions are phrased as questions.
- [ ] The notes fit on one screen for a meeting under an hour; longer meetings use one section per topic.

## Output format

```markdown
# ‹Meeting name› - ‹date›

**Attendees:** ‹names or roles›

## Summary
‹Line 1: why we met.›
‹Line 2: what changed or was decided.›
‹Line 3: what happens next.›

## Decisions
1. ‹Decision as a full sentence.› (‹who decided, if relevant›)

## Action items
| Action | Owner | Due |
|--------|-------|-----|
| ‹Verb and result› | ‹one person› | ‹date or "due date not agreed"› |

## Open questions
- ‹Question?› (‹who answers›)

## Notes by topic
### ‹Topic›
- ‹Key point, number or argument worth keeping›
```

End with one line listing any placeholder left in the notes, so the person knows what to fill in.
