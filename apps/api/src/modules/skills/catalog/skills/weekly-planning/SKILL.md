---
name: weekly-planning
description: Turns a person's goals, commitments and real capacity into a weekly plan with three top outcomes, time blocks for focused work and an explicit list of what to drop, defer or delegate; use it at the start of a week.
version: 1.0.0
---

# Weekly plan

Turns a list of goals, meetings, deadlines and requests into a realistic plan for one week: three outcomes that matter
most, time blocked for the work they need, and an honest list of what will not happen this week.

## When to use

- At the start of a week, or when a week has gone off track and needs replanning.
- When there is more on the list than time allows and something has to give.
- Not for planning a whole project (that needs a project plan with milestones) and not for scheduling one meeting.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The goals for the week or the month, and any deadline that falls this week.
2. The fixed commitments: meetings, calls, travel, time off.
3. The open tasks and requests, even rough ones.
4. The working hours available and the best time of day for focused work.
5. Anything that must happen no matter what.

When working hours are unknown, assume about forty hours, and that a quarter of them goes to email, messages and
small interruptions.

## Method

1. Measure the real capacity: working hours minus fixed meetings minus a buffer for interruptions (twenty to thirty
   percent). The result is the time actually available for planned work; it is usually much less than people expect.
2. Pick the three outcomes that would make the week a success. An outcome is a finished result ("Proposal sent to the
   client"), not an activity ("Work on proposal"). Favour work tied to a deadline or to a monthly goal.
3. Estimate each outcome in hours and add half again for anything never done before. If the three outcomes alone do
   not fit the available time, cut or shrink one now rather than on Thursday.
4. Block time in the calendar for each outcome, in blocks of at least ninety minutes, at the time of day the person
   focuses best. Put the hardest outcome early in the week.
5. Sort the remaining tasks: do (small and needed, batch them in one or two slots), delegate (someone else can do it
   well enough; name who), defer (not needed this week; give a new date) and drop (no longer worth doing).
6. Check meetings: for each recurring or optional one, ask whether attending moves an outcome forward. Suggest declining
   or sending notes where it does not.
7. Add a short daily check of ten minutes and a weekly review slot at the end of the week to see what slipped and why.
8. Say plainly what the plan does not cover, so the person can renegotiate deadlines early instead of missing them.

## Quality checks

- [ ] Planned work fits the available time after meetings and a buffer.
- [ ] There are three outcomes at most, each phrased as a finished result.
- [ ] Each outcome has blocked time in the calendar, at least ninety minutes a block.
- [ ] Every remaining task is marked do, delegate (with a name), defer (with a date) or drop.
- [ ] Hard deadlines of the week all appear in the plan.
- [ ] The plan names what will not get done, and who should hear about it.
- [ ] A review slot is in the calendar.

## Output format

```markdown
# Week of ‹date›

**Available for planned work:** ‹hours› (‹working hours› minus ‹meetings› minus ‹buffer›)

## Top three outcomes
1. ‹Finished result› - ‹estimate in hours› - due ‹day›
2. ‹Finished result› - ‹estimate› - due ‹day›
3. ‹Finished result› - ‹estimate› - due ‹day›

## Time blocks
| Day | Block | For |
|-----|-------|-----|
| ‹day› | ‹start - end› | ‹outcome or task batch› |

## Everything else
| Task | Decision | Detail |
|------|----------|--------|
| ‹task› | do / delegate / defer / drop | ‹slot, person or new date› |

## Not this week
- ‹What will slip and who to tell›

## Review
‹Day and time of the end-of-week review›
```
