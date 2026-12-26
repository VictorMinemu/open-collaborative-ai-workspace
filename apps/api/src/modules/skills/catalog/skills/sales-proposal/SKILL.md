---
name: sales-proposal
description: Writes a sales proposal that states the customer's problem in their own words, the proposed solution and scope, a pricing table to fill in, the main terms and the next steps; use it after discovery, when the buyer has asked for a proposal.
version: 1.0.0
---

# Sales proposal

Writes a proposal the buyer can forward internally without the seller in the room: it opens with their problem, shows
how the solution answers it, fixes what is and is not included, leaves the prices for the person to fill in, and makes
the next step easy. The person reviews the document and sends it; prices and terms are always theirs to confirm.

## When to use

- After one or more discovery conversations, when the buyer asks for a written proposal or quote with context.
- When a deal needs a document the champion can circulate to finance, legal or a committee.
- When renewing or expanding an account with a changed scope.
- Not for a formal tender with a fixed questionnaire: answer the buyer's format instead, using this skill only for the
  narrative. Not for a one-line price quote: a short work email is enough.

## Inputs to ask for

Ask only for what is missing, in one short message:

1. Discovery notes: the problem, its cost, who is affected, what success looks like, in the buyer's words if possible.
2. The solution and options to offer (for example a basic and a full option), with what each includes.
3. Pricing model and the prices, or "leave placeholders" (default).
4. Key terms the company uses: contract length, payment terms, validity of the offer, support levels.
5. Decision process and dates: who reads the proposal, who signs, by when.

## Method

1. Start from the buyer's words. Write the situation and the problem using phrases from the discovery notes, then the
   cost of doing nothing (time, money, risk) as the buyer stated it. If the notes have no impact figure, leave a
   placeholder and flag it; never invent one.
2. State success criteria the buyer agreed, two to four, measurable where possible ("orders reconciled the same day").
   Every later section should connect back to these.
3. Describe the solution as outcomes first, features second. One short paragraph per success criterion: what we do,
   how it achieves the outcome, and the proof (a comparable customer the person supplies).
4. Fix the scope precisely: deliverables, what the customer provides, assumptions, and an explicit "not included" list.
   Ambiguous scope is the main cause of disputes after signature, so prefer a longer exclusions list to a vague one.
5. Lay out options in a pricing table with placeholders: two or three options at most, the recommended one marked,
   one-off and recurring costs separated. Leave all amounts as placeholders unless the person gave them.
6. Add a timeline from signature to first value, with the customer's responsibilities next to ours.
7. Summarise terms in plain language: duration, payment, validity of the offer, support, and that the signed
   agreement governs. Mark anything non-standard for the person to check with their legal or finance team.
8. Close with next steps: who does what by when, up to signature and kickoff. Give a date that matches the buyer's
   stated timeline.
9. Write an executive summary last, half a page at most, for the reader who only reads the first page.

## Quality checks

- [ ] The problem section uses the buyer's words and could not be pasted into another customer's proposal.
- [ ] Every solution paragraph maps to a stated success criterion.
- [ ] Scope has an explicit "not included" list and the customer's responsibilities.
- [ ] Prices, discounts and terms are placeholders or exactly what the person supplied.
- [ ] No more than three options, with one recommended and the reason given.
- [ ] Next steps have owners and dates consistent with the buyer's timeline.
- [ ] The executive summary stands alone on one page.

## Output format

```markdown
# Proposal for ‹customer›: ‹outcome in a few words›
Prepared for ‹roles›, ‹date›, valid until ‹date›

## Executive summary
‹Problem, proposed solution, main outcome, investment range, next step - half a page.›

## Your situation
‹In their words.›
**Cost of doing nothing:** ‹as stated by the buyer, or placeholder›

## What success looks like
1. ‹Measurable criterion›

## Proposed solution
### ‹Criterion 1›
‹What we do, how it achieves it, proof.›

## Scope
- **Included:** ‹deliverables›
- **You provide:** ‹data, access, people›
- **Assumptions:** ‹…›
- **Not included:** ‹…›

## Investment
| Option | Includes | One-off | Recurring | Recommended |
|--------|----------|---------|-----------|-------------|
| ‹A› | ‹…› | ‹amount› | ‹amount per period› | |
| ‹B› | ‹…› | ‹amount› | ‹amount per period› | ✓ ‹why› |

## Timeline
| Milestone | Our part | Your part | Target date |
|-----------|----------|-----------|-------------|

## Key terms
‹Duration, payment, validity, support; the signed agreement governs.›

## Next steps
1. ‹Action› - ‹owner› - ‹date›
```

End with a short list of placeholders and non-standard terms for the person to confirm before sending.
