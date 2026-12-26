---
name: budget-variance
description: Compares budget with actual results for a period, splits each material variance into price, volume, mix, timing and one-off drivers, and writes commentary management can act on.
version: 1.0.0
---

# Budget variance

Produces a budget-against-actual analysis for a month, quarter or year to date: the variance table, the drivers behind
each material line (price, volume, mix, timing, one-offs), a commentary in plain language and the actions or forecast
changes that follow.

## When to use

- Monthly or quarterly management reporting, once the books for the period are closed.
- Explaining a profit, cost centre or department result to its owner or to leadership.
- Not for a forward look at cash: use the cash flow forecast skill. Not for closing the books: use the month-end close
  skill first; variance analysis on unclosed numbers explains errors, not performance.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. Budget and actual figures by line for the period (and year to date), ideally with the prior year.
2. Volume and price data behind revenue and the main costs (units, hours, headcount, rates).
3. The materiality threshold the team uses. Default: a variance is material when it exceeds the larger of 5% of the
   budget line and a fixed amount the person sets (for example 10,000 in the reporting currency).
4. Known events: one-off items, timing shifts, reorganisations, price changes.
5. The audience: line managers (detail) or leadership (only what matters).

If the price and volume split is not available, say so and explain variances qualitatively instead of inventing one.

## Method

1. Fix the sign convention once and state it at the top: favourable (F) when actual profit is better than budget, so
   higher revenue and lower cost are favourable. Never mix "positive" and "favourable" in the same report.
2. Tie the totals first: actual totals must match the closed ledger and budget totals the approved budget. If they do
   not, stop and report the gap before any analysis.
3. Compute the variance per line in amount and percentage, for the period and year to date. Flag the material ones
   with the threshold above; ignore the rest in the commentary unless several small ones share a cause.
4. Split material revenue and cost variances into drivers:
   - Volume: (actual quantity minus budget quantity) times budget price.
   - Price or rate: (actual price minus budget price) times actual quantity.
   - Mix: where several products or grades have different margins, the effect of a different proportion at budget
     prices.
   - Timing: amounts that were expected in this period and moved to another, which reverse later.
   - One-off: items that will not recur (a settlement, a write-off, a reorganisation cost).
   The drivers must add up to the total variance; show any residual explicitly.
5. Separate timing from permanent variances: a timing variance changes the phasing, not the full-year result. Say in
   which period it is expected to reverse.
6. Write the commentary per material line in two or three sentences: what happened, the driver with its amount, and
   whether it is permanent, timing or one-off. Use numbers, not adjectives ("Freight 18,000 over budget: fuel
   surcharge added 6% to rates (11,000) and volumes were 4% higher (7,000); permanent").
7. Draw the consequences: the expected full-year effect, whether the forecast should change, and the action for the
   owner (renegotiate, adjust staffing, nothing because it is timing).
8. Lead the report with the three or four messages that matter for the audience, then the table, then the detail.

## Quality checks

- [ ] Actual and budget totals tie to the closed ledger and the approved budget.
- [ ] The sign convention is stated once and used consistently.
- [ ] Every material variance has drivers that add up to it, with any residual shown.
- [ ] Each material variance is classed as permanent, timing or one-off, with the reversal period for timing.
- [ ] Commentary uses amounts and causes, not adjectives.
- [ ] The full-year effect and an action or "no action, timing" appear for each material line.
- [ ] No figure is presented as audited.

## Output format

```markdown
# Budget variance: ‹entity or cost centre›, ‹period›

Convention: F = favourable to profit, U = unfavourable. Materiality: larger of ‹%› and ‹amount›.

## Key messages
1. ‹Message with amount›

## Variance table
| Line | Budget | Actual | Variance | % | F/U | YTD variance | Material? |
|------|--------|--------|----------|---|-----|--------------|-----------|
| ‹line› | ‹amount› | ‹amount› | ‹amount› | ‹%› | ‹F or U› | ‹amount› | ‹yes or no› |

## Drivers of material variances
| Line | Volume | Price or rate | Mix | Timing | One-off | Residual | Total |
|------|--------|---------------|-----|--------|---------|----------|-------|
| ‹line› | ‹amount› | ‹amount› | ‹amount› | ‹amount› | ‹amount› | ‹amount› | ‹amount› |

## Commentary
**‹Line›**: ‹what happened, driver and amount, permanent or timing or one-off›

## Full-year effect and actions
| Line | Full-year effect | Forecast change? | Action | Owner |
|------|------------------|------------------|--------|-------|
| ‹line› | ‹amount› | ‹yes or no› | ‹action› | ‹role› |
```

## When to involve a professional

- Ask a qualified accountant when a variance comes from an accounting judgement rather than from operations: revenue
  recognition timing, provisions, impairments, capitalising costs or reclassifying items between lines.
- Involve the auditor or accountant before adjusting closed periods or restating comparatives.
- Accounting standards and tax rules differ by country; this analysis explains management numbers and is not
  accounting or tax advice for any jurisdiction.
