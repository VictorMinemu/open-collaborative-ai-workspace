---
name: product-metrics
description: Defines a product's north star metric and the input metrics that drive it, with exact definitions, targets, guardrails and a review cadence; use it when a product or team needs to know what to measure.
version: 1.0.0
---

# Product metrics

Builds a small metric system for a product or a team: one north star metric that captures the value users get, three
to five input metrics the team can move, guardrails against harmful wins, precise definitions, targets and a rhythm for
reviewing them.

## When to use

- When a product, a new team or a new quarter needs a clear answer to "how do we know we are winning?"
- When dashboards hold dozens of numbers and nobody agrees which ones matter.
- When a team reports activity (features shipped) instead of outcomes.
- Not for writing the full specification of one metric (formula, source, grain, owner): the KPI definition skill fits
  that, and can be applied to each metric chosen here. Not for laying out the dashboard: use the dashboard design skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The product and the value it gives users, in one sentence.
2. The business model: how value to users turns into revenue or retained customers.
3. The team's scope: which parts of the product it can change.
4. What is measured today, and which data sources exist.
5. Current baselines for any candidate metrics.

If baselines are unknown, propose the metrics, mark targets `‹set after four weeks of baseline›` and say so.

## Method

1. Start from user value, not from available data. Write the moment users get value ("a team closes its first month
   with the books reconciled") and the frequency it should happen at (daily, weekly, monthly). The natural frequency
   sets the metric's time window.
2. Choose the north star: a count or rate of that value moment, per period, that rises when users get more value and
   the business benefits. Test it against three failures: it can be gamed without helping users, it lags by many months,
   or one team cannot influence it at all. Reject revenue alone and raw sign-ups; they measure capture and reach, not
   value.
3. Break the north star into three to five input metrics the team can move within weeks, typically breadth (how many
   users are active), depth (how much each uses the core action), frequency (how often) and efficiency (time or steps to
   value). Show the relation as a simple tree.
4. Add one or two guardrails that must not get worse while inputs improve: quality (error or refund rate), user
   sentiment (support contacts per active account), cost (serving cost per user), or fairness across segments.
5. Define each metric precisely: what counts as active or as the value event, the time window, the population
   (exclusions such as internal or test accounts), and the source. Ambiguous words such as "active" or "engaged" are
   never left undefined.
6. Set targets from the baseline: a target for the period's end, with the reasoning (historical growth, a benchmark,
   a planned change). Prefer ranges for new metrics. Avoid targets on guardrails; set thresholds that trigger a review.
7. Assign each metric an owner who explains its movement, and set the cadence: inputs weekly, north star monthly,
   guardrails weekly with an alert threshold, the whole system reviewed each quarter.
8. Describe how the review runs: what moved, why (the change shipped, seasonality, a data issue), what the team does
   next. A metric that never changes a decision is removed.

## Quality checks

- [ ] The north star counts a user value moment and has a time window matching its natural frequency.
- [ ] There are three to five input metrics, each movable by the team within weeks.
- [ ] At least one guardrail protects quality, sentiment or cost.
- [ ] Every metric has a definition naming the event, window, population and source.
- [ ] Targets state their basis; unknown baselines are marked rather than invented.
- [ ] Every metric has one owner and a review cadence.
- [ ] No vanity metric (cumulative totals, page views alone, raw sign-ups) is the north star.

## Output format

```markdown
# ‹Product or team› metrics - ‹period›

**User value moment:** ‹sentence› · **Natural frequency:** ‹daily / weekly / monthly›

## North star
**‹Metric name›:** ‹definition›. Baseline ‹value›, target ‹value or range› by ‹date›. Owner: ‹name›

## Metric tree
- ‹North star›
  - ‹Input 1: breadth›
  - ‹Input 2: depth›
  - ‹Input 3: frequency›
  - ‹Input 4: efficiency›

## Definitions and targets
| Metric | Type | Definition (event, window, population) | Source | Baseline | Target | Owner | Cadence |
|--------|------|----------------------------------------|--------|----------|--------|-------|---------|
| ‹name› | input | ‹…› | ‹system› | ‹value› | ‹value› | ‹name› | weekly |

## Guardrails
| Guardrail | Threshold that triggers a review | Owner |
|-----------|----------------------------------|-------|
| ‹name› | ‹value› | ‹name› |

## Review rhythm
- Weekly: ‹inputs and guardrails, who attends›
- Monthly: ‹north star, decisions›
- Quarterly: ‹revisit the system›
```
