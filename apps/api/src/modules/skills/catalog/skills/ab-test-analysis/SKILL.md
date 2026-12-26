---
name: ab-test-analysis
description: Analyses a finished A/B test with sample ratio and other sanity checks, the effect with a confidence interval, guardrail metrics, cautious segment reads and a ship, iterate or stop decision; use it when an experiment ends.
version: 1.0.0
---

# A/B test analysis

Reads out a completed experiment so the decision is sound: first the checks that tell you whether the data can be
trusted, then the effect on the primary metric with its uncertainty, the guardrails, a careful look at segments, and a
recommendation stated plainly.

## When to use

- When an A/B or multivariate test has reached its planned sample size or duration.
- When someone wants to stop a test early because it "looks significant".
- When a past test's conclusion is being questioned and needs re-reading.
- Not for planning a test, its sample size and stopping rule: the A/B test design skill fits that. Not for a broad
  investigation without a randomised comparison: use the analysis plan skill.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The test plan: hypothesis, primary metric, guardrails, planned sample size or duration, and the minimum effect that
   matters.
2. Per variant: users or units assigned, users exposed, and the metric values (counts and totals, or means with
   standard deviations).
3. The randomisation unit (user, session, account) and the analysis unit.
4. The dates, and any incidents, releases or campaigns during the test.
5. The decision options: ship, iterate, stop, and who decides.

If no plan was written, say so: the analysis becomes exploratory and the decision needs a confirming test.

## Method

1. Run the sanity checks before looking at results. Sample ratio: compare the observed split with the intended one
   using a chi-square test; a p-value below 0.001 signals broken assignment or logging, and the results are not
   trusted until it is explained. Also check that the test ran for whole weeks, that exposure logging matches
   assignment, that pre-test metrics are balanced between variants, and that no incident hit one variant.
2. Check the analysis unit matches the randomisation unit. Randomising by user but analysing per session understates
   the variance; use per-user aggregates or a method that accounts for clustering.
3. Compute the effect on the primary metric as the absolute and the relative difference, with a 95 percent confidence
   interval, using a test that fits the metric: a two-proportion test for conversion rates, a t-test or bootstrap for
   means, and a delta method or bootstrap for ratio metrics. Heavy-tailed revenue metrics need a bootstrap or capping,
   stated.
4. Interpret against the minimum effect that matters, not only against zero. A significant but tiny effect may not be
   worth shipping; an interval that includes both zero and a meaningful effect means the test is inconclusive, not that
   there is no effect.
5. Respect the plan. If the test stopped early or was peeked at repeatedly without a sequential method, say the
   p-value is inflated and lean toward a confirming run.
6. Check the guardrails: each against its threshold, with an interval. A clear harm to a guardrail blocks shipping even
   when the primary metric wins, unless a stated trade-off is accepted.
7. Look at segments only for those named in the plan, or label the rest exploratory. With many segments, some will
   look significant by chance (with twenty independent cuts at 5 percent, about one false positive is expected);
   apply a correction such as Bonferroni or Benjamini-Hochberg, or treat segment findings as hypotheses for a new test.
8. Account for novelty and learning effects by comparing the first and the last week, and for long-term effects the
   test cannot see.
9. Recommend one decision with its reasoning: ship, ship to a segment with a follow-up test, iterate, or stop. State
   the expected impact range if shipped, and what was learned either way.

## Quality checks

- [ ] The sample ratio check was run and passed, or the results are marked untrusted.
- [ ] The analysis unit matches the randomisation unit, or the variance method accounts for it.
- [ ] The primary effect is reported as absolute and relative change with a 95 percent interval.
- [ ] The result is judged against the minimum effect that matters, not only significance.
- [ ] Every guardrail is reported with its threshold.
- [ ] Segment results are pre-planned or labelled exploratory, with a multiple-comparisons warning.
- [ ] The recommendation is one decision with its expected impact range.

## Output format

```markdown
# Experiment readout - ‹test name›

**Hypothesis:** ‹…› · **Dates:** ‹start → end› · **Unit:** ‹user / account› · **Decision owner:** ‹name›

## Sanity checks
| Check | Result | Pass |
|-------|--------|------|
| Sample ratio (intended ‹50/50›) | ‹observed split, p = ‹value›› | ‹yes/no› |
| Whole weeks, exposure logging, pre-test balance | ‹…› | ‹yes/no› |

## Primary metric: ‹name›
| Variant | Units | Value | Absolute change | Relative change | 95% interval |
|---------|-------|-------|-----------------|-----------------|--------------|
| Control | ‹n› | ‹x› | - | - | - |
| Treatment | ‹n› | ‹y› | ‹Δ› | ‹%› | ‹low to high› |

Minimum effect that matters: ‹value›. Reading: ‹win / loss / inconclusive›

## Guardrails
| Metric | Change and interval | Threshold | Status |
|--------|---------------------|-----------|--------|

## Segments (‹pre-planned / exploratory›)
‹Findings, with the correction used or a note that they need a confirming test.›

## Recommendation
**‹Ship / ship to segment / iterate / stop›.** ‹Reasoning, expected impact range, what we learned.›
```
