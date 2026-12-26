---
name: month-end-close
description: Plans and runs a month-end close with a calendar by working day, a task checklist, reconciliations, accruals and prepayments, and a review and sign-off record.
version: 1.0.0
---

# Month-end close

Produces a close plan a finance team can run every month: a calendar by working day with owners, the checklist of
cut-off, reconciliation and adjustment tasks, the accruals and prepayments schedule, and a review and sign-off record
that shows the books are ready for reporting.

## When to use

- Setting up or tightening a monthly close, for a small team or a larger finance function.
- Running this month's close and tracking what is done and what is late.
- After a close that ran late or produced surprises, to find the missing steps.
- Not for explaining results: once the close is signed off, use the budget variance skill. Not for building the full
  statements: use the financial statements skill.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The team (roles, not names, is enough) and the accounting system's main modules in use.
2. The target: by which working day the books must be closed and reports issued (default: working day 5).
3. Balance sheet accounts that matter: bank accounts, receivables, payables, inventory, fixed assets, payroll
   liabilities, tax balances, intercompany.
4. Recurring adjustments: accruals, prepayments, depreciation, deferred revenue, payroll accruals.
5. Known pain points from previous closes.

If the team is one person, keep the same steps and drop the segregation lines that cannot apply, noting which review
is missing.

## Method

1. Build the calendar by working day relative to month end (WD-2 to WD+5). Before month end: cut-off reminders, purchase
   order clean-up, accrual requests to budget holders. WD1 to WD2: sub-ledgers closed (sales, purchases, payroll,
   inventory). WD2 to WD3: reconciliations and adjustments. WD4: review. WD5: sign-off and reporting. Give every task
   one owner and one reviewer.
2. Enforce cut-off: revenue and costs belong to the month in which goods or services were delivered, not invoiced or
   paid. List the checks (goods received not invoiced, shipments in the last days, timesheets).
3. Reconcile every balance sheet account that is material or risky, each month. Bank accounts to statements; receivables
   and payables sub-ledgers to the control accounts; payroll liabilities to the payroll report; fixed assets to the
   register; intercompany balances agreed with the counterparty. A reconciliation is complete only when every
   reconciling item is explained, dated and has a clearing action; items older than 60 days are escalated.
4. Post accruals for costs incurred but not yet invoiced (with the basis: a quote, a contract, a run rate) and reverse
   them automatically next month. Post prepayment releases for costs paid in advance, from a schedule with start, end
   and monthly amount. Record deferred revenue releases the same way.
5. Post recurring entries: depreciation from the register, payroll accrual, interest, foreign currency revaluation of
   open balances where it applies.
6. Review: a person other than the preparer checks each reconciliation and each manual entry above a threshold
   (default: any manual entry over 1% of monthly revenue or any entry to revenue). Then run a flux review: compare each
   income statement and balance sheet line with last month and the budget, and explain moves above the materiality
   threshold before sign-off.
7. Sign off: the controller or finance lead confirms the checklist is complete, open items are listed with owners, and
   the period is locked in the system so no further posting reaches it.
8. After each close, record what ran late and why, and change one thing for next month (an earlier cut-off request,
   an automated reconciliation, a standing accrual).

## Quality checks

- [ ] Every task has a working day, an owner and a reviewer.
- [ ] Every material balance sheet account has a reconciliation with all reconciling items explained.
- [ ] Reconciling items older than 60 days are escalated with an action.
- [ ] Accruals have a stated basis and reverse next month; prepayments follow a schedule.
- [ ] Manual entries above the threshold were reviewed by someone other than the preparer.
- [ ] Flux review explanations exist for every move above materiality.
- [ ] The period is locked after sign-off and open items are listed.

## Output format

```markdown
# Month-end close: ‹entity›, ‹month›

Target: books closed WD‹n›, reports issued WD‹n›

## Close calendar
| WD | Task | Owner | Reviewer | Status |
|----|------|-------|----------|--------|
| WD-2 | ‹task› | ‹role› | ‹role› | ‹not started, done, late› |

## Reconciliations
| Account | Ledger balance | Supporting balance | Difference | Reconciling items | Oldest item | Preparer | Reviewer |
|---------|----------------|--------------------|------------|-------------------|-------------|----------|----------|
| ‹account› | ‹amount› | ‹amount› | ‹amount› | ‹explained items› | ‹days› | ‹role› | ‹role› |

## Accruals and prepayments
| Item | Type | Basis | Amount | Reverses or releases | Owner |
|------|------|-------|--------|----------------------|-------|
| ‹item› | ‹accrual, prepayment, deferred revenue› | ‹quote, contract, schedule› | ‹amount› | ‹month› | ‹role› |

## Flux review
| Line | This month | Last month | Budget | Move | Explanation |
|------|------------|------------|--------|------|-------------|

## Sign-off
- Checklist complete: ‹yes or no› · Period locked: ‹yes or no›
- Open items: ‹item, owner, date›
- Signed off by ‹role› on ‹date›

## Improvement for next month
‹One change and why›
```

## When to involve a professional

- Involve a qualified accountant for judgements the close depends on: revenue recognition on complex contracts,
  provisions, impairments, inventory valuation and any adjustment the auditors may challenge.
- Agree audit adjustments and year-end entries with the external auditor or accountant before posting them.
- Accounting standards, tax filings and their deadlines differ by country; confirm them locally. This plan organises
  the work and is not accounting or tax advice for any jurisdiction.
