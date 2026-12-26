---
name: marketing-report
description: Writes a marketing report that shows KPIs against target, the drivers that moved them, the insights and the next actions, for a reader with two minutes; use it for a weekly, monthly or campaign performance review.
version: 1.0.0
---

# Marketing report

Produces a performance report a busy reader understands in two minutes: the headline, KPIs against target, what drove
the change, what it means and what the team will do next, with the detail below for those who want it.

## When to use

- For a weekly, monthly or quarterly marketing review, or at the end of a campaign.
- When numbers exist in exports and dashboards but nobody has said what they mean.
- Not for planning the next period from scratch: use the marketing plan skill. Not for the statistics of a single
  experiment: use the A/B test analysis skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The period, the reader (leadership, the marketing team, a client) and their main question.
2. The data: KPIs with actuals, targets and the previous period, by channel if possible.
3. Spend by channel, if cost metrics are in scope.
4. Anything unusual in the period (launch, outage, price change, tracking change, seasonality).
5. The decisions the reader may need to take.

If targets are missing, compare with the previous period and the same period last year, and say that no target was
given.

## Method

1. Check the data before interpreting it: totals that match the source, the same definitions as last report, tracking
   changes, partial days. A sudden jump of more than about 30 percent is a tracking question before it is a success.
2. Lead with the KPIs tied to the business goal (pipeline, revenue, customers, sign-ups), then the channel metrics that
   feed them. Leave vanity metrics out unless the reader asked for them.
3. For each KPI, show actual, target, the gap as a percentage, the previous period and a status (on track, at risk, off
   track). Use one rule for status, for example within 5 percent of target is on track and more than 15 percent below
   is off track, and state it.
4. Explain the drivers of each material change by decomposition: volume against rate (more traffic or better
   conversion), mix (which channel or segment moved), price or cost, timing and one-offs. Name the driver with its
   number ("conversion fell from 3.1 to 2.4 percent after the pricing page change") instead of adjectives.
5. Separate what is known from what is suspected. Mark a cause as confirmed only when the data shows it; otherwise
   write it as a hypothesis with the check that would confirm it.
6. Turn findings into insights: what the reader should believe now that they did not before. Three insights at most.
7. Write next actions with an owner and a date, each linked to an insight. Include what to stop, not only what to add.
8. Write the headline last: two or three sentences answering "are we on track, why, and what are we doing about it".

## Quality checks

- [ ] The headline answers on track or not, why, and what happens next, in three sentences or fewer.
- [ ] Every KPI shows actual, target or comparison, gap and status under one stated rule.
- [ ] Every material change has a driver with a number, labelled confirmed or hypothesis.
- [ ] Data caveats (tracking changes, partial periods, definition changes) are stated.
- [ ] There are three insights at most, each tied to an action with an owner and a date.
- [ ] A reader who stops after the first section still has the full picture.

## Output format

```markdown
# Marketing report - ‹period›

## Headline
‹Two or three sentences: status, main reason, main action.›

## KPIs
| KPI | Actual | Target | Gap | Previous | Status |
|-----|--------|--------|-----|----------|--------|
Status rule: ‹rule›

## What moved the numbers
- **‹KPI›:** ‹driver with number› (‹confirmed or hypothesis: how to check›)

## Insights
1. ‹What we now believe.›

## Next actions
| Action | Insight | Owner | Due |
|--------|---------|-------|-----|

## Channel detail
| Channel | Spend | Results | Cost per result | Change |
|---------|-------|---------|-----------------|--------|

## Data notes
‹Caveats, definition or tracking changes.›
```
