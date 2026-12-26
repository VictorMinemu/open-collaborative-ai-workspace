---
name: cash-flow-forecast
description: Builds a 13-week direct cash flow forecast of receipts and payments by week, checks it against a minimum cash line and adds base and downside scenarios with the actions that protect cash.
version: 1.0.0
---

# Cash flow forecast

Produces a rolling 13-week direct cash forecast: opening cash, receipts and payments by week, closing cash against a
minimum cash line, a base and a downside scenario, and the levers to pull if cash gets tight.

## When to use

- Any business where cash is tight, growing fast, seasonal or about to raise money or borrow.
- Weekly treasury routine: roll the forecast forward and compare last week's forecast with actual.
- Before a large commitment (hiring, a capital purchase, a big order) to see whether cash allows it.
- Not for explaining last period's profit: use the budget variance skill. Not for a multi-year plan: a longer,
  indirect forecast built from the income statement fits better.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. Opening cash by bank account at the start of week one, and any available credit facility.
2. Receivables: open customer invoices with due dates, and how late customers actually pay on average.
3. Payables and fixed outflows: supplier invoices due, payroll dates, rent, loan repayments, tax payment dates.
4. Expected new sales and their collection pattern, and planned one-off payments.
5. The minimum cash the company wants to hold. Default: one month of fixed outflows (payroll, rent, debt service).

If customer payment behaviour is unknown, assume collections at due date plus the average delay the person estimates,
and state that assumption on the forecast.

## Method

1. Lay out 13 weekly columns starting on the current week, plus a total. Use the direct method: actual cash in and
   out, not profit. Accruals, depreciation and other non-cash items do not belong here.
2. Start from verified opening cash: the bank balances, minus cheques or payments issued but not yet cleared.
3. Forecast receipts bottom-up for the first four to six weeks (invoice by invoice for large customers, due date plus
   the known delay) and from patterns afterwards (sales by week times the collection curve). Treat overdue invoices
   older than 90 days as uncertain and keep them out of the base case unless a payment date is confirmed.
4. Forecast payments by category and actual payment date: payroll and payroll taxes, suppliers by agreed terms, rent,
   debt service, tax payments, capital spend, one-offs. Fixed dates come first; supplier payments follow the terms the
   company really pays on.
5. Compute net flow and closing cash per week. Draw the minimum cash line and flag every week where closing cash falls
   below it, and the lowest point of the 13 weeks.
6. Build the downside scenario by changing the two or three assumptions most likely to hurt (largest customers pay
   two to four weeks late, new sales 20% to 30% lower, a key supplier shortens terms). Keep payments the company cannot
   delay unchanged.
7. List the levers with their cash effect and the week they work from: chase specific invoices, delay discretionary
   spend, agree supplier payment plans, draw on a facility, defer capital purchases. Rank them by speed and by the
   damage they do to relationships.
8. Each week, roll forward: replace the past week with actual, compare forecast with actual by category and record the
   main misses. A forecast that misses by more than 10% of weekly flows for several weeks needs its assumptions
   rebuilt.

## Quality checks

- [ ] Opening cash matches the bank balances adjusted for uncleared items.
- [ ] Only cash movements appear; no depreciation, accruals or other non-cash lines.
- [ ] Payroll, rent, debt service and tax payments sit on their actual payment dates.
- [ ] Every week below the minimum cash line is flagged, and the lowest point is stated.
- [ ] Base and downside scenarios differ only in stated assumptions.
- [ ] Each lever has an amount and the week it takes effect.
- [ ] Doubtful old receivables are excluded from the base case unless confirmed.

## Output format

```markdown
# 13-week cash forecast: ‹company›, from week of ‹date›

Minimum cash: ‹amount› · Facility available: ‹amount or none› · Currency: ‹currency›

## Summary
- Lowest closing cash (base): ‹amount› in week ‹n›
- Weeks below minimum (base / downside): ‹list› / ‹list›
- Recommended actions: ‹one line›

## Forecast (base)
| | W1 | W2 | ... | W13 | Total |
|---|----|----|-----|-----|-------|
| Opening cash | ‹amount› | | | | |
| Customer receipts | | | | | |
| Other receipts | | | | | |
| Payroll and related | | | | | |
| Suppliers | | | | | |
| Rent and fixed costs | | | | | |
| Debt service | | | | | |
| Tax payments | | | | | |
| Capital and one-offs | | | | | |
| Net flow | | | | | |
| Closing cash | | | | | |
| Headroom over minimum | | | | | |

## Downside scenario
Assumptions changed: ‹list›
Closing cash by week: ‹W1 … W13›

## Levers
| Lever | Cash effect | From week | Side effects |
|-------|-------------|-----------|--------------|
| ‹lever› | ‹amount› | ‹n› | ‹relationship or cost impact› |

## Assumptions
- ‹Collection delay, sales, terms, dates›

## Last week: forecast against actual
| Category | Forecast | Actual | Difference | Reason |
|----------|----------|--------|------------|--------|
```

## When to involve a professional

- Bring in an accountant or financial adviser when the forecast shows cash falling below the minimum without a
  workable lever, before negotiating with lenders, and before any decision that depends on solvency.
- Tax payment dates and amounts depend on the country and on the company's filings; confirm them with the person's
  accountant rather than estimating them.
- This forecast is a management tool, not audited information or financial advice for any jurisdiction.
