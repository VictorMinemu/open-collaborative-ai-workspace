---
name: legal-risk-memo
description: Writes an internal legal risk memo setting out the issue, the facts, the risks rated by likelihood and impact, the options and a recommendation for counsel to confirm; use it when a legal question needs a decision.
version: 1.0.0
---

# Legal risk memo

Writes the memo a business owner sends to counsel or leadership when a legal question needs a decision: a precise
issue, the facts separated from assumptions, the risks rated by likelihood and impact, the realistic options with
their trade-offs, and a recommendation explicitly marked for counsel to confirm.

## When to use

- When a decision has legal exposure: a customer threatens a claim, a supplier fails to deliver, a launch raises a
  regulatory question, a contract term is disputed.
- When counsel is engaged and needs a clear, factual brief to work from, saving their time and the company's money.
- When leadership must choose between options and needs the legal risk set out next to the business view.
- Not for reviewing a contract clause by clause (use the contract review skill), and not for the ongoing list of
  operational risks (use the risk register skill).

## Inputs to ask for

Ask only for what is missing, in one short message:

1. The question or decision in one sentence, and the deadline for it.
2. What happened, with dates, and which documents exist (contracts, emails, notices).
3. Who is involved, by role (customer, supplier, regulator, employee), and the countries concerned.
4. What is at stake: amounts, operations, reputation, relationships.
5. Options already being considered, and what the business would prefer.

If facts are uncertain, record them as assumptions and say what would confirm them. Use roles, not names, and
include personal details only where the issue cannot be understood without them.

## Method

1. Frame the issue as a question that can be answered: "Can we end the supply agreement early without paying the
   remaining fees, given the supplier's missed deliveries?" Not "supplier problem".
2. Write the facts as a dated timeline, each with its source document. Keep facts, assumptions and allegations of
   the other side in separate lists. Note the facts that would change the answer if they were different.
3. Identify the risks for each course of action: a claim against the company, losing a claim the company could
   bring, regulatory action, contractual penalties, cost, operational disruption, reputation. Rate each likelihood
   (low, medium, high) and impact (low, medium, high, with an amount or range when possible) and explain the rating
   in one line. Mark the ratings as a non-lawyer's estimate.
4. Look for deadlines first: notice periods, limitation periods, response windows, cure periods. A missed deadline
   can decide the matter regardless of merits; list every one with its date and source.
5. Set out three or four realistic options, including doing nothing and a negotiated route. For each: what it
   involves, the main risk, the cost and time, and what it does to the relationship.
6. Recommend one option with the reasoning, and state explicitly what counsel must confirm before acting.
7. List the questions for counsel, the documents to send, and what to preserve: when a dispute is possible, tell
   the person to keep all relevant records and stop routine deletion of them.
8. Keep the memo factual and calm. Do not admit fault, speculate about motives or write anything you would not want
   the other side to read; mark the memo as confidential and prepared to seek legal advice, and let counsel decide
   how it is protected.

## Quality checks

- [ ] The issue is a single answerable question.
- [ ] Facts carry dates and sources and are separated from assumptions and allegations.
- [ ] Every risk has a likelihood, an impact and a one-line reason, labelled as an estimate.
- [ ] All known deadlines are listed with dates, or the memo says none were found.
- [ ] Options include doing nothing and are compared on risk, cost, time and relationship.
- [ ] The recommendation is marked for counsel to confirm and the memo makes no admission of fault.

## Output format

```markdown
# Legal risk memo: ‹short title›
Confidential · prepared to seek legal advice · ‹date› · Author: ‹role› · Decision needed by: ‹date›

## Issue
‹One answerable question.›

## Short answer for leadership
‹Three lines: the situation, the recommended option, what counsel must confirm.›

## Facts
| Date | Fact | Source |
|------|------|--------|
Assumptions: ‹list› · Other side's position: ‹list›

## Deadlines
| Deadline | Date | Source |
|----------|------|--------|

## Risks
| Risk | Likelihood | Impact | Why (estimate) |
|------|------------|--------|----------------|

## Options
| Option | What it involves | Main risk | Cost and time | Relationship |
|--------|------------------|-----------|---------------|--------------|

## Recommendation (for counsel to confirm)
‹Option and reasoning.›

## Questions for counsel
1. ‹question›

## Documents to send and preserve
- ‹document›
```

## When to involve a professional

Legal outcomes depend on the law of the countries involved and on facts this memo can only summarise. Involve a
qualified lawyer before acting on the recommendation, before replying to a claim, a demand letter or a regulator,
before any deadline in the memo, before signing a settlement or admitting anything, and whenever the amounts or
the reputation at stake are significant. The memo prepares that conversation; it is not legal advice.
