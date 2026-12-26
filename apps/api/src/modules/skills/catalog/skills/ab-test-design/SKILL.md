---
name: ab-test-design
description: Designs an A/B test before it starts with a hypothesis, one primary metric, guardrail metrics, the sample size from the baseline rate and minimum detectable effect, a duration in full weeks and a stopping rule; use it before any experiment goes live.
version: 1.0.0
---

# A/B test design

Designs an experiment before it starts, so its result can be trusted: what is changed and why, the one metric that
decides, the metrics that must not get worse, how many visitors are needed, how long it runs and when it may stop.

## When to use

- Before launching any split test on a page, email, ad, price, onboarding step or product feature.
- When someone asks "can we test this?" and the traffic may not be enough to give an answer.
- Not for reading results after the test: the A/B test analysis skill covers sanity checks, effect sizes and the
  decision. Not for finding what to test: the landing page conversion skill and the UX review skill produce ideas.

## Inputs to ask for

Ask only for what is missing, in one short message, at most five questions:

1. The change: what the control is, what the variant is, and the observation that led to it.
2. The decision the test informs: what happens if the variant wins, loses or shows no difference.
3. The baseline: current rate of the main metric and eligible visitors or users per week.
4. The smallest improvement worth acting on (minimum detectable effect), in relative or absolute terms.
5. The testing setup: the tool or method that splits traffic, and other tests running on the same audience.

If no minimum detectable effect is given, propose one from the cost of shipping the change: a change that is cheap to
ship can justify a small effect, a costly one needs a larger effect to be worth it.

## Method

1. Write the hypothesis: "Because ‹observation›, we believe ‹change› for ‹audience› will ‹raise or lower› ‹primary
   metric›." One change per variant where possible; if several things change at once, say the test can only show
   that the bundle works, not which part.
2. Choose one primary metric that the change can plausibly move and that ties to the decision (conversion to sign-up,
   not page views). Define it exactly: the unit (visitor, user, session), the event, the time window after exposure.
   The unit of randomisation must match the unit of analysis.
3. Set guardrails: two to four metrics that must not worsen beyond a stated tolerance (revenue per visitor, refund
   rate, page speed, unsubscribe rate, support contacts). A win on the primary metric with a broken guardrail is not a
   win.
4. Size the sample. For a conversion rate p and an absolute effect d, with a 5 percent false-positive rate and 80
   percent power, each variant needs about 16 times p times (1 minus p), divided by d squared. Example: baseline 4
   percent, wanting a 10 percent relative lift (d = 0.004): 16 x 0.04 x 0.96 / 0.000016 = about 38,400 visitors per
   variant. State the assumptions; use a proper calculator for continuous metrics or more than two variants.
5. Set the duration. Divide the total sample by eligible weekly traffic and round up to full weeks, with a minimum of
   one full week and preferably two, so every weekday and the weekend are included. If the result is over six to eight
   weeks, the test is not feasible as designed: raise the effect size, test a bigger change, pick a metric with a
   higher base rate, or decide without a test.
6. Fix the stopping rule before launch: the test runs until the planned sample and full weeks are reached. Do not stop
   early because the result looks significant; repeatedly checking and stopping on the first significant reading
   inflates false positives several-fold. Allowed exceptions, written in advance: a guardrail breach beyond tolerance,
   a broken variant, or a pre-registered sequential method with its own boundaries.
7. Plan quality checks for launch: an equal split check (sample ratio mismatch), events firing the same way in both
   variants, no overlap with tests on the same audience, and exclusion of internal traffic and bots.

## Quality checks

- [ ] The hypothesis names the observation, the change, the audience and the expected direction.
- [ ] There is exactly one primary metric, defined with unit, event and time window.
- [ ] Guardrails each have a tolerance, written before launch.
- [ ] The sample size shows its inputs (baseline, effect, error rates) and the arithmetic.
- [ ] The duration is in whole weeks, at least one, and feasibility is stated plainly.
- [ ] The stopping rule forbids stopping early on an interim look, with exceptions listed in advance.
- [ ] The decision for each outcome (win, loss, no difference) is written down before launch.

## Output format

```markdown
# Test design - ‹test name› - ‹date›

## Hypothesis
Because ‹observation›, we believe ‹change› for ‹audience› will ‹direction› ‹primary metric›.

## Variants
- Control: ‹description›
- Variant B: ‹description›

## Metrics
| Role | Metric | Definition | Tolerance |
|------|--------|------------|-----------|
| Primary | ‹metric› | ‹unit, event, window› | - |
| Guardrail | ‹metric› | ‹definition› | ‹no worse than ...› |

## Sample size and duration
- Baseline: ‹rate› - Minimum detectable effect: ‹absolute and relative›
- Error rates: 5 percent false positive, 80 percent power
- Per variant: ‹n› - Total: ‹n› - Weekly eligible traffic: ‹n›
- Duration: ‹n› full weeks, from ‹date› to ‹date›

## Stopping rule
‹Runs to planned sample and full weeks. Early stop only if: ‹conditions›.›

## Decisions
- Variant wins: ‹action› - Variant loses: ‹action› - No difference: ‹action›

## Launch checks
- [ ] Split ratio checked after day one
- [ ] Events verified in both variants
- [ ] No overlapping test on this audience
```
