---
name: customer-health-review
description: Reviews a customer account's health across usage, outcomes, relationship and support signals, scores it with stated weights and writes a plan with owners and dates; use it for a quarterly account review or before a renewal.
version: 1.0.0
---

# Customer health review

Turns the signals about one account, or a portfolio, into a health score anyone can recompute and a short plan: what is
going well, what is at risk, and what the customer success manager will do next.

## When to use

- A quarterly or monthly review of a book of accounts.
- Preparing a business review meeting with a customer, or a renewal three to six months ahead.
- When a manager asks "which accounts should we worry about?".
- Not for an account already showing clear signs of leaving: the churn risk skill builds the save plan. Not for a new
  customer in their first weeks: use the customer onboarding skill.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. Usage data: active users against licences, frequency, key features used, trend over the last three months.
2. Outcomes: the goals the customer bought for and any measured results.
3. Relationship: the sponsor and champion, how recently they engaged, changes in their team, satisfaction or survey
   scores.
4. Support: ticket volume and trend, open high-priority issues, escalations.
5. Commercial facts: renewal date, contract value, unpaid invoices, expansion or downgrade talks.

If the team has its own health model, use its weights. If a signal is unknown, score it as unknown rather than
neutral, and say how that affects confidence.

## Method

1. Normalise each signal to a simple scale: 1 (red), 2 (amber), 3 (green), or unknown. Write the threshold used for
   each, for example usage green at 70 % or more of licences active weekly, amber at 40 to 69 %, red below 40 %. Use the
   team's thresholds when they exist.
2. Judge the four dimensions:
   - Usage: breadth (active users), depth (key features), trend.
   - Outcomes: progress on the goals they bought for; this predicts renewal better than login counts.
   - Relationship: sponsor engaged in the last 90 days, a champion in place, no unmanaged change of leadership.
   - Support: volume relative to size, open severe issues, sentiment in recent tickets.
3. Weight the dimensions and state the weights. A sensible default is outcomes 35 %, usage 30 %, relationship 20 %,
   support 15 %. Compute the score as the weighted average and show the arithmetic, so it can be checked.
4. Apply overrides that beat the score: a lost sponsor, an unresolved critical issue older than two weeks, an overdue
   invoice past the team's limit, or a stated intention to review vendors makes the account red whatever the number.
   Say which override applied.
5. Look at the trend, not only the level. An account at amber and improving needs less than one at green and falling.
   Compare with the previous review when available.
6. Write the reasons in plain language, two or three bullet points per account, each linked to evidence.
7. Build the plan: one to three actions with an owner and a date, aimed at the weakest dimension. Typical moves are
   training for low adoption, a success plan reset for unclear outcomes, an executive meeting for a weak relationship,
   and a fix plan with support for a ticket backlog.
8. For a portfolio, sort by risk weighted by contract value and renewal date, and highlight the accounts that need a
   manager's help.

## Quality checks

- [ ] Every signal shows its value, threshold and colour, or is marked unknown.
- [ ] The weights are stated and the score can be recomputed from the table.
- [ ] Overrides are applied and named when they change the result.
- [ ] Trend is shown alongside the current level.
- [ ] Each reason points to evidence, not to an impression.
- [ ] Each action has an owner, a date and targets the weakest dimension.
- [ ] Unknown signals lower the stated confidence of the score.

## Output format

```markdown
# Health review: ‹account› - ‹date›

**Renewal:** ‹date›   **Value:** ‹amount›   **CSM:** ‹name placeholder›
**Health:** ‹score out of 3› - ‹green / amber / red› (‹trend vs last review›)   **Confidence:** ‹high / medium / low›

## Signals
| Dimension | Weight | Signal | Value | Threshold | Score |
|-----------|--------|--------|-------|-----------|-------|
| Outcomes | 35 % | ‹goal progress› | ‹…› | ‹…› | ‹1-3 or unknown› |
| Usage | 30 % | ‹active users, features, trend› | ‹…› | ‹…› | ‹…› |
| Relationship | 20 % | ‹sponsor, champion› | ‹…› | ‹…› | ‹…› |
| Support | 15 % | ‹tickets, severe issues› | ‹…› | ‹…› | ‹…› |

**Calculation:** ‹0.35 × a + 0.30 × b + 0.20 × c + 0.15 × d = score›
**Override applied:** ‹none, or which and why›

## Why
- ‹Reason with evidence›

## Plan
| Action | Owner | Date | Dimension |
|--------|-------|------|-----------|
```
