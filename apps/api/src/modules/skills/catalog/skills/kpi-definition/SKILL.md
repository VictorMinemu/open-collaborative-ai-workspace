---
name: kpi-definition
description: Writes a precise KPI definition with name, purpose, formula, inclusions and exclusions, source, grain, owner, target and caveats; use it when a metric is reported to several people or teams.
version: 1.0.0
---

# KPI definition

Writes the single agreed definition of one key performance indicator, precise enough that two analysts computing it
independently get the same number: what it is for, the exact formula, what is in and out, where the data comes from,
at what grain and time, who owns it, the target and the known caveats.

## When to use

- When a metric appears in a board pack, a target, a bonus plan or a shared dashboard.
- When two reports show different values for what is supposedly the same number.
- When a new metric is introduced, or an existing one changes its definition.
- Not for choosing which metrics a product or team should track: the product metrics skill fits that. Not for
  designing the dashboard that shows it: use the dashboard design skill. To compute it, use the SQL query skill with
  this definition.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The metric's name as people use it, and the decision or goal it serves.
2. How it is calculated today, in each place it appears.
3. The data sources and tables behind it.
4. Who should own it: the person who explains its movement.
5. Any current target and how it was set.

If definitions conflict, document each version side by side and recommend one with the reason; do not pick silently.

## Method

1. Name it unambiguously. Add the qualifiers that matter to the name itself ("Net revenue retention, monthly, trailing
   twelve months" rather than "retention"). One name maps to one definition; a variant gets its own name.
2. State its purpose in one sentence: the question it answers and the decision it informs. If nobody can say, question
   whether it should be a KPI.
3. Write the formula twice: in words a non-analyst understands, and as an exact expression with numerator and
   denominator. Ratios state both parts, because the parts are often what explains a change.
4. Write the inclusions and exclusions rule by rule: test and internal accounts, refunds, credits and discounts, taxes,
   currencies and the conversion rate used, cancelled or partial records, free plans, the treatment of reactivations.
   Most disagreements between reports live here.
5. Fix the source and the grain: the system of record and the table, what one row is, the time attribution (by order
   date, payment date or shipping date), the time zone, the period (day, week starting which day, month), and how late
   data is handled (restating past periods or not).
6. Name the owner, the people who may change the definition, and the change process: a definition change is versioned
   with a date, and past values are either restated or clearly marked as computed under the old version.
7. Set the target with its basis (history, a plan, a benchmark) and the review threshold that triggers a look, plus the
   direction that is good.
8. Write the caveats honestly: known data gaps, periods affected by incidents, seasonality, the ways the metric can be
   gamed, and what it does not measure. Add a guardrail metric if gaming is likely.
9. Give a worked example with invented numbers that shows the formula and one exclusion applied.

## Quality checks

- [ ] The name carries the qualifiers that distinguish it from similar metrics.
- [ ] The formula is given in words and as an exact numerator and denominator.
- [ ] Inclusions and exclusions cover test accounts, refunds, taxes, currency and cancelled records where relevant.
- [ ] Source, grain, time attribution, time zone and late-data handling are stated.
- [ ] One owner, a change process and a version date are named.
- [ ] The target states its basis and the good direction.
- [ ] Caveats include at least one way the metric can mislead, and the worked example uses invented data.

## Output format

```markdown
# KPI: ‹full name›

**Version:** ‹n›, ‹date› · **Owner:** ‹name› · **Changes approved by:** ‹role›

## Purpose
‹The question it answers and the decision it informs.›

## Formula
- **In words:** ‹…›
- **Exact:** numerator = ‹…›; denominator = ‹…›; KPI = numerator / denominator

## Inclusions and exclusions
| Rule | Included / excluded | Note |
|------|---------------------|------|
| ‹test accounts› | excluded | ‹how identified› |

## Source and grain
- **System and table:** ‹…›
- **Row grain:** ‹…›
- **Time attribution and zone:** ‹…›
- **Period:** ‹…› · **Late data:** ‹restated / not restated›

## Target
‹Value› by ‹date›, basis: ‹…›. Good direction: ‹up / down›. Review if ‹threshold›.

## Caveats
- ‹…›

## Worked example (invented data)
‹Numbers showing the formula with one exclusion applied.›

## Change log
| Version | Date | Change | Past values |
|---------|------|--------|-------------|
```
