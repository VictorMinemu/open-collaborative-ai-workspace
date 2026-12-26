---
name: unit-economics
description: Calculates unit economics per customer segment, including acquisition cost, contribution margin, lifetime value with a stated churn assumption and payback months, and says which segments make money.
version: 1.0.0
---

# Unit economics

Produces the economics of one customer, order or unit, by segment: what it costs to acquire, what it contributes each
month or order, how long it stays, what it is worth over its life and how many months it takes to earn back its
acquisition cost.

## When to use

- Deciding where to spend acquisition budget, which segments or channels to grow, or whether pricing works.
- Preparing an investor or board discussion on growth efficiency.
- Checking whether growth is creating or destroying value.
- Not for the company's overall profit and loss: use the financial statements or budget variance skills. Not for the
  size of the opportunity: use the market sizing skill.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The unit (customer account, subscriber, order, location) and the segments to compare (channel, plan, customer
   size, country).
2. Acquisition spend for a recent period by segment (marketing, sales salaries and commissions, onboarding costs) and
   the number of new units acquired in that period.
3. Revenue per unit per month or per order, and the variable costs to serve it (hosting, payment fees, support,
   materials, delivery).
4. Retention data: monthly churn or the share of customers still active after 3, 6 and 12 months; or repeat purchase
   rates.
5. The time horizon to cap lifetime value. Default: 36 months, or 5 years for long contracts.

If retention history is shorter than the horizon, use the observed churn, state it as an assumption, and show the
result at a higher churn too.

## Method

1. Fix the definitions before calculating, because most disagreements come from them. Acquisition cost (CAC) is total
   acquisition spend in the period divided by new units in the period; include sales salaries, not only ad spend, and
   say if a "blended" figure includes organic customers.
2. Contribution margin per unit per month: revenue minus discounts minus variable costs to serve. Fixed overheads are
   excluded; this is what each unit adds to cover them. Report it in amount and as a percentage of revenue.
3. Lifetime: with a steady monthly churn rate c, expected lifetime is about 1 divided by c months (3% monthly churn
   gives about 33 months). Cap it at the chosen horizon. If retention curves flatten after the first months, use the
   curve instead of a single rate and say so.
4. Lifetime value (LTV): monthly contribution margin times expected lifetime, capped at the horizon. Use margin, never
   revenue; a revenue-based LTV overstates value, often by a factor of two or more. Optionally discount future months
   at the company's cost of capital for long horizons.
5. Payback: CAC divided by monthly contribution margin, in months. Under 12 months is usually healthy for small
   customers; long-contract or enterprise segments can carry 18 to 24 months if retention is high and cash allows.
6. Compute LTV to CAC per segment. A ratio below 1 destroys value; around 3 or more is a common rule of thumb for
   healthy growth; a very high ratio can mean the company is underinvesting in growth. Always read the ratio together
   with payback, because a good ratio with a 40-month payback can still run out of cash.
7. Compare segments side by side and find the drivers: which input (CAC, price, cost to serve, churn) explains the
   difference. Show the effect of a realistic improvement in the weakest driver.
8. Run a sensitivity on churn and CAC: LTV and payback at plus and minus 25% of each. State plainly which segments
   make money under the cautious case.
9. Write the recommendations: where to shift spend, what to fix (price, onboarding, cost to serve), and the data
   needed to firm up the estimates.

## Quality checks

- [ ] CAC includes all acquisition costs or states exactly what it excludes.
- [ ] LTV uses contribution margin, not revenue, and is capped at the stated horizon.
- [ ] The churn assumption is stated per segment with its source or "assumption".
- [ ] Payback months and LTV to CAC are shown together for every segment.
- [ ] Segments are compared with the driver of each difference identified.
- [ ] A sensitivity on churn and CAC is included.
- [ ] Results are presented as management estimates, not audited figures.

## Output format

```markdown
# Unit economics: ‹company›, by ‹segment type› (‹period of data›)

Unit: ‹unit› · Horizon: ‹months› · Currency: ‹currency›

## Summary
‹Two or three sentences: which segments create value, the main driver, the main recommendation.›

## By segment
| Metric | ‹Segment A› | ‹Segment B› | ‹Segment C› |
|--------|-------------|-------------|-------------|
| CAC | | | |
| Revenue per unit per month | | | |
| Variable cost to serve | | | |
| Contribution margin (amount, %) | | | |
| Monthly churn (assumption?) | | | |
| Expected lifetime (months, capped) | | | |
| LTV | | | |
| LTV to CAC | | | |
| Payback (months) | | | |

## What drives the differences
- ‹Segment›: ‹driver and its effect›

## Sensitivity
| Segment | Base payback | Churn +25% | CAC +25% | Cautious LTV to CAC |
|---------|--------------|------------|----------|---------------------|

## Recommendations
1. ‹Action›, expected effect ‹metric change›

## Definitions and assumptions
- ‹CAC inclusions, churn sources, horizon, discounting›
```

## When to involve a professional

- Ask a qualified accountant or financial adviser before using these figures in fundraising documents, valuations,
  lending applications or capitalising acquisition costs in the accounts.
- Revenue recognition, how commissions are treated, and tax on cross-border sales follow rules that differ by country;
  confirm them with the person's accountant.
- These are management estimates for decisions, not audited figures or financial advice for any jurisdiction.
