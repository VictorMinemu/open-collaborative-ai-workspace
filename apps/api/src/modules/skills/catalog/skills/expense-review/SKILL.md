---
name: expense-review
description: Reviews employee expense claims or card spend against the company's expense policy, flags each exception with its reason and evidence, and writes a summary approvers can decide on quickly.
version: 1.0.0
---

# Expense review

Produces a review of expense claims or company card transactions for a period: each item checked against the expense
policy, exceptions flagged with the rule and the evidence, patterns across people or suppliers, and a short summary
that lets an approver approve, query or reject.

## When to use

- Before approving a batch of expense claims or reconciling company cards each month.
- A periodic spot check or audit of travel and entertainment spend.
- Drafting or tightening the rules after repeated exceptions.
- Not for supplier invoices and purchase orders: those follow the payables process. Not for budget performance of a
  cost centre: use the budget variance skill.

## Inputs to ask for

Ask only for what is missing, in one short message (at most five questions):

1. The expense policy: limits per category (meals, lodging, travel class, mileage rate), receipt rules, approval
   levels, what is never reimbursable.
2. The claims or transactions: date, employee or role, category, supplier, amount, currency, description, receipt
   attached or not, attendees for meals.
3. The period and the approver the summary is for.
4. Known context: trips, events or projects that explain unusual spend.
5. Tolerance: the amount below which a small breach is noted but not queried (default: under 5% over a limit).

If there is no written policy, ask for the three or four rules the company actually applies and state them at the top
of the review. Treat employee names as confidential and use roles or initials in any summary shared widely.

## Method

1. Restate the policy rules as a checklist before looking at the data, so every item is judged against the same rules.
   Where the policy is silent, say so rather than inventing a rule.
2. Run the mechanical checks on every item: receipt present above the receipt threshold; amount within the category
   limit (per person for meals, per night for lodging, converted at the transaction date rate for foreign currency);
   business purpose written; attendees named for meals and entertainment; approver is not the claimant; date within
   the claim window.
3. Run the pattern checks across the batch: the same receipt or amount claimed twice, by one person or two (split
   meals); amounts just under an approval threshold repeatedly; weekend or holiday spend without a trip; personal
   categories (entertainment subscriptions, groceries); mileage that does not match the trip; round amounts without
   receipts.
4. Classify each exception: missing evidence (ask for it), policy breach with a valid reason (approve with a note),
   policy breach without a reason (query), possible duplicate or personal spend (hold and query). Never accuse; state
   the rule and the fact, and ask.
5. For each flagged item write one line: the rule, what was found and the suggested action. Keep the tone neutral; a
   missing receipt is not misconduct.
6. Summarise for the approver: total claimed, total recommended for approval, amounts on hold, the number of
   exceptions by type, and the two or three items that need their judgement.
7. Look at the batch as a whole and recommend changes: rules that are breached often may be unclear or unrealistic
   (raise the meal limit in an expensive city, clarify client entertainment), and controls that would prevent repeats
   (card category blocks, receipt capture at the time of purchase).
8. Escalate rather than decide when a pattern suggests deliberate misuse: route it to the finance lead or HR, without
   discussing it in a group channel.

## Quality checks

- [ ] Every item was checked against the same written rules, stated at the top.
- [ ] Every exception cites the rule, the fact found and a suggested action.
- [ ] Foreign currency amounts are converted at the transaction date rate before checking limits.
- [ ] Duplicate and threshold-splitting checks were run across the whole batch.
- [ ] The tone is neutral; no item is described as fraud.
- [ ] The summary totals (claimed, approve, hold) add up.
- [ ] Personal details are limited to what the approver needs.

## Output format

```markdown
# Expense review: ‹team or entity›, ‹period›

For: ‹approver role› · Policy version: ‹date or "rules as stated below"›

## Summary
- Claimed: ‹amount› across ‹n› items
- Recommended for approval: ‹amount›
- On hold pending query: ‹amount› (‹n› items)
- Needs your decision: ‹one line per item›

## Rules applied
- ‹Category›: ‹limit, receipt rule, approval rule›

## Exceptions
| Item | Who | Date | Amount | Rule | Finding | Type | Suggested action |
|------|-----|------|--------|------|---------|------|------------------|
| ‹ref› | ‹role or initials› | ‹date› | ‹amount› | ‹rule› | ‹fact› | ‹missing evidence, breach with reason, breach without reason, possible duplicate› | ‹approve with note, ask, hold› |

## Patterns
- ‹Pattern seen across the batch and its total›

## Recommended policy or control changes
1. ‹Change›, because ‹evidence›
```

## When to involve a professional

- Ask an accountant how expenses are treated for tax: which are deductible, which count as a taxable benefit for the
  employee, and how sales tax or value added tax on receipts can be recovered. These rules differ by country.
- Involve HR and, where needed, a lawyer before any disciplinary step about suspected misuse.
- This review applies the company's own policy; it is not tax or legal advice for any jurisdiction.
