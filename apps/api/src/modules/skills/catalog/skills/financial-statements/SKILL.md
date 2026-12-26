---
name: financial-statements
description: Prepares an income statement, balance sheet and cash flow statement from a trial balance, maps every account, and proves the three statements tie out to each other.
version: 1.0.0
---

# Financial statements

Produces management financial statements from a trial balance: an account mapping, the income statement, the balance
sheet and an indirect cash flow statement, with the tie-outs that prove they agree with each other and with the
ledger.

## When to use

- Monthly, quarterly or annual management accounts from a closed trial balance.
- Turning an export from bookkeeping software into statements a manager or lender can read.
- Checking statements someone else prepared.
- Not for closing the books: run the month-end close skill first. Not for commentary on performance against budget:
  use the budget variance skill on the result. Not for statutory accounts to be filed: those need an accountant.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The trial balance at period end (account code, name, debit, credit) and the one at the prior period end.
2. The period, the entity and the reporting currency.
3. An existing chart of accounts mapping or a previous set of statements to follow.
4. Movements the trial balance alone does not show: fixed asset purchases and disposals, new or repaid loans,
   dividends or owner drawings, equity issued.
5. The audience (management, lender, investor), which sets the level of detail.

If the prior period trial balance is missing, prepare the income statement and balance sheet and say that the cash
flow statement needs it.

## Method

1. Check the trial balance: total debits equal total credits, the period is closed, and there is no suspense or
   clearing account with a balance. If there is, list it and stop until it is explained; statements built on an
   unbalanced or unexplained trial balance mislead.
2. Map every account to exactly one statement line (revenue, cost of sales, operating expense groups, other income,
   finance costs, tax; current and non-current assets, current and non-current liabilities, equity). Keep the mapping
   as a table so it can be reused and reviewed. Watch accounts with balances on the unusual side (a supplier with a
   debit balance, a bank overdraft) and present them on the correct side.
3. Build the income statement: revenue, cost of sales, gross profit and margin, operating expenses by group, operating
   profit, finance items, profit before tax, tax, net profit. Show the prior period alongside.
4. Build the balance sheet. Roll retained earnings forward: opening retained earnings plus net profit minus dividends
   or drawings equals closing retained earnings. The balance sheet must balance (assets equal liabilities plus equity)
   with that closing figure.
5. Build the cash flow statement by the indirect method: start from net profit, add back non-cash items (depreciation,
   amortisation, provisions), adjust for changes in working capital (receivables, inventory, prepayments, payables,
   accruals, with signs from the balance sheet movement), then investing flows (asset purchases and disposals) and
   financing flows (loans, equity, dividends).
6. Tie out:
   - Net profit on the income statement equals the profit in the retained earnings roll-forward and the starting line
     of the cash flow statement.
   - Opening cash plus net cash flow equals closing cash on the balance sheet and in the bank reconciliations.
   - Change in fixed assets equals purchases minus disposals minus depreciation.
   - Change in loans equals new borrowing minus repayments in financing flows.
   Any difference is a mapping or input error: find it rather than plugging it.
7. Add key ratios when useful for the audience: gross margin, operating margin, current ratio, days sales outstanding,
   days payable outstanding.
8. Mark the statements as unaudited management accounts and list any judgement used (for example a provision
   estimate).

## Quality checks

- [ ] The trial balance balances and no suspense account carries an unexplained balance.
- [ ] Every account maps to exactly one line, and the mapping is shown.
- [ ] The balance sheet balances using the rolled-forward retained earnings.
- [ ] Opening cash plus net cash flow equals closing cash.
- [ ] Net profit is the same figure in all three places.
- [ ] No plug or balancing figure is used to make a tie-out work.
- [ ] The statements are labelled unaudited management accounts.

## Output format

```markdown
# Financial statements: ‹entity›, ‹period› (unaudited management accounts)

Currency: ‹currency› · Prepared from the trial balance at ‹date›

## Income statement
| Line | ‹Current period› | ‹Prior period› |
|------|------------------|----------------|
| Revenue | | |
| Cost of sales | | |
| Gross profit (margin %) | | |
| ‹Operating expense groups› | | |
| Operating profit | | |
| Finance income and costs | | |
| Profit before tax | | |
| Tax | | |
| Net profit | | |

## Balance sheet
| Line | ‹Current› | ‹Prior› |
|------|-----------|---------|
| Non-current assets | | |
| Current assets (receivables, inventory, cash) | | |
| Current liabilities | | |
| Non-current liabilities | | |
| Equity (share capital, retained earnings) | | |
| Check: assets minus liabilities minus equity | 0 | 0 |

## Cash flow statement (indirect)
| Line | Amount |
|------|--------|
| Net profit | |
| Non-cash items | |
| Working capital changes | |
| Operating cash flow | |
| Investing cash flow | |
| Financing cash flow | |
| Net change in cash | |
| Opening cash / closing cash | |

## Tie-outs
| Check | Result | Difference |
|-------|--------|------------|
| Net profit in all three statements | ‹pass or fail› | ‹amount› |
| Cash roll-forward | ‹pass or fail› | ‹amount› |
| Fixed asset roll-forward | ‹pass or fail› | ‹amount› |
| Loan roll-forward | ‹pass or fail› | ‹amount› |

## Account mapping
| Account | Name | Balance | Statement line |
|---------|------|---------|----------------|

## Judgements and open points
- ‹Judgement or missing input›
```

## When to involve a professional

- Statutory or published financial statements, tax returns and any filing with an authority must be prepared or
  reviewed by a qualified accountant, and audited where the law requires it.
- Involve an accountant for revenue recognition judgements, deferred tax, leases, impairments, consolidation and
  foreign currency translation.
- Presentation rules and accounting standards differ by country and by company size; these statements follow a plain
  management format and are not compliant accounts for any jurisdiction.
