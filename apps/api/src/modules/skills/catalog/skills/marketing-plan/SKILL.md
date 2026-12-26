---
name: marketing-plan
description: Builds a marketing plan for a quarter or a year with goals tied to business targets, the audience, positioning, a channel mix with a budget split, a calendar and the metrics to track; use it when planning a period of marketing work.
version: 1.0.0
---

# Marketing plan

Produces a plan a marketing team can run for a quarter or a year: goals that trace back to a business target, the
audience and positioning, the channel mix with a budget split, a calendar of major moments and the metrics reviewed
each month.

## When to use

- At the start of a year, a quarter or a new market, when the team needs one agreed plan.
- When the budget is approved but nobody has decided where it goes, or when results drift and the plan needs a reset.
- Not for one campaign: use the campaign brief skill. Not for deciding what the product stands for: settle that first
  with the positioning skill. Not for reporting results: use the marketing report skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The business target the plan serves (revenue, new customers, sign-ups, retention) and the period.
2. The budget, or a range, and the team's size and skills.
3. Who the buyers are and how they usually buy (self-serve, sales-led, through partners, in store).
4. What ran last period and what it produced, even roughly.
5. Fixed dates: launches, events, seasons, price changes.

If the budget is unknown, plan three levels (lean, expected, ambitious) and say which assumptions change between them.
If there is no history, mark every target as a first estimate to recalibrate after the first month.

## Method

1. Start from the business target and work backwards through the funnel. Example: 120 new customers at a 20 percent
   close rate needs 600 qualified leads; at a 10 percent lead-to-qualified rate, 6,000 leads. Write the conversion
   rates you used and where they came from (history, benchmark, guess) so they can be challenged.
2. Set three to five marketing goals, each with a metric, a baseline, a target and a date. A goal without a baseline is
   an aspiration; say so and set a measurement goal for the first month instead.
3. Describe the audience as one to three segments, each with the job they are trying to get done, the trigger that
   starts their search and where they look for answers. Choose a primary segment; the rest get a smaller share.
4. Restate the positioning in two lines (for whom, the value, why believe it). If it does not exist, flag the gap: a
   channel plan cannot fix an unclear message.
5. Choose channels by fit, not habit. For each candidate, judge reach in the segment, cost per result, time to effect
   (paid search is fast; search content and community take months) and the team's ability to run it. Keep the number
   of channels to what the team can do well; three run well beat seven run thinly.
6. Split the budget. A useful default is about 70 percent on channels with proven returns, 20 percent on promising ones
   being scaled and 10 percent on tests, each test with a stop rule. Hold back a reserve of 5 to 10 percent for what the
   first month teaches. Include people and tools, not only media.
7. Lay out the calendar by month: the fixed dates first, then the campaigns that support them, then always-on work.
   Avoid two major launches in the same fortnight unless the audiences differ.
8. Define the metrics in a tree: one top metric tied to the business target, two to four leading indicators per
   channel, and the review rhythm (weekly for paid, monthly for the plan, quarterly for the mix).
9. List the risks and assumptions that would change the plan most, with the signal that would trigger a change.

## Quality checks

- [ ] Every goal names a metric, a baseline (or "no baseline yet"), a target and a date.
- [ ] The funnel arithmetic from leads to the business target adds up and states its rates.
- [ ] The budget split sums to the total, includes people and tools, and keeps a reserve.
- [ ] Each channel has a stated reason tied to the primary segment, not just "we always do it".
- [ ] Every test has a budget cap and a stop or scale rule.
- [ ] The calendar shows no unexplained clash between major moments.
- [ ] Nothing is presented as a benchmark unless the person supplied it or it is labelled as an assumption.

## Output format

```markdown
# Marketing plan - ‹period›

## Business target
‹Target, period, and how marketing contributes.›

## Funnel math
| Stage | Volume needed | Rate to next stage | Source of rate |
|-------|---------------|--------------------|----------------|
| ‹stage› | ‹n› | ‹percent› | ‹history, benchmark or assumption› |

## Goals
| Goal | Metric | Baseline | Target | By |
|------|--------|----------|--------|----|

## Audience
- **Primary:** ‹segment, job to be done, trigger, where they look›
- **Secondary:** ‹segment›

## Positioning
‹For whom, the value, why believe it.›

## Channel mix and budget
| Channel | Role | Budget | Share | Leading metric | Stop or scale rule |
|---------|------|--------|-------|----------------|--------------------|
| Reserve | ‹for learning› | ‹amount› | ‹percent› | - | - |

## Calendar
| Month | Fixed dates | Campaigns | Always-on |
|-------|-------------|-----------|-----------|

## Measurement and reviews
‹Top metric, leading indicators, review rhythm.›

## Risks and assumptions
- ‹Assumption› - watch ‹signal›, change ‹what› if it fails.
```
